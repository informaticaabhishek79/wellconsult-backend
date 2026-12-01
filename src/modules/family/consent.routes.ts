import { Router } from 'express';
import crypto from 'crypto';
import { query, queryOne, withTransaction } from '../../config/database';
import { sendSuccess } from '../../utils/apiResponse';
import { AppError } from '../../middleware/errorHandler';
import { generateOtp } from '../../utils/otp';
import { mailer } from '../../utils/mailer';
import { sendSms } from '../../services/notifications';
import { ALL_SCOPES, effectiveScopes, ageOn } from './family.service';

/* Public: an adult family member decides what the account holder may see.
   They open the link sent to their own email or phone, confirm with a one-time code,
   and choose — or later change, or remove themselves from the family account. */

const router = Router();
const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const mask = (c: string) => c.includes('@') ? c.replace(/^(.{2}).*(@.*)$/, '$1•••$2') : c.replace(/\d(?=\d{3})/g, '•');
const first = (n?: string | null) => String(n || '').trim().split(/\s+/)[0] || '';

async function load(token: string) {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) throw new AppError(404, 'NOT_FOUND', 'This link is not valid.');
  const r = await queryOne<any>(
    `SELECT r.*, fm.id AS fm_id, fm.owner_user_id, fm.member_user_id, fm.relation, fm.consent_type, fm.scopes, fm.caregiver_status, fm.active,
            p.date_of_birth AS dob, ou.full_name AS holder_name, mu.full_name AS member_name
     FROM family_consent_requests r JOIN family_members fm ON fm.id=r.family_member_id
     JOIN users ou ON ou.id=fm.owner_user_id JOIN users mu ON mu.id=fm.member_user_id JOIN patients p ON p.user_id=fm.member_user_id
     WHERE r.token=$1`, [token]);
  if (!r) throw new AppError(404, 'NOT_FOUND', 'This link is not valid.');
  if (r.status === 'replaced') throw new AppError(410, 'REPLACED', 'A newer request was sent. Use the most recent link.');
  if (new Date(r.expires_at).getTime() < Date.now()) throw new AppError(410, 'EXPIRED', 'This link has expired. Ask for a new one.');
  return r;
}

router.get('/:token', async (req, res, next) => {
  try {
    const r = await load(req.params.token);
    sendSuccess(res, {
      holder: r.holder_name, member: first(r.member_name), relation: r.relation, contact: mask(r.contact), contact_type: r.contact_type,
      requested: r.requested_scopes, current: r.active ? effectiveScopes(r) : [], status: r.status, linked: r.active,
      caregiver: r.caregiver_status === 'approved', decided_at: r.decided_at, minor: (ageOn(r.dob) ?? 18) < 18,
    });
  } catch (e) { next(e); }
});

router.post('/:token/otp', async (req, res, next) => {
  try {
    const r = await load(req.params.token);
    if (r.otp_expires_at && new Date(r.otp_expires_at).getTime() - Date.now() > 9 * 60000) throw new AppError(429, 'WAIT', 'A code was just sent. Wait a minute before asking again.');
    const otp = generateOtp();
    await query(`UPDATE family_consent_requests SET otp_hash=$2, otp_expires_at=NOW() + INTERVAL '10 minutes', otp_attempts=0 WHERE id=$1`, [r.id, hash(`${r.id}:${otp}`)]);
    if (r.contact_type === 'email') {
      const m: any = await mailer.emails.send({ to: r.contact, subject: `Your Deemona code: ${otp}`, html: `<p style="font-family:Arial">Your code to confirm your family sharing choice on Deemona Doctors is <b style="font-size:20px">${otp}</b>. It expires in 10 minutes.</p>` });
      if (m?.error) throw new AppError(502, 'SEND_FAILED', 'We could not send the code. Try again shortly.');
    } else await sendSms(r.contact, `Your Deemona Doctors code is ${otp}. It expires in 10 minutes. Don't share it.`);
    sendSuccess(res, { sent_to: mask(r.contact) });
  } catch (e) { next(e); }
});

router.post('/:token/decide', async (req, res, next) => {
  try {
    const r = await load(req.params.token);
    const otp = String(req.body?.otp || '');
    if (!r.otp_hash || !r.otp_expires_at || new Date(r.otp_expires_at).getTime() < Date.now()) throw new AppError(400, 'OTP_EXPIRED', 'The code has expired. Ask for a new one.');
    if (r.otp_attempts >= 5) throw new AppError(429, 'TOO_MANY', 'Too many wrong codes. Ask for a new one.');
    if (hash(`${r.id}:${otp}`) !== r.otp_hash) {
      await query('UPDATE family_consent_requests SET otp_attempts=otp_attempts+1 WHERE id=$1', [r.id]);
      throw new AppError(400, 'OTP_INVALID', 'That code is not right.');
    }
    const unlink = req.body?.unlink === true;
    const scopes = unlink ? [] : (Array.isArray(req.body?.scopes) ? req.body.scopes : []).filter((x: string) => (ALL_SCOPES as string[]).includes(x));
    await withTransaction(async (c) => {
      if (unlink) await c.query(`UPDATE family_members SET active=FALSE, removed_at=NOW() WHERE id=$1`, [r.fm_id]);
      else await c.query(`UPDATE family_members SET scopes=$2, scope_source='member', scopes_updated_at=NOW(), consent_type='member' WHERE id=$1`, [r.fm_id, scopes]);
      await c.query(`UPDATE family_consent_requests SET status=$2, decided_at=NOW(), decided_ip=$3, otp_hash=NULL WHERE id=$1`,
        [r.id, unlink ? 'unlinked' : scopes.length ? 'granted' : 'declined', String(req.ip || '').slice(0, 64)]);
      await c.query(`INSERT INTO family_access_log (owner_user_id, member_user_id, area, detail) VALUES ($1,$2,$3,$4)`,
        [r.owner_user_id, r.member_user_id, unlink ? 'member_unlinked' : 'member_decided', unlink ? null : scopes.join(',') || 'booking only']);
    });
    const { NotificationService } = await import('../notifications/notifications.service');
    const what = unlink ? 'removed themselves from your family account' : scopes.length === 2 ? 'shared their health records and medicines with you'
      : scopes[0] === 'records' ? 'shared their health records with you' : scopes[0] === 'medicines' ? 'shared their medicines with you' : 'chose to keep their health records private (you can still book for them)';
    await NotificationService.send({ userId: r.owner_user_id, type: 'family', title: 'Family permission updated', body: `${first(r.member_name)} ${what}.`, refType: 'family', refId: r.member_user_id } as any).catch(() => {});
    sendSuccess(res, { status: unlink ? 'unlinked' : scopes.length ? 'granted' : 'declined', scopes });
  } catch (e) { next(e); }
});

export default router;
