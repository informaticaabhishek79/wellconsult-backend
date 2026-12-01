import { Router } from 'express';
import crypto from 'crypto';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { query, queryOne, withTransaction } from '../../config/database';
import { sendSuccess, sendCreated } from '../../utils/apiResponse';
import { AppError } from '../../middleware/errorHandler';
import { hashPassword } from '../../utils/hash';
import { MEMBER_DOMAIN, ageOn, effectiveScopes, ALL_SCOPES } from './family.service';
import { signedPutUrl, signedGetUrl } from '../../services/storage';
import { mailer } from '../../utils/mailer';
import { sendSms } from '../../services/notifications';
import { logger } from '../../utils/logger';

const router = Router();
router.use(authenticate, authorize('patient'));

const MAX_MEMBERS = 4;
const RELATIONS = ['spouse', 'child', 'parent', 'sibling', 'grandparent', 'grandchild', 'other'];
const owner = (req: any) => req.user.actingOwner || req.user.sub;

const CONSENT_TEXT = {
  guardian: 'I am the parent or legal guardian of this person, and I agree to book consultations and manage their health records on their behalf.',
  member: 'This person has agreed that I may book and manage consultations for them on Deemona Doctors. They decide separately whether I can see their health records and medicines, and can change that at any time.',
};

const APP_URL = process.env.APP_URL || 'https://doctors.deemona.com';
const maskContact = (c?: string | null) => !c ? null : c.includes('@') ? c.replace(/^(.{2}).*(@.*)$/, '$1•••$2') : c.replace(/\d(?=\d{3})/g, '•');
const ymd = (v: any) => v ? (v instanceof Date ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}` : String(v).slice(0, 10)) : null;

const shape = (m: any) => {
  const age = ageOn(m.dob);
  const adult = age == null || age >= 18;
  return {
    user_id: m.member_user_id, patient_id: m.patient_id, full_name: m.full_name, relation: m.relation,
    date_of_birth: ymd(m.dob), gender: m.gender, age, adult, consent_type: m.consent_type, consent_at: m.consent_at,
    // Booking consent from a guardian lapses at 18: the member must now decide what the holder sees.
    consent_needed: false,   // kept for older screens; adults can always be booked for now — records follow `scopes`
    decision_needed: adult && m.caregiver_status !== 'approved' && m.scope_source !== 'member' && (m.scope_source !== 'declared'),
    scopes: effectiveScopes(m),
    access: !adult && m.consent_type === 'guardian' ? 'guardian' : m.caregiver_status === 'approved' ? 'caregiver' : (m.scope_source === 'member' ? 'member_granted' : m.scope_source === 'declared' ? 'declared' : 'booking_only'),
    scope_source: m.scope_source, scopes_updated_at: m.scopes_updated_at,
    caregiver: { status: m.caregiver_status || 'none', note: m.caregiver_note, requested_at: m.caregiver_requested_at },
    consent_request: m.cr_status ? { status: m.cr_status, contact: maskContact(m.cr_contact), created_at: m.cr_created_at, decided_at: m.cr_decided_at, requested_scopes: m.cr_scopes } : null,
  };
};

const MEMBER_SQL = `SELECT fm.*, u.full_name, p.id AS patient_id, p.date_of_birth AS dob, p.gender,
    cr.status AS cr_status, cr.contact AS cr_contact, cr.created_at AS cr_created_at, cr.decided_at AS cr_decided_at, cr.requested_scopes AS cr_scopes
  FROM family_members fm JOIN users u ON u.id = fm.member_user_id JOIN patients p ON p.user_id = fm.member_user_id
  LEFT JOIN LATERAL (SELECT * FROM family_consent_requests r WHERE r.family_member_id = fm.id AND r.status <> 'replaced' ORDER BY r.created_at DESC LIMIT 1) cr ON TRUE`;

router.get('/', async (req, res, next) => {
  try {
    const me = await queryOne<any>('SELECT u.id, u.full_name FROM users u WHERE u.id=$1', [owner(req)]);
    const members = await query<any>(`${MEMBER_SQL} WHERE fm.owner_user_id=$1 AND fm.active ORDER BY fm.created_at`, [owner(req)]);
    sendSuccess(res, { me, members: members.map(shape), max_members: MAX_MEMBERS, consent_text: CONSENT_TEXT });
  } catch (e) { next(e); }
});

router.post('/', async (req, res, next) => {
  try {
    const b = req.body || {};
    const name = String(b.full_name || '').trim().slice(0, 120);
    if (name.length < 2) throw new AppError(400, 'MISSING_FIELDS', 'Enter the family member\'s full name.');
    const relation = RELATIONS.includes(b.relation) ? b.relation : 'other';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.date_of_birth || ''))) throw new AppError(400, 'MISSING_FIELDS', 'Enter the date of birth.');
    const age = ageOn(b.date_of_birth);
    if (age == null || age < 0 || age > 120) throw new AppError(400, 'INVALID', 'Check the date of birth.');
    const consentType = age < 18 ? 'guardian' : 'member';
    if (b.consent !== true) throw new AppError(400, 'CONSENT_REQUIRED', consentType === 'guardian'
      ? 'Confirm that you are the parent or legal guardian.' : 'Confirm that this person has agreed to you managing their care.');
    const count = await queryOne<{ n: number }>('SELECT COUNT(*)::int AS n FROM family_members WHERE owner_user_id=$1 AND active', [owner(req)]);
    if ((count?.n || 0) >= MAX_MEMBERS) throw new AppError(409, 'LIMIT', `You can add up to ${MAX_MEMBERS} family members.`);

    const memberId = await withTransaction(async (client) => {
      const pw = await hashPassword(crypto.randomBytes(24).toString('hex'));     // unusable: members never log in
      const [u] = (await client.query(
        `INSERT INTO users (full_name, email, password_hash, role, is_verified, is_active) VALUES ($1,$2,$3,'patient',FALSE,TRUE) RETURNING id`,
        [name, `family+${crypto.randomUUID()}@${MEMBER_DOMAIN}`, pw])).rows;
      await client.query('INSERT INTO patients (user_id, date_of_birth, gender) VALUES ($1,$2,$3)', [u.id, b.date_of_birth, b.gender ? String(b.gender).slice(0, 20) : null]);
      await client.query(
        `INSERT INTO family_members (owner_user_id, member_user_id, relation, consent_type, consent_text, consent_at, consent_ip, scope_source)
         VALUES ($1,$2,$3,$4,$5,NOW(),$6,$7)`,
        [owner(req), u.id, relation, consentType, (CONSENT_TEXT as any)[consentType], String(req.ip || '').slice(0, 64), consentType === 'guardian' ? 'guardian' : 'pending']);
      return u.id as string;
    });
    const m = await queryOne<any>(`${MEMBER_SQL} WHERE fm.member_user_id=$1`, [memberId]);
    sendCreated(res, shape(m));
  } catch (e) { next(e); }
});

router.patch('/:userId', async (req, res, next) => {
  try {
    const m = await queryOne<any>(`${MEMBER_SQL} WHERE fm.owner_user_id=$1 AND fm.member_user_id=$2 AND fm.active`, [owner(req), req.params.userId]);
    if (!m) throw new AppError(404, 'NOT_FOUND', 'Family member not found.');
    const b = req.body || {};
    if (b.full_name && String(b.full_name).trim().length >= 2) await query('UPDATE users SET full_name=$1, updated_at=NOW() WHERE id=$2', [String(b.full_name).trim().slice(0, 120), m.member_user_id]);
    if (b.relation && RELATIONS.includes(b.relation)) await query('UPDATE family_members SET relation=$1 WHERE id=$2', [b.relation, m.id]);
    if (b.gender !== undefined) await query('UPDATE patients SET gender=$1 WHERE user_id=$2', [b.gender ? String(b.gender).slice(0, 20) : null, m.member_user_id]);
    // Fresh consent from a member who is now an adult.
    if (b.renew_consent === true) {
      if ((ageOn(m.dob) ?? 0) < 18) throw new AppError(400, 'INVALID', 'Guardian consent still applies.');
      await query(`UPDATE family_members SET consent_type='member', consent_text=$1, consent_at=NOW(), consent_ip=$2, scope_source=CASE WHEN scope_source='guardian' THEN 'pending' ELSE scope_source END WHERE id=$3`,
        [CONSENT_TEXT.member, String(req.ip || '').slice(0, 64), m.id]);
    }
    sendSuccess(res, shape(await queryOne<any>(`${MEMBER_SQL} WHERE fm.id=$1`, [m.id])));
  } catch (e) { next(e); }
});

// Removing a member stops anyone acting for them; their past records are kept (medical records must be retained).
router.delete('/:userId', async (req, res, next) => {
  try {
    const r = await query(`UPDATE family_members SET active=FALSE, removed_at=NOW() WHERE owner_user_id=$1 AND member_user_id=$2 AND active RETURNING id`, [owner(req), req.params.userId]);
    if (!r.length) throw new AppError(404, 'NOT_FOUND', 'Family member not found.');
    sendSuccess(res, { removed: true });
  } catch (e) { next(e); }
});


/* ── Asking an adult member for permission ─────────────────────────────── */
const isEmail = (c: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c);
const normPhone = (c: string) => { const d = c.replace(/\D/g, ''); return d.length === 10 ? `+91${d}` : d.length === 12 && d.startsWith('91') ? `+${d}` : null; };

router.post('/:userId/consent-request', async (req, res, next) => {
  try {
    const m = await queryOne<any>(`${MEMBER_SQL} WHERE fm.owner_user_id=$1 AND fm.member_user_id=$2 AND fm.active`, [owner(req), req.params.userId]);
    if (!m) throw new AppError(404, 'NOT_FOUND', 'Family member not found.');
    if ((ageOn(m.dob) ?? 18) < 18) throw new AppError(400, 'INVALID', 'You already have guardian access for a child.');
    const raw = String(req.body?.contact || '').trim();
    const contact = isEmail(raw) ? raw.toLowerCase() : normPhone(raw);
    if (!contact) throw new AppError(400, 'INVALID', 'Enter the family member\'s own email address or 10-digit mobile number.');
    const me = await queryOne<any>('SELECT email, phone FROM users WHERE id=$1', [owner(req)]);
    if (contact === String(me?.email || '').toLowerCase() || (me?.phone && normPhone(me.phone) === contact))
      throw new AppError(400, 'INVALID', 'Use the family member\'s own email or mobile, not yours — they confirm with a code sent there.');
    const scopes = (Array.isArray(req.body?.scopes) ? req.body.scopes : ALL_SCOPES).filter((x: string) => (ALL_SCOPES as string[]).includes(x));
    if (!scopes.length) throw new AppError(400, 'INVALID', 'Choose what you are asking to see.');
    const token = crypto.randomBytes(24).toString('base64url');
    await withTransaction(async (c) => {
      await c.query(`UPDATE family_consent_requests SET status='replaced' WHERE family_member_id=$1 AND status='pending'`, [m.id]);
      await c.query(`INSERT INTO family_consent_requests (family_member_id, token, contact, contact_type, requested_scopes, created_by) VALUES ($1,$2,$3,$4,$5,$6)`,
        [m.id, token, contact, isEmail(contact) ? 'email' : 'phone', scopes, owner(req)]);
      await c.query('UPDATE family_members SET member_contact=$2 WHERE id=$1', [m.id, contact]);
    });
    const holder = await queryOne<any>('SELECT full_name FROM users WHERE id=$1', [owner(req)]);
    const link = `${APP_URL}/?family-consent=${token}`;
    const what = scopes.length === 2 ? 'your health records and medicines' : scopes[0] === 'records' ? 'your health records' : 'your medicines';
    let sent = false;
    if (isEmail(contact)) {
      const r: any = await mailer.emails.send({ to: contact, subject: `${holder?.full_name || 'A family member'} is asking to see ${what} on Deemona Doctors`,
        html: `<div style="font-family:Arial,sans-serif;max-width:520px;color:#1f2433"><h2 style="color:#5B3BEA">Your health information, your decision</h2>
          <p>${holder?.full_name || 'Your family member'} manages your consultations on Deemona Doctors and is asking to see <b>${what}</b>.</p>
          <p>Nothing is shared unless you agree. You can change your mind at any time using the same link.</p>
          <p><a href="${link}" style="display:inline-block;background:#5B3BEA;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:bold">Review and decide</a></p>
          <p style="font-size:12px;color:#6b7280">You'll confirm it's you with a code sent to this email. If you didn't expect this, ignore it.</p></div>` }).catch((e: any) => ({ error: e }));
      sent = !r?.error;
    } else {
      await sendSms(contact, `${holder?.full_name || 'A family member'} is asking to see ${what} on Deemona Doctors. Review and decide (nothing is shared unless you agree): ${link}`);
      sent = true;
    }
    sendCreated(res, { link, sent, sent_to: maskContact(contact), via: isEmail(contact) ? 'email' : 'sms' });
  } catch (e) { next(e); }
});

/* ── Caregiver authorisation for a member who can't decide for themselves ── */
router.post('/:userId/caregiver/upload-url', async (req, res, next) => {
  try {
    const type = String(req.body?.content_type || '');
    if (!['application/pdf', 'image/jpeg', 'image/png', 'image/webp'].includes(type)) throw new AppError(400, 'INVALID', 'Upload a PDF or photo.');
    const m = await queryOne<any>('SELECT id FROM family_members WHERE owner_user_id=$1 AND member_user_id=$2 AND active', [owner(req), req.params.userId]);
    if (!m) throw new AppError(404, 'NOT_FOUND', 'Family member not found.');
    const key = `caregiver/${m.id}/${crypto.randomBytes(8).toString('hex')}.${type === 'application/pdf' ? 'pdf' : type.split('/')[1]}`;
    sendSuccess(res, { upload_url: signedPutUrl(key, type), key });
  } catch (e) { next(e); }
});
router.post('/:userId/caregiver', async (req, res, next) => {
  try {
    const m = await queryOne<any>(`${MEMBER_SQL} WHERE fm.owner_user_id=$1 AND fm.member_user_id=$2 AND fm.active`, [owner(req), req.params.userId]);
    if (!m) throw new AppError(404, 'NOT_FOUND', 'Family member not found.');
    if ((ageOn(m.dob) ?? 18) < 18) throw new AppError(400, 'INVALID', 'You already have guardian access for a child.');
    const key = String(req.body?.document_key || '');
    if (!key.startsWith(`caregiver/${m.id}/`)) throw new AppError(400, 'INVALID', 'Upload the authorisation document first.');
    const reason = String(req.body?.reason || '').trim().slice(0, 600);
    if (reason.length < 10) throw new AppError(400, 'INVALID', 'Tell us briefly why they can\'t give permission themselves.');
    if (req.body?.declaration !== true) throw new AppError(400, 'INVALID', 'Confirm the declaration.');
    await query(`UPDATE family_members SET caregiver_status='pending', caregiver_doc_key=$2, caregiver_reason=$3, caregiver_note=NULL, caregiver_requested_at=NOW() WHERE id=$1`, [m.id, key, reason]);
    await logFamilyEvent(owner(req), m.member_user_id, 'caregiver_requested');
    sendSuccess(res, { status: 'pending' });
  } catch (e) { next(e); }
});
router.delete('/:userId/caregiver', async (req, res, next) => {
  try {
    await query(`UPDATE family_members SET caregiver_status='none' WHERE owner_user_id=$1 AND member_user_id=$2 AND caregiver_status IN ('pending','approved')`, [owner(req), req.params.userId]);
    await logFamilyEvent(owner(req), req.params.userId, 'caregiver_withdrawn');
    sendSuccess(res, { status: 'none' });
  } catch (e) { next(e); }
});
async function logFamilyEvent(ownerId: string, memberId: string, area: string) {
  await query('INSERT INTO family_access_log (owner_user_id, member_user_id, area) VALUES ($1,$2,$3)', [ownerId, memberId, area]).catch(() => {});
}

/** What the account holder has opened for this member, and permission changes. */
router.get('/:userId/access-log', async (req, res, next) => {
  try {
    const m = await queryOne<any>('SELECT id FROM family_members WHERE owner_user_id=$1 AND member_user_id=$2', [owner(req), req.params.userId]);
    if (!m) throw new AppError(404, 'NOT_FOUND', 'Family member not found.');
    sendSuccess(res, await query('SELECT area, detail, created_at FROM family_access_log WHERE owner_user_id=$1 AND member_user_id=$2 ORDER BY created_at DESC LIMIT 100', [owner(req), req.params.userId]));
  } catch (e) { next(e); }
});

/* ── Family overview: everyone's next step, within each member's permissions ── */
router.get('/overview', async (req, res, next) => {
  try {
    const ownerId = owner(req);
    const me = await queryOne<any>(`SELECT u.id AS member_user_id, u.full_name, p.id AS patient_id, p.date_of_birth AS dob, p.gender FROM users u JOIN patients p ON p.user_id=u.id WHERE u.id=$1`, [ownerId]);
    const members = await query<any>(`${MEMBER_SQL} WHERE fm.owner_user_id=$1 AND fm.active ORDER BY fm.created_at`, [ownerId]);
    const people = [{ ...me, self: true, scopes: [...ALL_SCOPES], relation: 'self' }, ...members.map(m => ({ ...m, self: false, scopes: effectiveScopes(m) }))].filter(p => p.patient_id);
    const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    const out = [];
    for (const p of people) {
      const appts = await query<any>(
        `SELECT a.id, a.appt_date, a.appt_time, a.consult_type, a.status, u.full_name AS doctor_name, d.specialization FROM appointments a JOIN doctors d ON d.id=a.doctor_id JOIN users u ON u.id=d.user_id
         WHERE a.patient_id=$1 AND a.appt_date >= $2::date AND a.status::text IN ('booked','confirmed','ongoing','pending_payment') ORDER BY a.appt_date, a.appt_time LIMIT 3`, [p.patient_id, today]).catch(() => []);
      const row: any = { user_id: p.member_user_id, name: p.full_name, relation: p.relation, self: p.self, age: ageOn(p.dob), scopes: p.scopes,
        appointments: appts.map(a => ({ ...a, appt_date: ymd(a.appt_date), appt_time: a.appt_time ? String(a.appt_time).slice(0, 5) : null })) };
      if (p.scopes.includes('medicines')) {
        const meds = await queryOne<any>(`SELECT COUNT(*)::int AS n FROM medication_schedules WHERE patient_id=$1 AND active AND (end_date IS NULL OR end_date >= $2::date)`, [p.patient_id, today]).catch(() => null);
        const doses = await queryOne<any>(
          `SELECT COUNT(*)::int AS due, COUNT(*) FILTER (WHERE d.status='taken')::int AS taken FROM medication_doses d JOIN medication_schedules s ON s.id=d.schedule_id
           WHERE s.patient_id=$1 AND (d.due_at + INTERVAL '330 minutes')::date = $2::date`, [p.patient_id, today]).catch(() => null);
        row.medicines = { count: meds?.n || 0, doses_today: doses?.due || 0, taken_today: doses?.taken || 0 };
      }
      if (p.scopes.includes('records')) {
        const vac = await queryOne<any>(`SELECT COUNT(*) FILTER (WHERE given_date IS NULL AND status NOT IN ('skipped','given') AND due_date < $2::date)::int AS overdue,
              COUNT(*) FILTER (WHERE given_date IS NULL AND status NOT IN ('skipped','given') AND due_date BETWEEN $2::date AND $2::date + 30)::int AS due_soon
            FROM vaccinations WHERE patient_id=$1`, [p.patient_id, today]).catch(() => null);
        const alert = await queryOne<any>(`SELECT a.escalation, r.test_name, a.report_date FROM report_analyses a JOIN patient_records r ON r.id=a.record_id
            WHERE a.patient_id=$1 AND a.escalation IN ('urgent','soon') AND a.updated_at > NOW() - INTERVAL '60 days' ORDER BY (a.escalation='urgent') DESC, a.updated_at DESC LIMIT 1`, [p.patient_id]).catch(() => null);
        const em = await queryOne<any>(`SELECT jsonb_array_length(contacts) AS contacts, card_enabled FROM emergency_profiles WHERE patient_id=$1`, [p.patient_id]).catch(() => null);
        row.vaccinations = { overdue: vac?.overdue || 0, due_soon: vac?.due_soon || 0 };
        row.alert = alert ? { escalation: alert.escalation, report: alert.test_name, date: ymd(alert.report_date) } : null;
        row.emergency = { contacts: em?.contacts || 0, card: !!em?.card_enabled };
      }
      out.push(row);
    }
    sendSuccess(res, out);
  } catch (e) { next(e); }
});

export default router;
