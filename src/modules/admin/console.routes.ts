import { Router } from 'express';
import bcrypt from 'bcryptjs';
import AWS from 'aws-sdk';
import { authenticate } from '../../middleware/authenticate';
import { query, queryOne } from '../../config/database';
import { redis } from '../../config/redis';
import { sendSuccess, sendCreated } from '../../utils/apiResponse';
import { AppError } from '../../middleware/errorHandler';
import { requireModule, staffLog, staffRoleOf, forgetStaff, PERMISSIONS, STAFF_ROLES, STAFF_LABELS, StaffRole, TICKET_TEAMS } from '../../middleware/staff';
import { NotificationService } from '../notifications/notifications.service';
import { mailer, mailProvider } from '../../utils/mailer';
import { smsConfigured, sendSmsDirect } from '../../services/notifications';
import { logger } from '../../utils/logger';

/* Admin console: one endpoint group per module. Every group checks the caller's staff type,
   and sensitive reads/writes are written to staff_audit. */

const router = Router();
router.use(authenticate);

const int = (v: any, d: number, lo: number, hi: number) => { const n = parseInt(String(v), 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const esc = (v: any) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const safe = async <T>(p: Promise<T>, fallback: T): Promise<T> => { try { return await p; } catch (e: any) { logger.warn('console query failed', { error: e?.message }); return fallback; } };

/* ── Who am I ─────────────────────────────────────────────────────────── */
router.get('/me', async (req, res, next) => {
  try {
    if (req.user?.role !== 'admin') throw new AppError(403, 'FORBIDDEN', 'Staff access only.');
    const role = await staffRoleOf(req.user.sub);
    if (!role) throw new AppError(403, 'STAFF_INACTIVE', 'Your staff account is not active.');
    const u = await queryOne<any>('SELECT full_name FROM users WHERE id=$1', [req.user.sub]);
    sendSuccess(res, { id: req.user.sub, name: u?.full_name, staff_role: role, label: STAFF_LABELS[role], modules: PERMISSIONS[role], ticket_teams: TICKET_TEAMS[role] });
  } catch (e) { next(e); }
});

/* ── Staff & roles (super admin) ─────────────────────────────────────── */
router.get('/staff', requireModule('staff', 'support'), async (req, res, next) => {
  try {
    const rows = await query<any>(
      `SELECT u.id, u.full_name, u.email, u.phone, COALESCE(u.staff_role,'super_admin') AS staff_role, u.is_active, u.created_at,
              (SELECT MAX(created_at) FROM staff_audit s WHERE s.actor_id=u.id) AS last_action_at,
              (SELECT COUNT(*)::int FROM complaints c WHERE c.owner_id=u.id AND c.status IN ('open','in_progress','waiting_on_user')) AS open_tickets
       FROM users u WHERE u.role='admin' ORDER BY u.created_at`);
    // Non-super staff only get the list of people they can assign tickets to.
    const list = req.staffRole === 'super_admin' ? rows : rows.filter(r => r.is_active !== false).map(({ id, full_name, staff_role, open_tickets }) => ({ id, full_name, staff_role, open_tickets }));
    sendSuccess(res, { staff: list, roles: STAFF_ROLES.map(r => ({ id: r, label: STAFF_LABELS[r], modules: PERMISSIONS[r], ticket_teams: TICKET_TEAMS[r] })) });
  } catch (e) { next(e); }
});

router.post('/staff', requireModule('staff'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const full_name = String(b.full_name || '').trim().slice(0, 120);
    const email = String(b.email || '').trim().toLowerCase();
    const role = String(b.staff_role || '') as StaffRole;
    const password = String(b.password || '');
    if (full_name.length < 2 || !/^\S+@\S+\.\S+$/.test(email)) throw new AppError(400, 'INVALID', 'Enter a name and a valid email.');
    if (!(STAFF_ROLES as readonly string[]).includes(role)) throw new AppError(400, 'INVALID', 'Choose a staff type.');
    if (password.length < 10 || !/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/\d/.test(password)) throw new AppError(400, 'WEAK_PASSWORD', 'Use at least 10 characters with upper and lower case letters and a number.');
    const exists = await queryOne('SELECT id FROM users WHERE LOWER(email)=$1', [email]);
    if (exists) throw new AppError(409, 'DUPLICATE_ENTRY', 'An account with this email already exists.');
    const hash = await bcrypt.hash(password, 12);
    const u = await queryOne<any>(
      `INSERT INTO users (full_name, email, phone, password_hash, role, is_verified, is_active, staff_role)
       VALUES ($1,$2,$3,$4,'admin',TRUE,TRUE,$5) RETURNING id, full_name, email, staff_role, is_active, created_at`,
      [full_name, email, b.phone ? String(b.phone).slice(0, 20) : null, hash, role]);
    staffLog(req, 'staff_created', 'user', u.id, { email, staff_role: role });
    sendCreated(res, u);
  } catch (e) { next(e); }
});

router.patch('/staff/:id', requireModule('staff'), async (req, res, next) => {
  try {
    const u = await queryOne<any>(`SELECT id, staff_role, is_active FROM users WHERE id=$1 AND role='admin'`, [req.params.id]);
    if (!u) throw new AppError(404, 'NOT_FOUND', 'Staff member not found.');
    const b = req.body || {};
    if (req.params.id === req.user!.sub && (b.is_active === false || (b.staff_role && b.staff_role !== 'super_admin'))) {
      throw new AppError(400, 'INVALID', 'You cannot remove your own super admin access.');
    }
    if (b.staff_role !== undefined) {
      if (!(STAFF_ROLES as readonly string[]).includes(b.staff_role)) throw new AppError(400, 'INVALID', 'Choose a staff type.');
      await query('UPDATE users SET staff_role=$1 WHERE id=$2', [b.staff_role, u.id]);
    }
    if (b.is_active !== undefined) {
      await query('UPDATE users SET is_active=$1 WHERE id=$2', [!!b.is_active, u.id]);
      if (!b.is_active) await query(`UPDATE complaints SET owner_id=NULL WHERE owner_id=$1 AND status NOT IN ('resolved','closed')`, [u.id]);
    }
    forgetStaff(u.id);
    staffLog(req, 'staff_updated', 'user', u.id, { from: { staff_role: u.staff_role, is_active: u.is_active }, to: { staff_role: b.staff_role, is_active: b.is_active } });
    sendSuccess(res, { ok: true });
  } catch (e) { next(e); }
});

/* ── Executive dashboard ─────────────────────────────────────────────── */
router.get('/executive', requireModule('dashboard'), async (req, res, next) => {
  try {
    const months = int(req.query.months, 12, 3, 24);
    const series = await query<any>(
      `WITH m AS (SELECT generate_series(date_trunc('month', NOW()) - ($1::int - 1) * INTERVAL '1 month', date_trunc('month', NOW()), INTERVAL '1 month') AS m)
       SELECT to_char(m.m, 'YYYY-MM') AS month,
         (SELECT COALESCE(SUM(amount),0) FROM payments p WHERE p.status='paid' AND date_trunc('month', COALESCE(p.paid_at, p.created_at)) = m.m)::bigint AS revenue_paise,
         (SELECT COALESCE(SUM(amount_paise),0) FROM ledger_entries l WHERE l.entry_type='platform_commission' AND date_trunc('month', l.created_at) = m.m)::bigint AS commission_paise,
         (SELECT COUNT(*) FROM appointments a WHERE date_trunc('month', a.appt_date::timestamp) = m.m)::int AS appointments,
         (SELECT COUNT(*) FROM appointments a WHERE a.status='completed' AND date_trunc('month', a.appt_date::timestamp) = m.m)::int AS completed,
         (SELECT COUNT(*) FROM users u WHERE u.role='patient' AND date_trunc('month', u.created_at) = m.m)::int AS new_patients,
         (SELECT COUNT(*) FROM users u WHERE u.role='doctor' AND date_trunc('month', u.created_at) = m.m)::int AS new_doctors
       FROM m ORDER BY m.m`, [months]);
    const [tot] = await query<any>(
      `SELECT (SELECT COUNT(*) FROM users WHERE role='patient')::int AS patients,
              (SELECT COUNT(*) FROM users WHERE role='patient' AND created_at > NOW() - INTERVAL '30 days')::int AS patients_30d,
              (SELECT COUNT(DISTINCT p.user_id) FROM appointments a JOIN patients p ON p.id=a.patient_id WHERE a.appt_date > NOW() - INTERVAL '30 days')::int AS active_patients_30d,
              (SELECT COUNT(DISTINCT patient_id) FROM appointments)::int AS patients_with_visits,
              (SELECT COUNT(*) FROM (SELECT patient_id FROM appointments GROUP BY patient_id HAVING COUNT(*) > 1) x)::int AS returning_patients,
              (SELECT COUNT(*) FROM doctors WHERE profile_status='verified')::int AS verified_doctors,
              (SELECT COUNT(*) FROM appointments)::int AS appointments,
              (SELECT COUNT(*) FROM appointments WHERE status='completed')::int AS completed,
              (SELECT COUNT(*) FROM appointments WHERE status='cancelled')::int AS cancelled,
              (SELECT COALESCE(SUM(amount),0) FROM payments WHERE status='paid')::bigint AS revenue_paise,
              (SELECT COUNT(*) FROM subscriptions WHERE status='active')::int AS active_subscriptions`);
    const byType = await safe(query(`SELECT consult_type, COUNT(*)::int AS n FROM appointments GROUP BY consult_type ORDER BY n DESC`), []);
    const topServices = await safe(query(
      `SELECT d.medical_system, a.consult_type, COUNT(*)::int AS appointments,
              COUNT(*) FILTER (WHERE a.status='completed')::int AS completed,
              COALESCE(SUM(p.amount) FILTER (WHERE p.status='paid'),0)::bigint AS revenue_paise
       FROM appointments a JOIN doctors d ON d.id=a.doctor_id LEFT JOIN payments p ON p.id=a.payment_id
       WHERE a.appt_date > NOW() - INTERVAL '90 days'
       GROUP BY d.medical_system, a.consult_type ORDER BY revenue_paise DESC, appointments DESC LIMIT 8`), []);
    const recentPatients = await safe(query(
      `SELECT u.id, u.full_name, u.email, u.created_at, u.is_active,
              (SELECT COUNT(*) FROM appointments a JOIN patients p ON p.id=a.patient_id WHERE p.user_id=u.id)::int AS appointments
       FROM users u WHERE u.role='patient' ORDER BY u.created_at DESC LIMIT 6`), []);
    sendSuccess(res, { series, totals: tot, by_type: byType, top_services: topServices, recent_patients: recentPatients });
  } catch (e) { next(e); }
});

/* ── Patient management (account data only — never medical) ─────────── */
router.get('/patients', requireModule('patients'), async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const page = int(req.query.page, 0, 0, 1000);
    const params: any[] = [];
    let where = `u.role='patient' AND NOT EXISTS (SELECT 1 FROM family_members fm WHERE fm.member_user_id=u.id)`;
    if (q) { params.push(`%${q}%`); where += ` AND (u.full_name ILIKE $1 OR u.email ILIKE $1 OR u.phone ILIKE $1)`; }
    const st = String(req.query.status || '');
    if (st === 'inactive') where += ' AND u.is_active = FALSE';
    if (st === 'active') where += ' AND u.is_active IS NOT FALSE';
    params.push(50, page * 50);
    const rows = await query(
      `SELECT u.id, u.full_name, u.email, u.phone, u.is_active, u.created_at, u.deactivated_reason,
              (SELECT COUNT(*) FROM appointments a JOIN patients p ON p.id=a.patient_id WHERE p.user_id=u.id)::int AS appointments,
              (SELECT MAX(a.appt_date) FROM appointments a JOIN patients p ON p.id=a.patient_id WHERE p.user_id=u.id) AS last_visit,
              (SELECT s.plan FROM subscriptions s WHERE s.user_id=u.id AND s.status='active' ORDER BY s.created_at DESC LIMIT 1) AS plan,
              (SELECT COUNT(*) FROM complaints c WHERE c.user_id=u.id AND c.status IN ('open','in_progress','waiting_on_user'))::int AS open_tickets,
              (SELECT COUNT(*) FROM family_members fm WHERE fm.owner_user_id=u.id AND fm.active)::int AS family
       FROM users u WHERE ${where} ORDER BY u.created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    const [c] = await query<any>(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE is_active = FALSE)::int AS inactive,
                                         COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '30 days')::int AS new_30d
                                  FROM users WHERE role='patient'`);
    sendSuccess(res, { patients: rows, counts: c, page });
  } catch (e) { next(e); }
});

router.get('/patients/:id', requireModule('patients'), async (req, res, next) => {
  try {
    const u = await queryOne<any>(`SELECT id, full_name, email, phone, is_active, deactivated_reason, created_at, signup_ref FROM users WHERE id=$1 AND role='patient'`, [req.params.id]);
    if (!u) throw new AppError(404, 'NOT_FOUND', 'Patient not found.');
    const [appts, payments, tickets, subs, family] = await Promise.all([
      safe(query(`SELECT a.id, a.appt_date, a.appt_time, a.consult_type, a.status, a.payment_status, a.is_instant, du.full_name AS doctor_name, d.medical_system
                  FROM appointments a JOIN patients p ON p.id=a.patient_id JOIN doctors d ON d.id=a.doctor_id JOIN users du ON du.id=d.user_id
                  WHERE p.user_id=$1 ORDER BY a.appt_date DESC, a.appt_time DESC LIMIT 30`, [u.id]), []),
      safe(query(`SELECT pay.id, pay.amount, pay.status, pay.refund_status, pay.refund_amount, pay.created_at, pay.gateway
                  FROM payments pay JOIN patients p ON p.id=pay.patient_id WHERE p.user_id=$1 ORDER BY pay.created_at DESC LIMIT 30`, [u.id]), []),
      safe(query(`SELECT id, ref, category, subject, status, priority, team, created_at FROM complaints WHERE user_id=$1 ORDER BY created_at DESC LIMIT 30`, [u.id]), []),
      safe(query(`SELECT plan, status, amount, started_at, expires_at FROM subscriptions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 5`, [u.id]), []),
      safe(query(`SELECT mu.full_name, fm.relation, fm.consent_type, fm.consent_at, fm.active FROM family_members fm JOIN users mu ON mu.id=fm.member_user_id WHERE fm.owner_user_id=$1`, [u.id]), []),
    ]);
    staffLog(req, 'patient_account_view', 'user', u.id);
    sendSuccess(res, { ...u, appointments: appts, payments, tickets, subscriptions: subs, family,
      can_view_medical: PERMISSIONS[req.staffRole as StaffRole]?.includes('clinical_records') });
  } catch (e) { next(e); }
});

router.post('/patients/:id/status', requireModule('patients'), async (req, res, next) => {
  try {
    const active = !!req.body?.active;
    const reason = String(req.body?.reason || '').trim().slice(0, 500);
    if (!active && reason.length < 5) throw new AppError(400, 'REASON_REQUIRED', 'Give a reason for suspending this account.');
    const u = await queryOne<any>(`UPDATE users SET is_active=$1, deactivated_reason=$2 WHERE id=$3 AND role='patient' RETURNING id`, [active, active ? null : reason, req.params.id]);
    if (!u) throw new AppError(404, 'NOT_FOUND', 'Patient not found.');
    staffLog(req, active ? 'patient_reactivated' : 'patient_suspended', 'user', u.id, null, reason || null);
    sendSuccess(res, { ok: true, is_active: active });
  } catch (e) { next(e); }
});

/* ── Medical records: clinical safety + super admin only, reason required, every view logged ── */
const r2 = new AWS.S3({
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  region: 'auto', signatureVersion: 'v4',
});
const needReason = (req: any) => {
  const reason = String(req.query.reason || req.body?.reason || '').trim();
  if (reason.length < 10) throw new AppError(400, 'REASON_REQUIRED', 'Say why you need to see this medical record (at least 10 characters). It is recorded.');
  return reason.slice(0, 500);
};

router.get('/clinical-records/:userId', requireModule('clinical_records'), async (req, res, next) => {
  try {
    const reason = needReason(req);
    const p = await queryOne<any>(`SELECT p.id, u.full_name FROM patients p JOIN users u ON u.id=p.user_id WHERE p.user_id=$1`, [req.params.userId]);
    if (!p) throw new AppError(404, 'NOT_FOUND', 'No patient record.');
    const [history, records, prescriptions, assessments, carePlans] = await Promise.all([
      safe(queryOne('SELECT * FROM patient_medical_history WHERE patient_id=$1', [p.id]), null),
      safe(query(`SELECT id, test_name, category, file_name, report_date, created_at FROM patient_records WHERE patient_id=$1 ORDER BY created_at DESC LIMIT 100`, [p.id]), []),
      safe(query(`SELECT rx.id, rx.medical_system, rx.issued_at AS created_at, du.full_name AS doctor_name,
                         COALESCE((SELECT JSON_AGG(JSON_BUILD_OBJECT('medicine_name', i.medicine_name, 'dosage', i.dosage, 'frequency', i.frequency, 'duration_days', i.duration_days)) FROM prescription_items i WHERE i.prescription_id=rx.id), '[]') AS items
                  FROM prescriptions rx JOIN doctors d ON d.id=rx.doctor_id JOIN users du ON du.id=d.user_id WHERE rx.patient_id=$1 ORDER BY rx.issued_at DESC LIMIT 50`, [p.id]), []),
      safe(query(`SELECT appointment_id, chief_complaint, duration, severity, red_flags, created_at FROM pre_assessments WHERE patient_id=$1 ORDER BY created_at DESC LIMIT 20`, [p.id]), []),
      safe(query(`SELECT appointment_id, diagnosis, summary, warning_signs, follow_up_date, created_at FROM care_plans WHERE patient_id=$1 ORDER BY created_at DESC LIMIT 20`, [p.id]), []),
    ]);
    staffLog(req, 'clinical_record_view', 'patient', req.params.userId, null, reason);
    sendSuccess(res, { patient_name: p.full_name, history, records, prescriptions, assessments, care_plans: carePlans });
  } catch (e) { next(e); }
});

router.get('/clinical-records/file/:recordId', requireModule('clinical_records'), async (req, res, next) => {
  try {
    const reason = needReason(req);
    const rec = await queryOne<any>('SELECT id, file_key, patient_id FROM patient_records WHERE id=$1', [req.params.recordId]);
    if (!rec) throw new AppError(404, 'NOT_FOUND', 'Record not found.');
    staffLog(req, 'clinical_file_view', 'patient_record', rec.id, { patient_id: rec.patient_id }, reason);
    sendSuccess(res, { url: r2.getSignedUrl('getObject', { Bucket: process.env.R2_BUCKET || 'onlineconsultation', Key: rec.file_key, Expires: 120 }) });
  } catch (e) { next(e); }
});

/* ── Doctor credential renewals ─────────────────────────────────────── */
router.get('/doctors/renewals', requireModule('doctors'), async (_req, res, next) => {
  try {
    const rows = await query(
      `SELECT d.id, u.full_name, u.email, d.medical_system, d.reg_number, d.reg_body, d.practice_license_no, d.license_valid_until, d.profile_status,
              CASE WHEN d.license_valid_until IS NULL THEN 'unknown' WHEN d.license_valid_until < CURRENT_DATE THEN 'expired'
                   WHEN d.license_valid_until < CURRENT_DATE + 60 THEN 'due' ELSE 'valid' END AS renewal
       FROM doctors d JOIN users u ON u.id=d.user_id WHERE d.profile_status IN ('verified','suspended')
       ORDER BY d.license_valid_until NULLS FIRST LIMIT 300`);
    sendSuccess(res, rows);
  } catch (e) { next(e); }
});

router.patch('/doctors/:id/license', requireModule('doctors'), async (req, res, next) => {
  try {
    const v = String(req.body?.valid_until || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new AppError(400, 'INVALID', 'Enter the date the licence is valid until.');
    const d = await queryOne<any>('UPDATE doctors SET license_valid_until=$1 WHERE id=$2 RETURNING id', [v, req.params.id]);
    if (!d) throw new AppError(404, 'NOT_FOUND', 'Doctor not found.');
    staffLog(req, 'doctor_license_renewed', 'doctor', d.id, { valid_until: v });
    sendSuccess(res, { ok: true });
  } catch (e) { next(e); }
});

/* ── Appointment operations ──────────────────────────────────────────── */
const APPT_BUCKETS: Record<string, string> = {
  pending: `a.status IN ('pending_payment','booked','requested')`,
  upcoming: `a.status IN ('confirmed','ongoing') OR (a.status='booked' AND a.appt_date >= CURRENT_DATE)`,
  completed: `a.status='completed'`,
  cancelled: `a.status IN ('cancelled','expired','no_show')`,
  disputed: `EXISTS (SELECT 1 FROM complaints c WHERE c.appointment_id=a.id) OR p.refund_status IS NOT NULL OR EXISTS (SELECT 1 FROM sla_breaches b WHERE b.appointment_id=a.id)`,
};
router.get('/appointments', requireModule('appointments'), async (req, res, next) => {
  try {
    const bucket = APPT_BUCKETS[String(req.query.bucket)] ? String(req.query.bucket) : 'upcoming';
    const params: any[] = [];
    let extra = '';
    const q = String(req.query.q || '').trim();
    if (q) { params.push(`%${q}%`); extra = ` AND (pu.full_name ILIKE $1 OR du.full_name ILIKE $1)`; }
    const rows = await query(
      `SELECT a.id, a.appt_date, a.appt_time, a.consult_type, a.status, a.payment_status, a.is_instant, a.cancellation_reason,
              pu.full_name AS patient_name, pu.id AS patient_user_id, du.full_name AS doctor_name, d.medical_system,
              p.amount, p.status AS pay_status, p.refund_status,
              (SELECT c.ref FROM complaints c WHERE c.appointment_id=a.id ORDER BY c.id DESC LIMIT 1) AS ticket_ref,
              (SELECT b.kind FROM sla_breaches b WHERE b.appointment_id=a.id LIMIT 1) AS breach
       FROM appointments a
       JOIN patients pt ON pt.id=a.patient_id JOIN users pu ON pu.id=pt.user_id
       JOIN doctors d ON d.id=a.doctor_id JOIN users du ON du.id=d.user_id
       LEFT JOIN payments p ON p.id=a.payment_id
       WHERE (${APPT_BUCKETS[bucket]})${extra}
       ORDER BY a.appt_date ${bucket === 'upcoming' || bucket === 'pending' ? 'ASC' : 'DESC'}, a.appt_time LIMIT 200`, params);
    const [counts] = await query<any>(
      `SELECT COUNT(*) FILTER (WHERE a.status IN ('pending_payment','booked','requested'))::int AS pending,
              COUNT(*) FILTER (WHERE a.status IN ('confirmed','ongoing') OR (a.status='booked' AND a.appt_date >= CURRENT_DATE))::int AS upcoming,
              COUNT(*) FILTER (WHERE a.status='completed')::int AS completed,
              COUNT(*) FILTER (WHERE a.status IN ('cancelled','expired','no_show'))::int AS cancelled,
              COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM complaints c WHERE c.appointment_id=a.id) OR p.refund_status IS NOT NULL OR EXISTS (SELECT 1 FROM sla_breaches b WHERE b.appointment_id=a.id))::int AS disputed,
              COUNT(*) FILTER (WHERE a.appt_date = CURRENT_DATE)::int AS today
       FROM appointments a LEFT JOIN payments p ON p.id=a.payment_id`);
    sendSuccess(res, { bucket, appointments: rows, counts });
  } catch (e) { next(e); }
});

/* ── Payments ────────────────────────────────────────────────────────── */
router.get('/payments', requireModule('payments'), async (req, res, next) => {
  try {
    const f = String(req.query.filter || 'all');
    const where = f === 'failed' ? `pay.status='failed'` : f === 'refunds' ? `pay.refund_status IS NOT NULL` : f === 'paid' ? `pay.status='paid'` : 'TRUE';
    const rows = await query(
      `SELECT pay.id, pay.appointment_id, pay.amount, pay.status, pay.gateway, pay.failure_reason, pay.refund_status, pay.refund_amount,
              pay.created_at, pay.paid_at, pu.full_name AS patient_name, du.full_name AS doctor_name
       FROM payments pay LEFT JOIN patients pt ON pt.id=pay.patient_id LEFT JOIN users pu ON pu.id=pt.user_id
       LEFT JOIN doctors d ON d.id=pay.doctor_id LEFT JOIN users du ON du.id=d.user_id
       WHERE ${where} ORDER BY pay.created_at DESC LIMIT 200`);
    const [c] = await query<any>(
      `SELECT COUNT(*) FILTER (WHERE status='paid')::int AS paid, COUNT(*) FILTER (WHERE status='failed')::int AS failed,
              COUNT(*) FILTER (WHERE refund_status IS NOT NULL)::int AS refunds,
              COALESCE(SUM(amount) FILTER (WHERE status='paid' AND created_at > NOW() - INTERVAL '30 days'),0)::bigint AS paid_30d_paise,
              ROUND(100.0 * COUNT(*) FILTER (WHERE status='failed') / NULLIF(COUNT(*) FILTER (WHERE status IN ('paid','failed')),0), 1) AS failure_pct
       FROM payments`);
    sendSuccess(res, { payments: rows, counts: c });
  } catch (e) { next(e); }
});

/* ── Subscriptions ───────────────────────────────────────────────────── */
router.get('/subscriptions', requireModule('subscriptions'), async (_req, res, next) => {
  try {
    const byPlan = await query(`SELECT plan, status, COUNT(*)::int AS n, COALESCE(SUM(amount),0)::bigint AS amount FROM subscriptions GROUP BY plan, status ORDER BY plan`);
    const renewals = await query(
      `SELECT s.plan, s.status, s.amount, s.expires_at, u.full_name, u.email FROM subscriptions s JOIN users u ON u.id=s.user_id
       WHERE s.status='active' AND s.expires_at BETWEEN NOW() AND NOW() + INTERVAL '14 days' ORDER BY s.expires_at LIMIT 100`);
    const cancellations = await query(
      `SELECT s.plan, s.status, s.amount, s.expires_at, s.updated_at, u.full_name, u.email FROM subscriptions s JOIN users u ON u.id=s.user_id
       WHERE s.status IN ('cancelled','cancelling') ORDER BY s.updated_at DESC NULLS LAST LIMIT 100`);
    const recent = await query(
      `SELECT s.plan, s.status, s.amount, s.started_at, s.expires_at, u.full_name, u.email FROM subscriptions s JOIN users u ON u.id=s.user_id
       ORDER BY s.created_at DESC LIMIT 100`);
    const [c] = await query<any>(
      `SELECT COUNT(*) FILTER (WHERE status='active')::int AS active,
              COALESCE(SUM(amount) FILTER (WHERE status='active'),0)::bigint AS mrr,
              COUNT(*) FILTER (WHERE status IN ('cancelled','cancelling') AND updated_at > NOW() - INTERVAL '30 days')::int AS cancelled_30d,
              COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '30 days')::int AS new_30d
       FROM subscriptions`);
    sendSuccess(res, { counts: c, by_plan: byPlan, renewals, cancellations, recent });
  } catch (e) { next(e); }
});

/* ── Veda AI monitoring ──────────────────────────────────────────────── */
// Estimated list prices in US$ per million tokens (input, output). Update if pricing changes.
const PRICE: Record<string, [number, number]> = { sonnet: [3, 15], haiku: [1, 5], opus: [15, 75] };
const priceFor = (model: string) => PRICE[Object.keys(PRICE).find(k => (model || '').includes(k)) || 'sonnet'];
router.get('/veda', requireModule('veda'), async (req, res, next) => {
  try {
    const days = int(req.query.days, 30, 1, 180);
    const [t] = await query<any>(
      `SELECT COUNT(*)::int AS requests, COUNT(*) FILTER (WHERE NOT ok)::int AS failures, COUNT(*) FILTER (WHERE emergency)::int AS emergencies,
              COUNT(DISTINCT user_id)::int AS users, COALESCE(SUM(input_tokens),0)::bigint AS input_tokens, COALESCE(SUM(output_tokens),0)::bigint AS output_tokens,
              ROUND(AVG(latency_ms))::int AS avg_latency_ms, ROUND(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY latency_ms))::int AS p95_latency_ms
       FROM veda_usage WHERE created_at > NOW() - $1::int * INTERVAL '1 day'`, [days]);
    const daily = await query(
      `SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day, COUNT(*)::int AS requests,
              COUNT(*) FILTER (WHERE NOT ok)::int AS failures, COUNT(*) FILTER (WHERE emergency)::int AS emergencies
       FROM veda_usage WHERE created_at > NOW() - $1::int * INTERVAL '1 day' GROUP BY 1 ORDER BY 1`, [days]);
    const byModel = await query<any>(
      `SELECT COALESCE(model,'unknown') AS model, COUNT(*)::int AS requests, COALESCE(SUM(input_tokens),0)::bigint AS input_tokens, COALESCE(SUM(output_tokens),0)::bigint AS output_tokens
       FROM veda_usage WHERE created_at > NOW() - $1::int * INTERVAL '1 day' GROUP BY 1`, [days]);
    const cost = byModel.reduce((s, m) => { const [i, o] = priceFor(m.model); return s + Number(m.input_tokens) / 1e6 * i + Number(m.output_tokens) / 1e6 * o; }, 0);
    const failures = await query(`SELECT v.created_at, v.endpoint, v.model, v.error, v.latency_ms FROM veda_usage v WHERE NOT ok ORDER BY v.id DESC LIMIT 30`);
    const escalations = await query(
      `SELECT v.created_at, v.emergency_reason, v.user_id, u.full_name, u.phone FROM veda_usage v LEFT JOIN users u ON u.id=v.user_id
       WHERE v.emergency ORDER BY v.id DESC LIMIT 50`);
    const topTools = await query(
      `SELECT t AS tool, COUNT(*)::int AS n FROM veda_usage, unnest(string_to_array(NULLIF(tools,''), ',')) AS t
       WHERE created_at > NOW() - $1::int * INTERVAL '1 day' GROUP BY t ORDER BY n DESC LIMIT 10`, [days]);
    const assist = await query<any>(
      `SELECT kind, COUNT(*)::int AS runs, COUNT(applied)::int AS applied, COUNT(DISTINCT doctor_id)::int AS doctors, COALESCE(model,'unknown') AS model,
              COALESCE(SUM(input_tokens),0)::bigint AS input_tokens, COALESCE(SUM(output_tokens),0)::bigint AS output_tokens
       FROM doctor_ai_runs WHERE created_at > NOW() - $1::int * INTERVAL '1 day' GROUP BY kind, COALESCE(model,'unknown')`, [days]).catch(() => [] as any[]);
    const assistCost = assist.reduce((s, m) => { const [i, o] = priceFor(m.model); return s + Number(m.input_tokens) / 1e6 * i + Number(m.output_tokens) / 1e6 * o; }, 0);
    const byKind: Record<string, any> = {};
    for (const r of assist) { const k = byKind[r.kind] ||= { kind: r.kind, runs: 0, applied: 0, doctors: 0 }; k.runs += r.runs; k.applied += r.applied; k.doctors = Math.max(k.doctors, r.doctors); }
    const assistDoctors = await queryOne<any>(`SELECT COUNT(DISTINCT doctor_id)::int AS n FROM doctor_ai_runs WHERE created_at > NOW() - $1::int * INTERVAL '1 day'`, [days]).catch(() => null);
    staffLog(req, 'veda_monitor_view', 'veda');
    sendSuccess(res, { days, totals: { ...t, est_cost_usd: Math.round(cost * 100) / 100 }, daily, by_model: byModel, failures, escalations, top_tools: topTools,
      doctor_assist: { doctors: assistDoctors?.n || 0, est_cost_usd: Math.round(assistCost * 100) / 100, by_kind: Object.values(byKind) },
      configured: !!process.env.ANTHROPIC_API_KEY, model: process.env.VEDA_MODEL || 'claude-sonnet-4-5' });
  } catch (e) { next(e); }
});

/* ── Clinical quality ────────────────────────────────────────────────── */
router.get('/clinical-quality', requireModule('clinical'), async (_req, res, next) => {
  try {
    const [tickets, lowReviews, overrides, redFlags, cases, emergencies, stats] = await Promise.all([
      safe(query(`SELECT c.id, c.ref, c.category, c.subject, c.status, c.priority, c.created_at, c.resolve_due_at, u.full_name AS user_name, o.full_name AS owner_name
                  FROM complaints c JOIN users u ON u.id=c.user_id LEFT JOIN users o ON o.id=c.owner_id
                  WHERE c.team='clinical' AND c.status NOT IN ('resolved','closed') ORDER BY c.resolve_due_at LIMIT 50`), []),
      safe(query(`SELECT r.rating, r.review_text, r.created_at, du.full_name AS doctor_name, d.id AS doctor_id
                  FROM reviews r JOIN doctors d ON d.id=r.doctor_id JOIN users du ON du.id=d.user_id
                  WHERE r.rating <= 2 ORDER BY r.created_at DESC LIMIT 30`), []),
      safe(query(`SELECT ao.created_at, ao.warnings, du.full_name AS doctor_name FROM allergy_overrides ao
                  LEFT JOIN doctors d ON d.id=ao.doctor_id LEFT JOIN users du ON du.id=d.user_id ORDER BY ao.created_at DESC LIMIT 30`), []),
      safe(query(`SELECT pa.appointment_id, pa.chief_complaint, pa.red_flags, pa.created_at, a.status, du.full_name AS doctor_name
                  FROM pre_assessments pa JOIN appointments a ON a.id=pa.appointment_id JOIN doctors d ON d.id=a.doctor_id JOIN users du ON du.id=d.user_id
                  WHERE jsonb_array_length(pa.red_flags) > 0 ORDER BY pa.created_at DESC LIMIT 30`), []),
      safe(query(`SELECT dc.id, dc.case_type, dc.title, dc.severity, dc.status, dc.created_at, du.full_name AS doctor_name
                  FROM doctor_cases dc JOIN doctors d ON d.id=dc.doctor_id JOIN users du ON du.id=d.user_id ORDER BY dc.created_at DESC LIMIT 30`), []),
      safe(query(`SELECT COUNT(*)::int AS n FROM veda_usage WHERE emergency AND created_at > NOW() - INTERVAL '30 days'`), [{ n: 0 }]),
      safe(query(`SELECT ROUND(AVG(rating)::numeric, 2) AS avg_rating, COUNT(*)::int AS reviews, COUNT(*) FILTER (WHERE rating <= 2)::int AS low FROM reviews WHERE created_at > NOW() - INTERVAL '90 days'`), [{}]),
    ]);
    sendSuccess(res, { tickets, low_reviews: lowReviews, allergy_overrides: overrides, red_flags: redFlags, doctor_cases: cases,
      veda_emergencies_30d: (emergencies as any)[0]?.n || 0, reviews: (stats as any)[0] || {} });
  } catch (e) { next(e); }
});

/* ── Marketing & referrals ───────────────────────────────────────────── */
router.get('/marketing', requireModule('marketing'), async (_req, res, next) => {
  try {
    const agents = await safe(query(`SELECT profile_status AS status, COUNT(*)::int AS n FROM marketing_agents GROUP BY 1`), []);
    const top = await safe(query(
      `SELECT a.id, a.full_name, a.agent_code, a.city, a.profile_status,
              (SELECT COUNT(*) FROM agent_referrals r WHERE r.agent_id=a.id)::int AS referrals,
              (SELECT COUNT(DISTINCT r.referred_user_id) FROM agent_referrals r JOIN patients p ON p.user_id=r.referred_user_id JOIN appointments ap ON ap.patient_id=p.id WHERE r.agent_id=a.id)::int AS converted
       FROM marketing_agents a ORDER BY referrals DESC, a.created_at DESC LIMIT 20`), []);
    const [ref] = await safe(query<any>(
      `SELECT COUNT(*)::int AS referrals, COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '30 days')::int AS referrals_30d FROM agent_referrals`), [{}] as any[]);
    const campaigns = await query(
      `SELECT c.*, (SELECT COUNT(*) FROM users u WHERE UPPER(u.signup_ref)=UPPER(c.code))::int AS signups,
              (SELECT COUNT(DISTINCT u.id) FROM users u JOIN patients p ON p.user_id=u.id JOIN appointments a ON a.patient_id=p.id WHERE UPPER(u.signup_ref)=UPPER(c.code))::int AS converted
       FROM marketing_campaigns c ORDER BY c.created_at DESC`);
    const sources = await query(`SELECT COALESCE(NULLIF(signup_ref,''),'direct') AS source, COUNT(*)::int AS n FROM users WHERE role='patient' AND created_at > NOW() - INTERVAL '90 days' GROUP BY 1 ORDER BY n DESC LIMIT 10`);
    sendSuccess(res, { agents, top_agents: top, referrals: ref, campaigns, sources });
  } catch (e) { next(e); }
});

router.post('/marketing/campaigns', requireModule('marketing'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 120);
    const code = String(b.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 30);
    if (name.length < 3 || code.length < 3) throw new AppError(400, 'INVALID', 'Give the campaign a name and a code (letters/numbers, 3+ characters).');
    const row = await queryOne(
      `INSERT INTO marketing_campaigns (name, code, channel, start_date, end_date, budget_paise, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [name, code, b.channel ? String(b.channel).slice(0, 40) : null, b.start_date || null, b.end_date || null,
       Math.max(0, Math.round(Number(b.budget_rupees || 0) * 100)), b.notes ? String(b.notes).slice(0, 1000) : null, req.user!.sub]);
    staffLog(req, 'campaign_created', 'campaign', (row as any).id, { code });
    sendCreated(res, row);
  } catch (e) { next(e); }
});

router.patch('/marketing/campaigns/:id', requireModule('marketing'), async (req, res, next) => {
  try {
    const st = ['active', 'paused', 'ended'].includes(req.body?.status) ? req.body.status : null;
    if (!st) throw new AppError(400, 'INVALID', 'Unknown status.');
    await query('UPDATE marketing_campaigns SET status=$1 WHERE id=$2', [st, req.params.id]);
    staffLog(req, 'campaign_status', 'campaign', req.params.id, { status: st });
    sendSuccess(res, { ok: true });
  } catch (e) { next(e); }
});

/* ── Content management ──────────────────────────────────────────────── */
const KINDS = ['article', 'faq', 'banner'];
router.get('/content', requireModule('content'), async (req, res, next) => {
  try {
    const kind = KINDS.includes(String(req.query.kind)) ? String(req.query.kind) : null;
    const rows = await query(
      `SELECT c.*, cu.full_name AS created_by_name, ru.full_name AS reviewed_by_name FROM content_items c
       LEFT JOIN users cu ON cu.id=c.created_by LEFT JOIN users ru ON ru.id=c.reviewed_by
       ${kind ? 'WHERE c.kind=$1' : ''} ORDER BY c.kind, c.sort_order, c.updated_at DESC`, kind ? [kind] : []);
    sendSuccess(res, rows);
  } catch (e) { next(e); }
});

router.post('/content', requireModule('content'), async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!KINDS.includes(b.kind)) throw new AppError(400, 'INVALID', 'Choose article, FAQ or banner.');
    const title = String(b.title || '').trim().slice(0, 200);
    if (title.length < 3) throw new AppError(400, 'INVALID', 'Add a title.');
    const row = await queryOne(
      `INSERT INTO content_items (kind, title, body, image_url, link_url, audience, tags, sort_order, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [b.kind, title, b.body ? String(b.body).slice(0, 50000) : null, b.image_url || null, b.link_url || null,
       ['all', 'patients', 'doctors'].includes(b.audience) ? b.audience : 'all', b.tags ? String(b.tags).slice(0, 200) : null, int(b.sort_order, 0, -1000, 1000), req.user!.sub]);
    staffLog(req, 'content_created', 'content', (row as any).id, { kind: b.kind, title });
    sendCreated(res, row);
  } catch (e) { next(e); }
});

router.patch('/content/:id', requireModule('content'), async (req, res, next) => {
  try {
    const cur = await queryOne<any>('SELECT * FROM content_items WHERE id=$1', [req.params.id]);
    if (!cur) throw new AppError(404, 'NOT_FOUND', 'Not found.');
    const b = req.body || {};
    // Medical articles must be signed off by clinical safety (or super admin) before going live.
    if (b.is_published === true && cur.kind === 'article' && !['clinical', 'super_admin'].includes(String(req.staffRole))) {
      throw new AppError(403, 'CLINICAL_REVIEW_REQUIRED', 'Medical articles must be published by the clinical safety team.');
    }
    const fields: Record<string, any> = {};
    for (const k of ['title', 'body', 'image_url', 'link_url', 'audience', 'tags']) if (b[k] !== undefined) fields[k] = b[k] === '' ? null : String(b[k]).slice(0, k === 'body' ? 50000 : 500);
    if (b.sort_order !== undefined) fields.sort_order = int(b.sort_order, 0, -1000, 1000);
    if (b.is_published !== undefined) {
      fields.is_published = !!b.is_published;
      if (b.is_published) { fields.reviewed_by = req.user!.sub; fields.reviewed_at = new Date(); }
    }
    const keys = Object.keys(fields);
    if (keys.length) {
      await query(`UPDATE content_items SET ${keys.map((k, i) => `${k}=$${i + 1}`).join(', ')}, updated_at=NOW() WHERE id=$${keys.length + 1}`, [...keys.map(k => fields[k]), cur.id]);
    }
    staffLog(req, b.is_published === true ? 'content_published' : b.is_published === false ? 'content_unpublished' : 'content_updated', 'content', cur.id);
    sendSuccess(res, { ok: true });
  } catch (e) { next(e); }
});

router.delete('/content/:id', requireModule('content'), async (req, res, next) => {
  try {
    await query('DELETE FROM content_items WHERE id=$1', [req.params.id]);
    staffLog(req, 'content_deleted', 'content', req.params.id);
    sendSuccess(res, { ok: true });
  } catch (e) { next(e); }
});

/* ── Notification centre ─────────────────────────────────────────────── */
const fcmConfigured = () => !!(process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY);
const channelStatus = () => ({
  inapp: { ok: true, label: 'In-app' },
  push: { ok: fcmConfigured(), label: 'Push (Firebase)', note: fcmConfigured() ? undefined : 'Firebase is not configured' },
  email: { ok: mailProvider !== 'none', label: `Email (${mailProvider})`, note: mailProvider === 'none' ? 'No email provider configured' : undefined },
  sms: { ok: smsConfigured, label: 'SMS (Twilio)', note: smsConfigured ? undefined : 'Twilio is not configured' },
  whatsapp: { ok: false, label: 'WhatsApp', note: 'Needs an approved WhatsApp Business template before broadcasts can be sent' },
});
const AUDIENCE: Record<string, string> = {
  patients: `u.role='patient' AND NOT EXISTS (SELECT 1 FROM family_members fm WHERE fm.member_user_id=u.id)`,
  doctors: `u.role='doctor'`,
  agents: `u.role='agent'`,
  all: `u.role IN ('patient','doctor','agent') AND NOT EXISTS (SELECT 1 FROM family_members fm WHERE fm.member_user_id=u.id)`,
  subscribers: `EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id=u.id AND s.status='active')`,
};

router.get('/notifications', requireModule('notifications'), async (_req, res, next) => {
  try {
    const history = await query(`SELECT b.*, u.full_name AS sent_by_name FROM notification_broadcasts b LEFT JOIN users u ON u.id=b.sent_by ORDER BY b.id DESC LIMIT 50`);
    const audiences: Record<string, number> = {};
    for (const k of Object.keys(AUDIENCE)) {
      const [r] = await query<any>(`SELECT COUNT(*)::int AS n FROM users u WHERE u.is_active IS NOT FALSE AND ${AUDIENCE[k]}`);
      audiences[k] = r.n;
    }
    const [sent] = await query<any>(`SELECT COUNT(*)::int AS n FROM notifications WHERE created_at > NOW() - INTERVAL '7 days'`);
    sendSuccess(res, { history, channels: channelStatus(), audiences, sent_7d: sent.n });
  } catch (e) { next(e); }
});

router.post('/notifications/broadcast', requireModule('notifications'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const title = String(b.title || '').trim().slice(0, 120);
    const body = String(b.body || '').trim().slice(0, 1000);
    const audience = AUDIENCE[b.audience] ? b.audience : null;
    const status = channelStatus() as any;
    const channels: string[] = (Array.isArray(b.channels) ? b.channels : []).filter((c: string) => status[c]?.ok);
    if (title.length < 3 || body.length < 5) throw new AppError(400, 'INVALID', 'Add a title and a message.');
    if (!audience && !b.test) throw new AppError(400, 'INVALID', 'Choose who should get this.');
    if (!channels.length) throw new AppError(400, 'INVALID', 'Choose at least one working channel.');
    if (channels.includes('push') && !channels.includes('inapp')) channels.push('inapp');

    const recipients = b.test
      ? await query<any>(`SELECT u.id, u.email, u.phone, u.fcm_token FROM users u WHERE u.id=$1`, [req.user!.sub])
      : await query<any>(`SELECT u.id, u.email, u.phone, u.fcm_token FROM users u WHERE u.is_active IS NOT FALSE AND ${AUDIENCE[audience!]} LIMIT 5000`);
    const bc = await queryOne<any>(
      `INSERT INTO notification_broadcasts (title, body, audience, channels, recipients, sent_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [title, body, b.test ? 'test (me)' : audience, channels.join(','), recipients.length, req.user!.sub]);
    staffLog(req, b.test ? 'broadcast_test' : 'broadcast_sent', 'broadcast', bc.id, { audience, channels, recipients: recipients.length });

    // Send in the background; results are written back to the broadcast row.
    setImmediate(async () => {
      const r: Record<string, { sent: number; failed: number; skipped: number }> = {};
      for (const c of channels) r[c] = { sent: 0, failed: 0, skipped: 0 };
      const html = `<div style="font-family:Arial,sans-serif;max-width:560px;color:#334155"><h2 style="color:#2F6FED">Deemona Doctors</h2><h3>${esc(title)}</h3><div style="white-space:pre-wrap">${esc(body)}</div></div>`;
      for (const u of recipients) {
        if (channels.includes('inapp')) {
          try { await NotificationService.send({ userId: u.id, type: 'announcement', title, body, fcmToken: channels.includes('push') ? u.fcm_token || undefined : undefined }); r.inapp.sent++; if (r.push) u.fcm_token ? r.push.sent++ : r.push.skipped++; }
          catch { r.inapp.failed++; }
        }
        if (channels.includes('email')) {
          if (!u.email) r.email.skipped++;
          else { const out: any = await mailer.emails.send({ to: u.email, subject: title, html }).catch(() => ({ error: true })); out?.error ? r.email.failed++ : r.email.sent++; }
        }
        if (channels.includes('sms')) {
          if (!u.phone) r.sms.skipped++;
          else { try { await sendSmsDirect(u.phone, `Deemona Doctors: ${title}\n${body}`); r.sms.sent++; } catch { r.sms.failed++; } }
        }
      }
      await query('UPDATE notification_broadcasts SET results=$1 WHERE id=$2', [JSON.stringify(r), bc.id]).catch(() => {});
    });
    sendCreated(res, { id: bc.id, recipients: recipients.length, channels });
  } catch (e) { next(e); }
});

/* ── Compliance centre ───────────────────────────────────────────────── */
router.get('/compliance', requireModule('compliance'), async (req, res, next) => {
  try {
    const action = String(req.query.action || '');
    const params: any[] = [];
    let where = 'TRUE';
    if (action === 'clinical') where = `s.action IN ('clinical_record_view','clinical_file_view')`;
    else if (action) { params.push(action); where = `s.action=$1`; }
    const audit = await query(
      `SELECT s.id, s.action, s.resource_type, s.resource_id, s.reason, s.detail, s.ip, s.created_at, s.staff_role, u.full_name AS actor_name
       FROM staff_audit s LEFT JOIN users u ON u.id=s.actor_id WHERE ${where} ORDER BY s.id DESC LIMIT 200`, params);
    const consents = await safe(query(
      `SELECT fm.consent_type, fm.consent_text, fm.consent_at, fm.active, fm.removed_at, fm.relation, ou.full_name AS owner_name, mu.full_name AS member_name
       FROM family_members fm JOIN users ou ON ou.id=fm.owner_user_id JOIN users mu ON mu.id=fm.member_user_id ORDER BY fm.consent_at DESC LIMIT 100`), []);
    const policies = await safe(query(`SELECT slug, title, category, is_published, updated_at FROM legal_pages ORDER BY sort_order, title`), []);
    const [sum] = await query<any>(
      `SELECT COUNT(*) FILTER (WHERE action IN ('clinical_record_view','clinical_file_view') AND created_at > NOW() - INTERVAL '30 days')::int AS clinical_views_30d,
              COUNT(DISTINCT actor_id) FILTER (WHERE created_at > NOW() - INTERVAL '30 days')::int AS active_staff_30d,
              COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '30 days')::int AS actions_30d,
              COUNT(*) FILTER (WHERE action LIKE 'patient_%' AND created_at > NOW() - INTERVAL '30 days')::int AS account_actions_30d
       FROM staff_audit`);
    const actions = await query(`SELECT action, COUNT(*)::int AS n FROM staff_audit GROUP BY action ORDER BY n DESC`);
    const staff = await query(`SELECT COALESCE(staff_role,'super_admin') AS staff_role, COUNT(*)::int AS n FROM users WHERE role='admin' AND is_active IS NOT FALSE GROUP BY 1`);
    sendSuccess(res, { audit, consents, policies, summary: sum, actions, staff });
  } catch (e) { next(e); }
});

/* ── System monitoring ───────────────────────────────────────────────── */
router.get('/system', requireModule('system'), async (_req, res, next) => {
  try {
    const t0 = Date.now();
    const db = await safe(query<any>(`SELECT pg_database_size(current_database())::bigint AS bytes, (SELECT COUNT(*) FROM pg_stat_activity)::int AS connections`), [] as any[]);
    const dbMs = Date.now() - t0;
    let redisMs: number | null = null;
    try { const r0 = Date.now(); if (redis.isOpen) { await redis.ping(); redisMs = Date.now() - r0; } } catch { redisMs = null; }
    const [errs] = await query<any>(
      `SELECT COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '1 hour')::int AS last_hour,
              COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours')::int AS last_24h,
              COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '7 days')::int AS last_7d FROM api_errors`);
    const hourly = await query(
      `SELECT date_trunc('hour', created_at) AS hour, COUNT(*)::int AS n FROM api_errors
       WHERE created_at > NOW() - INTERVAL '24 hours' GROUP BY 1 ORDER BY 1`);
    const topPaths = await query(`SELECT method, path, COUNT(*)::int AS n, MAX(created_at) AS last_at FROM api_errors WHERE created_at > NOW() - INTERVAL '7 days' GROUP BY method, path ORDER BY n DESC LIMIT 10`);
    const recent = await query(`SELECT method, path, status, code, message, created_at FROM api_errors ORDER BY id DESC LIMIT 30`);
    const webhooks = await safe(query<any>(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE error IS NOT NULL)::int AS errors FROM payment_events`), [{}] as any[]);
    const mem = process.memoryUsage();
    const env = process.env;
    const integrations = [
      { name: 'Database (PostgreSQL)', ok: db.length > 0, detail: db.length ? `${dbMs} ms · ${Math.round(Number(db[0].bytes) / 1048576)} MB · ${db[0].connections} connections` : 'Not reachable' },
      { name: 'Cache (Redis)', ok: redisMs != null, detail: redisMs != null ? `${redisMs} ms` : 'Not connected' },
      { name: 'Video (Agora)', ok: !!(env.AGORA_APP_ID && env.AGORA_APP_CERTIFICATE), detail: env.AGORA_APP_ID ? 'Configured' : 'Not configured' },
      { name: 'File storage (Cloudflare R2)', ok: !!(env.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID), detail: env.R2_ACCOUNT_ID ? 'Configured' : 'Not configured' },
      { name: 'Email', ok: mailProvider !== 'none', detail: mailProvider },
      { name: 'Push (Firebase)', ok: fcmConfigured(), detail: fcmConfigured() ? 'Configured' : 'Not configured' },
      { name: 'SMS (Twilio)', ok: smsConfigured, detail: smsConfigured ? 'Configured' : 'Not configured' },
      { name: 'Veda AI (Anthropic)', ok: !!env.ANTHROPIC_API_KEY, detail: env.ANTHROPIC_API_KEY ? (env.VEDA_MODEL || 'claude-sonnet-4-5') : 'Not configured' },
      { name: 'Payments', ok: env.PAYMENTS_ENABLED === 'true', detail: env.PAYMENTS_ENABLED === 'true' ? (env.RAZORPAY_WEBHOOK_SECRET ? 'Enabled · webhook set' : 'Enabled · webhook not set') : 'Disabled' },
      { name: 'Google sign-in / Maps', ok: !!env.GOOGLE_CLIENT_ID, detail: env.GOOGLE_CLIENT_ID ? 'Configured' : 'Not configured' },
    ];
    sendSuccess(res, {
      uptime_s: Math.round(process.uptime()), started_at: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      node: process.version, memory_mb: { rss: Math.round(mem.rss / 1048576), heap: Math.round(mem.heapUsed / 1048576) },
      errors: errs, hourly, top_paths: topPaths, recent, webhooks: webhooks[0] || {}, integrations,
    });
  } catch (e) { next(e); }
});

export default router;

/* Public, read-only: published content for the apps (no login). */
export const publicContentRouter = Router();
publicContentRouter.get('/', async (req, res, next) => {
  try {
    const kind = KINDS.includes(String(req.query.kind)) ? String(req.query.kind) : null;
    const aud = ['patients', 'doctors'].includes(String(req.query.audience)) ? String(req.query.audience) : null;
    const params: any[] = [];
    let where = 'is_published';
    if (kind) { params.push(kind); where += ` AND kind=$${params.length}`; }
    if (aud) { params.push(aud); where += ` AND audience IN ('all', $${params.length})`; }
    sendSuccess(res, await query(`SELECT id, kind, title, body, image_url, link_url, audience, tags, updated_at FROM content_items WHERE ${where} ORDER BY sort_order, updated_at DESC LIMIT 100`, params));
  } catch (e) { next(e); }
});
