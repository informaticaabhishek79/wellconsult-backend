import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { query, queryOne } from '../../config/database';
import { sendSuccess } from '../../utils/apiResponse';
import { AppError } from '../../middleware/errorHandler';
import { signedGetUrl } from '../../services/storage';
import { logger } from '../../utils/logger';

/* ──────────────────────────────────────────────────────────────────────────
   Ongoing credential governance.
   • Doctors submit qualifications, registrations and licences with expiry dates.
   • Admins verify or reject each one; verified items get a next-review date.
   • A daily job expires lapsed items, flags reviews due, and puts a doctor
     under review (and, after a grace period, suspends prescribing) when their
     registration lapses. Every step is written to credential_events.
   ────────────────────────────────────────────────────────────────────────── */

const IST = 330 * 60000;
const today = (n = 0) => new Date(Date.now() + IST + n * 86400000).toISOString().slice(0, 10);
const ymd = (v: any) => (v ? new Date(new Date(v).getTime() + IST).toISOString().slice(0, 10) : null);
const REVIEW_MONTHS = 12;     // re-check every verified credential at least yearly
const GRACE_DAYS = 15;        // after registration lapses: review → suspended

async function event(doctorId: string, credentialId: number | null, action: string, actorId: string | null, note?: string | null) {
  await query('INSERT INTO credential_events (doctor_id, credential_id, action, actor_id, note) VALUES ($1,$2,$3,$4,$5)', [doctorId, credentialId, action, actorId, note ?? null]).catch(() => {});
}
async function notifyDoctor(doctorId: string, title: string, body: string) {
  try {
    const d = await queryOne<any>('SELECT user_id FROM doctors WHERE id=$1', [doctorId]);
    if (!d) return;
    const { NotificationService } = await import('../notifications/notifications.service');
    await NotificationService.send({ userId: d.user_id, type: 'credential', title, body, refType: 'credentials', refId: doctorId } as any);
  } catch (e) { logger.warn('[governance] notify failed', { error: (e as Error).message }); }
}

/* ── admin console ──────────────────────────────────────────────────── */
export const adminGovernanceRouter = Router();
adminGovernanceRouter.use(authenticate, authorize('admin'));

adminGovernanceRouter.get('/queue', async (req, res, next) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : 'open';
    const where = status === 'open' ? `c.status IN ('pending','review_due') OR c.valid_until <= $1::date + 30` : 'c.status = $2';
    const rows = await query<any>(
      `SELECT c.*, u.full_name AS doctor_name, d.medical_system, d.governance_status, d.reg_number, d.reg_body
       FROM doctor_credentials c JOIN doctors d ON d.id=c.doctor_id JOIN users u ON u.id=d.user_id
       WHERE ${where} ORDER BY CASE c.status WHEN 'pending' THEN 0 WHEN 'review_due' THEN 1 ELSE 2 END, c.valid_until NULLS LAST, c.created_at LIMIT 300`,
      status === 'open' ? [today()] : [today(), status]);
    const doctors = await query<any>(
      `SELECT d.id, u.full_name, d.medical_system, d.governance_status, d.governance_note FROM doctors d JOIN users u ON u.id=d.user_id
       WHERE d.governance_status <> 'ok' ORDER BY u.full_name`);
    const [counts] = await query<any>(
      `SELECT COUNT(*) FILTER (WHERE status='pending')::int AS pending, COUNT(*) FILTER (WHERE status='review_due')::int AS review_due,
              COUNT(*) FILTER (WHERE status='expired')::int AS expired, COUNT(*) FILTER (WHERE status='verified' AND valid_until <= $1::date + 30)::int AS expiring
       FROM doctor_credentials`, [today()]);
    sendSuccess(res, {
      items: rows.map(r => ({ ...r, issued_on: ymd(r.issued_on), valid_until: ymd(r.valid_until), next_review_at: ymd(r.next_review_at), document_key: undefined, has_document: !!r.document_key })),
      doctors, counts,
    });
  } catch (e) { next(e); }
});

adminGovernanceRouter.get('/doctor/:doctorId', async (req, res, next) => {
  try {
    const creds = await query<any>('SELECT * FROM doctor_credentials WHERE doctor_id=$1 ORDER BY kind, created_at', [req.params.doctorId]);
    const events = await query<any>(
      `SELECT e.*, u.full_name AS actor_name FROM credential_events e LEFT JOIN users u ON u.id=e.actor_id WHERE e.doctor_id=$1 ORDER BY e.created_at DESC LIMIT 100`, [req.params.doctorId]);
    const d = await queryOne<any>(`SELECT d.id, u.full_name, d.medical_system, d.reg_number, d.reg_body, d.profile_status, d.governance_status, d.governance_note FROM doctors d JOIN users u ON u.id=d.user_id WHERE d.id=$1`, [req.params.doctorId]);
    if (!d) throw new AppError(404, 'NOT_FOUND', 'Doctor not found.');
    sendSuccess(res, { doctor: d, credentials: creds.map(r => ({ ...r, issued_on: ymd(r.issued_on), valid_until: ymd(r.valid_until), next_review_at: ymd(r.next_review_at), document_key: undefined, has_document: !!r.document_key })), events });
  } catch (e) { next(e); }
});

adminGovernanceRouter.get('/credential/:id/document', async (req, res, next) => {
  try {
    const c = await queryOne<any>('SELECT doctor_id, document_key FROM doctor_credentials WHERE id=$1', [req.params.id]);
    if (!c?.document_key) throw new AppError(404, 'NOT_FOUND', 'No document.');
    await event(c.doctor_id, Number(req.params.id), 'document_viewed', req.user!.sub);
    sendSuccess(res, { url: signedGetUrl(c.document_key) });
  } catch (e) { next(e); }
});

adminGovernanceRouter.patch('/credential/:id', async (req, res, next) => {
  try {
    const b = req.body || {};
    const c = await queryOne<any>('SELECT * FROM doctor_credentials WHERE id=$1', [req.params.id]);
    if (!c) throw new AppError(404, 'NOT_FOUND', 'Credential not found.');
    if (!['verified', 'rejected', 'review_due'].includes(b.status)) throw new AppError(400, 'INVALID', 'Choose verify, reject or request review.');
    const note = b.note ? String(b.note).slice(0, 500) : null;
    if (b.status === 'rejected' && !note) throw new AppError(400, 'INVALID', 'Give the doctor a reason.');
    const validUntil = /^\d{4}-\d{2}-\d{2}$/.test(b.valid_until || '') ? b.valid_until : ymd(c.valid_until);
    if (b.status === 'verified' && validUntil && validUntil < today()) throw new AppError(400, 'INVALID', 'This credential has already expired.');
    const months = Math.min(36, Math.max(1, Number(b.review_months) || REVIEW_MONTHS));
    await query(
      `UPDATE doctor_credentials SET status=$2, review_note=$3, valid_until=$4,
         verified_by=CASE WHEN $2='verified' THEN $5::uuid ELSE verified_by END, verified_at=CASE WHEN $2='verified' THEN NOW() ELSE verified_at END,
         next_review_at=CASE WHEN $2='verified' THEN LEAST(COALESCE($4::date, '9999-12-31'), ($6::date + ($7::int * INTERVAL '1 month'))::date) ELSE next_review_at END,
         updated_at=NOW() WHERE id=$1`, [c.id, b.status, note, validUntil, req.user!.sub, today(), months]);
    await event(c.doctor_id, c.id, b.status, req.user!.sub, note);
    await notifyDoctor(c.doctor_id,
      b.status === 'verified' ? 'Credential verified' : b.status === 'rejected' ? 'Credential needs attention' : 'Credential review requested',
      `${c.title}: ${b.status === 'verified' ? 'verified by Deemona.' : note || 'please upload a current copy.'}`);
    // A doctor whose registration is verified again comes back into good standing.
    if (b.status === 'verified' && c.kind === 'registration') {
      const d = await queryOne<any>('SELECT governance_status FROM doctors WHERE id=$1', [c.doctor_id]);
      if (d?.governance_status === 'review') { await query(`UPDATE doctors SET governance_status='ok', governance_note=NULL WHERE id=$1`, [c.doctor_id]); await event(c.doctor_id, null, 'standing_restored', req.user!.sub); }
    }
    sendSuccess(res, { updated: true });
  } catch (e) { next(e); }
});

adminGovernanceRouter.patch('/doctor/:doctorId/standing', async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!['ok', 'review', 'suspended'].includes(b.status)) throw new AppError(400, 'INVALID', 'Choose good standing, under review or suspended.');
    const note = b.note ? String(b.note).slice(0, 500) : null;
    if (b.status !== 'ok' && !note) throw new AppError(400, 'INVALID', 'Give a reason; the doctor will see it.');
    const r = await query('UPDATE doctors SET governance_status=$2, governance_note=$3 WHERE id=$1 RETURNING id', [req.params.doctorId, b.status, b.status === 'ok' ? null : note]);
    if (!r.length) throw new AppError(404, 'NOT_FOUND', 'Doctor not found.');
    await event(req.params.doctorId, null, `standing_${b.status}`, req.user!.sub, note);
    await notifyDoctor(req.params.doctorId, b.status === 'ok' ? 'Account in good standing' : b.status === 'review' ? 'Credentials under review' : 'Consultations paused',
      b.status === 'ok' ? 'Your credentials review is complete.' : note!);
    sendSuccess(res, { updated: true });
  } catch (e) { next(e); }
});

adminGovernanceRouter.get('/rules', async (_req, res, next) => {
  try { const { practiceRules } = await import('./practice'); sendSuccess(res, await practiceRules()); } catch (e) { next(e); }
});
adminGovernanceRouter.put('/rules', async (req, res, next) => {
  try {
    const { DEFAULT_RULES } = await import('./practice');
    const b = req.body || {}, out: any = {};
    for (const k of Object.keys(DEFAULT_RULES)) {
      const v = b[k]; if (!v || typeof v !== 'object') continue;
      out[k] = {
        ...(typeof v.title === 'string' ? { title: v.title.slice(0, 120) } : {}),
        ...(typeof v.note === 'string' ? { note: v.note.slice(0, 400) } : {}),
        ...(typeof v.can_prescribe_medicines === 'boolean' ? { can_prescribe_medicines: v.can_prescribe_medicines } : {}),
        ...(typeof v.block_allopathic === 'boolean' ? { block_allopathic: v.block_allopathic } : {}),
        ...(Array.isArray(v.allowed_kinds) ? { allowed_kinds: v.allowed_kinds.filter((x: any) => ['medicine', 'therapy', 'diet', 'exercise', 'advice', 'test'].includes(x)) } : {}),
      };
    }
    await query(`INSERT INTO platform_settings (key, value) VALUES ('practice_rules', $1) ON CONFLICT (key) DO UPDATE SET value=$1`, [JSON.stringify(out)]);
    sendSuccess(res, { saved: true });
  } catch (e) { next(e); }
});

/* ── daily revalidation job ─────────────────────────────────────────── */
export async function runCredentialRevalidation() {
  const t = today();
  // 1. Lapsed credentials expire.
  const expired = await query<any>(`UPDATE doctor_credentials SET status='expired', updated_at=NOW() WHERE status IN ('verified','review_due') AND valid_until < $1::date RETURNING id, doctor_id, kind, title`, [t]);
  for (const c of expired) { await event(c.doctor_id, c.id, 'expired', null); await notifyDoctor(c.doctor_id, 'Credential expired', `${c.title} has expired. Upload the renewed copy to keep consulting.`); }
  // 2. Periodic re-checks fall due.
  const due = await query<any>(`UPDATE doctor_credentials SET status='review_due', updated_at=NOW() WHERE status='verified' AND next_review_at <= $1::date RETURNING id, doctor_id, title`, [t]);
  for (const c of due) { await event(c.doctor_id, c.id, 'review_due', null); await notifyDoctor(c.doctor_id, 'Credential re-check due', `Please confirm ${c.title} is current — upload a recent copy.`); }
  // 3. Reminders 30 and 7 days before expiry.
  const soon = await query<any>(`SELECT id, doctor_id, title, valid_until FROM doctor_credentials WHERE status='verified' AND valid_until IN ($1::date, $2::date)`, [today(30), today(7)]);
  for (const c of soon) await notifyDoctor(c.doctor_id, 'Credential expiring soon', `${c.title} expires on ${ymd(c.valid_until)}. Renew it in Credentials.`);
  // 4. A lapsed registration puts the doctor under review; after the grace period, prescribing and booking pause.
  const lapsed = await query<any>(
    `SELECT DISTINCT c.doctor_id FROM doctor_credentials c JOIN doctors d ON d.id=c.doctor_id
     WHERE c.kind='registration' AND c.status='expired' AND d.governance_status='ok'
       AND NOT EXISTS (SELECT 1 FROM doctor_credentials c2 WHERE c2.doctor_id=c.doctor_id AND c2.kind='registration' AND c2.status='verified')`);
  for (const d of lapsed) {
    await query(`UPDATE doctors SET governance_status='review', governance_note='Registration has expired — upload your renewed registration.' WHERE id=$1`, [d.doctor_id]);
    await event(d.doctor_id, null, 'standing_review', null, 'Automatic: registration expired');
  }
  const overdue = await query<any>(
    `SELECT DISTINCT c.doctor_id FROM doctor_credentials c JOIN doctors d ON d.id=c.doctor_id
     WHERE c.kind='registration' AND c.status='expired' AND d.governance_status='review' AND c.valid_until < $1::date
       AND NOT EXISTS (SELECT 1 FROM doctor_credentials c2 WHERE c2.doctor_id=c.doctor_id AND c2.kind='registration' AND c2.status IN ('verified','pending'))`, [today(-GRACE_DAYS)]);
  for (const d of overdue) {
    await query(`UPDATE doctors SET governance_status='suspended', governance_note='Registration expired more than ${GRACE_DAYS} days ago. Consultations are paused until a renewed registration is verified.' WHERE id=$1`, [d.doctor_id]);
    await event(d.doctor_id, null, 'standing_suspended', null, 'Automatic: registration not renewed');
    await notifyDoctor(d.doctor_id, 'Consultations paused', 'Your registration expired and has not been renewed. Upload the renewed registration to resume.');
  }
  if (expired.length || due.length || lapsed.length || overdue.length)
    logger.info('[governance] revalidation', { expired: expired.length, due: due.length, review: lapsed.length, suspended: overdue.length });
}
