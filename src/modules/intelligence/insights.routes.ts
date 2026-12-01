import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { query, queryOne } from '../../config/database';
import { sendSuccess, sendCreated } from '../../utils/apiResponse';
import { AppError } from '../../middleware/errorHandler';
import { getConsent, logAccess } from '../chatbot/veda.health';
import { analyseReport, getAnalysis, reportsOverview, biomarkerSeries, compareReports, vitalsStats, conditionsView, generateSummary, shapeSummary, ymd } from './insights.service';
import { conditionKey, CONDITION_LINKS } from './biomarkers';
import { CONSULT_DAYS } from './access';

/* Patient health intelligence: report analysis, trends, conditions, AI summary, sharing.
   Acts for the selected family member (req.user.sub is that member). */

const router = Router();
router.use(authenticate, authorize('patient'));

const isUuid = (v: any) => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);
async function patientOf(req: any): Promise<string> {
  const p = await queryOne<any>('SELECT id FROM patients WHERE user_id=$1', [req.user.sub]);
  if (!p) throw new AppError(404, 'NOT_FOUND', 'Patient profile not found.');
  return p.id;
}
/** AI features send health data to Anthropic: only with the patient's Veda consent. */
async function requireConsent(req: any) {
  const c = await getConsent(req.user.sub);
  if (!c.granted) throw new AppError(403, 'CONSENT_REQUIRED', 'Turn on "Let Veda use my health records" to use AI analysis. Your data is sent to Anthropic\'s Claude only to produce the answer.');
}
const actor = (req: any) => req.user.actingOwner || req.user.sub;

router.get('/overview', async (req, res, next) => {
  try {
    const pid = await patientOf(req);
    const reports = await reportsOverview(pid);
    const latest = await queryOne<any>(`SELECT * FROM health_summaries WHERE patient_id=$1 AND kind='patient' ORDER BY created_at DESC LIMIT 1`, [pid]);
    const conds = await queryOne<any>(`SELECT COUNT(*)::int AS n FROM patient_conditions WHERE patient_id=$1 AND status<>'resolved'`, [pid]);
    const attention = await query<any>(
      `SELECT a.record_id, a.escalation, a.escalation_reasons, a.report_date, r.test_name FROM report_analyses a JOIN patient_records r ON r.id=a.record_id
       WHERE a.patient_id=$1 AND a.escalation IN ('urgent','soon') AND a.report_date >= $2::date ORDER BY a.report_date DESC LIMIT 5`,
      [pid, new Date(Date.now() - 180 * 86400000).toISOString().slice(0, 10)]);
    sendSuccess(res, {
      consent: (await getConsent(req.user!.sub)).granted,
      reports: { total: reports.length, analysable: reports.filter(r => r.analysable).length, analysed: reports.filter(r => r.status === 'done').length, out_of_range: reports.reduce((s, r) => s + (r.out_of_range || 0), 0) },
      attention: attention.map(a => ({ ...a, report_date: ymd(a.report_date) })),
      summary: latest ? { id: Number(latest.id), created_at: latest.created_at, headline: latest.content?.headline } : null,
      conditions: conds?.n || 0,
    });
  } catch (e) { next(e); }
});

/* ── reports ───────────────────────────────────────────────────────── */
router.get('/reports', async (req, res, next) => {
  try { sendSuccess(res, await reportsOverview(await patientOf(req))); } catch (e) { next(e); }
});
router.get('/reports/:recordId', async (req, res, next) => {
  try {
    const pid = await patientOf(req);
    if (!isUuid(req.params.recordId)) throw new AppError(404, 'NOT_FOUND', 'Report not found.');
    sendSuccess(res, await getAnalysis(pid, req.params.recordId));
  } catch (e) { next(e); }
});
router.post('/reports/:recordId/analyse', async (req, res, next) => {
  try {
    const pid = await patientOf(req);
    if (!isUuid(req.params.recordId)) throw new AppError(404, 'NOT_FOUND', 'Report not found.');
    await requireConsent(req);
    await logAccess(req.user!.sub, actor(req), 'analyse_report', 'report', [req.params.recordId]).catch(() => {});
    sendSuccess(res, await analyseReport(pid, req.params.recordId, actor(req), typeof req.body?.lang === 'string' ? req.body.lang : undefined));
  } catch (e) { next(e); }
});
router.get('/compare', async (req, res, next) => {
  try {
    const pid = await patientOf(req);
    const { a, b } = req.query as any;
    if (!isUuid(a) || !isUuid(b) || a === b) throw new AppError(400, 'INVALID', 'Choose two different reports.');
    sendSuccess(res, await compareReports(pid, a, b));
  } catch (e) { next(e); }
});

/* ── trends ────────────────────────────────────────────────────────── */
router.get('/biomarkers', async (req, res, next) => {
  try { sendSuccess(res, await biomarkerSeries(await patientOf(req))); } catch (e) { next(e); }
});
router.get('/vitals', async (req, res, next) => {
  try { sendSuccess(res, await vitalsStats(await patientOf(req), Math.min(730, Math.max(7, Number(req.query.days) || 90)))); } catch (e) { next(e); }
});

/* ── conditions ────────────────────────────────────────────────────── */
router.get('/conditions', async (req, res, next) => {
  try { sendSuccess(res, await conditionsView(await patientOf(req))); } catch (e) { next(e); }
});
const cleanTargets = (t: any) => Object.fromEntries(Object.entries(t && typeof t === 'object' ? t : {}).filter(([k, v]) => /^[a-z0-9_]{1,30}$/.test(k) && typeof v === 'string' && v.trim()).slice(0, 12).map(([k, v]) => [k, String(v).slice(0, 40)]));
router.post('/conditions', async (req, res, next) => {
  try {
    const pid = await patientOf(req);
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 120);
    if (!name) throw new AppError(400, 'MISSING_FIELDS', 'Name the condition.');
    const key = b.key && CONDITION_LINKS[b.key] ? b.key : conditionKey(name);
    const [row] = await query<any>(`INSERT INTO patient_conditions (patient_id, name, condition_key, status, since, source, targets, notes) VALUES ($1,$2,$3,$4,$5,'self',$6,$7) RETURNING id`,
      [pid, name, key, ['active', 'controlled', 'resolved'].includes(b.status) ? b.status : 'active', /^\d{4}-\d{2}-\d{2}$/.test(b.since || '') ? b.since : null, JSON.stringify(cleanTargets(b.targets)), b.notes ? String(b.notes).slice(0, 500) : null]);
    sendCreated(res, row);
  } catch (e) { next(e); }
});
router.patch('/conditions/:id', async (req, res, next) => {
  try {
    const pid = await patientOf(req);
    const c = await queryOne<any>('SELECT * FROM patient_conditions WHERE id=$1 AND patient_id=$2', [req.params.id, pid]);
    if (!c) throw new AppError(404, 'NOT_FOUND', 'Condition not found.');
    const b = req.body || {};
    await query(`UPDATE patient_conditions SET status=$2, since=$3, targets=$4, notes=$5, updated_at=NOW() WHERE id=$1`,
      [c.id, ['active', 'controlled', 'resolved'].includes(b.status) ? b.status : c.status, b.since !== undefined ? (/^\d{4}-\d{2}-\d{2}$/.test(b.since || '') ? b.since : null) : c.since,
       JSON.stringify(b.targets !== undefined ? cleanTargets(b.targets) : c.targets), b.notes !== undefined ? (b.notes ? String(b.notes).slice(0, 500) : null) : c.notes]);
    sendSuccess(res, { updated: true });
  } catch (e) { next(e); }
});
router.delete('/conditions/:id', async (req, res, next) => {
  try { await query('DELETE FROM patient_conditions WHERE id=$1 AND patient_id=$2', [req.params.id, await patientOf(req)]); sendSuccess(res, { deleted: true }); } catch (e) { next(e); }
});

/* ── AI summary ────────────────────────────────────────────────────── */
router.get('/summary', async (req, res, next) => {
  try {
    const pid = await patientOf(req);
    const kind = req.query.kind === 'doctor' ? 'doctor' : 'patient';
    const rows = await query<any>(
      `SELECT s.*, a.appt_date, u.full_name AS doctor FROM health_summaries s LEFT JOIN appointments a ON a.id=s.appointment_id
       LEFT JOIN doctors d ON d.id=a.doctor_id LEFT JOIN users u ON u.id=d.user_id
       WHERE s.patient_id=$1 AND s.kind=$2 ORDER BY s.created_at DESC LIMIT ${kind === 'doctor' ? 10 : 1}`, [pid, kind]);
    const list = rows.map(r => ({ ...shapeSummary(r), appointment: r.appointment_id ? { id: r.appointment_id, date: ymd(r.appt_date), doctor: r.doctor } : null }));
    sendSuccess(res, kind === 'doctor' ? list : list[0] || null);
  } catch (e) { next(e); }
});
router.post('/summary', async (req, res, next) => {
  try {
    const pid = await patientOf(req);
    await requireConsent(req);
    const kind = req.body?.kind === 'doctor' ? 'doctor' : 'patient';
    await logAccess(req.user!.sub, actor(req), kind === 'doctor' ? 'doctor_summary' : 'health_summary', null, null).catch(() => {});
    sendCreated(res, await generateSummary(pid, actor(req), { kind, appointmentId: isUuid(req.body?.appointment_id) ? req.body.appointment_id : undefined, lang: typeof req.body?.lang === 'string' ? req.body.lang : undefined }));
  } catch (e) { next(e); }
});
router.patch('/summary/:id', async (req, res, next) => {
  try {
    const pid = await patientOf(req);
    const r = await query('UPDATE health_summaries SET patient_note=$3 WHERE id=$1 AND patient_id=$2 RETURNING id', [req.params.id, pid, req.body?.patient_note ? String(req.body.patient_note).slice(0, 1500) : null]);
    if (!r.length) throw new AppError(404, 'NOT_FOUND', 'Summary not found.');
    sendSuccess(res, { updated: true });
  } catch (e) { next(e); }
});
/** Share a doctor-ready summary with the doctor of its consultation. */
router.post('/summary/:id/share', async (req, res, next) => {
  try {
    const pid = await patientOf(req);
    const s = await queryOne<any>(`SELECT s.*, a.doctor_id, a.appt_date FROM health_summaries s JOIN appointments a ON a.id=s.appointment_id WHERE s.id=$1 AND s.patient_id=$2 AND s.kind='doctor'`, [req.params.id, pid]);
    if (!s) throw new AppError(404, 'NOT_FOUND', 'Summary not found.');
    const until = new Date(new Date(s.appt_date).getTime() + (CONSULT_DAYS + 1) * 86400000);
    await query(`INSERT INTO record_shares (patient_id, doctor_id, scope, summary_id, expires_at, created_by) VALUES ($1,$2,'summary',$3,$4,$5)`, [pid, s.doctor_id, s.id, until, actor(req)]);
    await query('UPDATE health_summaries SET shared_at=NOW() WHERE id=$1', [s.id]);
    sendSuccess(res, { shared: true });
  } catch (e) { next(e); }
});

/* ── sharing ───────────────────────────────────────────────────────── */
router.get('/sharing', async (req, res, next) => {
  try {
    const pid = await patientOf(req);
    const p = await queryOne<any>('SELECT auto_share FROM patients WHERE id=$1', [pid]);
    const shares = await query<any>(
      `SELECT s.id, s.scope, s.record_ids, s.summary_id, s.expires_at, s.created_at, s.revoked_at, u.full_name AS doctor, d.id AS doctor_id, d.medical_system
       FROM record_shares s JOIN doctors d ON d.id=s.doctor_id JOIN users u ON u.id=d.user_id
       WHERE s.patient_id=$1 ORDER BY (s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > NOW())) DESC, s.created_at DESC LIMIT 50`, [pid]);
    const doctors = await query<any>(
      `SELECT d.id, u.full_name, d.medical_system, d.specialization, MAX(a.appt_date) AS last_visit,
              BOOL_OR(a.appt_date >= CURRENT_DATE - ${CONSULT_DAYS} AND a.status::text NOT IN ('cancelled','expired','declined')) AS in_consultation
       FROM appointments a JOIN doctors d ON d.id=a.doctor_id JOIN users u ON u.id=d.user_id
       WHERE a.patient_id=$1 GROUP BY d.id, u.full_name ORDER BY MAX(a.appt_date) DESC`, [pid]);
    const log = await query<any>(
      `SELECT l.action, l.created_at, l.record_id, r.test_name, u.full_name AS doctor FROM record_access_log l
       LEFT JOIN patient_records r ON r.id=l.record_id LEFT JOIN doctors d ON d.id=l.doctor_id LEFT JOIN users u ON u.id=d.user_id
       WHERE l.patient_id=$1 ORDER BY l.created_at DESC LIMIT 80`, [pid]);
    const now = Date.now();
    sendSuccess(res, {
      auto_share: p?.auto_share !== false, consult_days: CONSULT_DAYS,
      shares: shares.map(s => ({ ...s, record_ids: Array.isArray(s.record_ids) ? s.record_ids : String(s.record_ids || '').replace(/[{}"]/g, '').split(',').filter(Boolean),
        active: !s.revoked_at && (!s.expires_at || new Date(s.expires_at).getTime() > now) })),
      doctors: doctors.map(d => ({ ...d, last_visit: ymd(d.last_visit) })), log,
    });
  } catch (e) { next(e); }
});
router.put('/sharing/auto', async (req, res, next) => {
  try {
    const pid = await patientOf(req);
    await query('UPDATE patients SET auto_share=$2 WHERE id=$1', [pid, !!req.body?.enabled]);
    await query(`INSERT INTO record_access_log (patient_id, user_id, action) VALUES ($1,$2,$3)`, [pid, actor(req), req.body?.enabled ? 'auto_share_on' : 'auto_share_off']).catch(() => {});
    sendSuccess(res, { auto_share: !!req.body?.enabled });
  } catch (e) { next(e); }
});
router.post('/sharing', async (req, res, next) => {
  try {
    const pid = await patientOf(req);
    const b = req.body || {};
    if (!isUuid(b.doctor_id)) throw new AppError(400, 'INVALID', 'Choose a doctor.');
    const known = await queryOne('SELECT 1 FROM appointments WHERE doctor_id=$1 AND patient_id=$2 LIMIT 1', [b.doctor_id, pid]);
    if (!known) throw new AppError(400, 'INVALID', 'You can share records with doctors you have booked.');
    const scope = b.scope === 'selected' ? 'selected' : 'all';
    let ids: string[] = [];
    if (scope === 'selected') {
      ids = (Array.isArray(b.record_ids) ? b.record_ids : []).filter(isUuid).slice(0, 100);
      if (!ids.length) throw new AppError(400, 'INVALID', 'Choose at least one record.');
      const own = await query<any>('SELECT id FROM patient_records WHERE patient_id=$1 AND id = ANY($2)', [pid, ids]);
      ids = own.map(r => r.id);
    }
    const days = [7, 30, 90, 365].includes(Number(b.days)) ? Number(b.days) : 30;
    const [row] = await query<any>(`INSERT INTO record_shares (patient_id, doctor_id, scope, record_ids, expires_at, created_by) VALUES ($1,$2,$3,$4, NOW() + ($5::int * INTERVAL '1 day'), $6) RETURNING id`,
      [pid, b.doctor_id, scope, scope === 'selected' ? ids : null, days, actor(req)]);
    await query(`INSERT INTO record_access_log (patient_id, doctor_id, user_id, action) VALUES ($1,$2,$3,'shared')`, [pid, b.doctor_id, actor(req)]).catch(() => {});
    sendCreated(res, row);
  } catch (e) { next(e); }
});
router.delete('/sharing/:id', async (req, res, next) => {
  try {
    const pid = await patientOf(req);
    const r = await query<any>('UPDATE record_shares SET revoked_at=NOW() WHERE id=$1 AND patient_id=$2 AND revoked_at IS NULL RETURNING doctor_id', [req.params.id, pid]);
    if (!r.length) throw new AppError(404, 'NOT_FOUND', 'Share not found.');
    await query(`INSERT INTO record_access_log (patient_id, doctor_id, user_id, action) VALUES ($1,$2,$3,'share_revoked')`, [pid, r[0].doctor_id, actor(req)]).catch(() => {});
    sendSuccess(res, { revoked: true });
  } catch (e) { next(e); }
});

export default router;
