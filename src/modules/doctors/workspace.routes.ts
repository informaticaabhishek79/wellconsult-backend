import { Router } from 'express';
import crypto from 'crypto';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { query, queryOne, withTransaction } from '../../config/database';
import { sendSuccess, sendCreated } from '../../utils/apiResponse';
import { AppError } from '../../middleware/errorHandler';
import { practiceRules, ruleFor } from './practice';
import { signedPutUrl, signedGetUrl } from '../../services/storage';
import { patientAllergies } from '../clinical/clinical.routes';
import { redis } from '../../config/redis';
import { doctorAccess, canSeeRecord, logView } from '../intelligence/access';
import { biomarkerSeries, conditionsView, vitalsStats, shapeSummary } from '../intelligence/insights.service';

/* ──────────────────────────────────────────────────────────────────────────
   Doctor workspace: home, patients, structured consultation record (EMR),
   medicine catalogue and prescription sets, follow-ups, messages, analytics,
   earnings, credentials and signature. Everything is scoped to the signed-in
   doctor; patient data only for patients they have consulted.
   ────────────────────────────────────────────────────────────────────────── */

const router = Router();
router.use(authenticate, authorize('doctor'));

const IST = 330 * 60000;
const today = (n = 0) => new Date(Date.now() + IST + n * 86400000).toISOString().slice(0, 10);
const ymd = (v: any): string | null => {
  if (!v) return null;
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? null : new Date(t + IST).toISOString().slice(0, 10);
};
const hhmm = (t: any) => (t ? String(t).slice(0, 5) : null);
const s = (v: any, n = 500) => (v == null || v === '' ? null : String(v).slice(0, n));
const isDate = (v: any) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const ageOf = (dob: any) => { const d = ymd(dob); if (!d) return null; const a = (Date.now() - new Date(d).getTime()) / 31557600000; return a > 0 && a < 130 ? Math.floor(a) : null; };
const dId = (req: any) => req.user!.doctorId as string;

/** The doctor may open this patient only if they have (had) an appointment together. */
async function mustKnowPatient(doctorId: string, patientId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(patientId)) throw new AppError(404, 'NOT_FOUND', 'Patient not found.');
  const ok = await queryOne('SELECT 1 FROM appointments WHERE doctor_id=$1 AND patient_id=$2 LIMIT 1', [doctorId, patientId]);
  if (!ok) throw new AppError(404, 'NOT_FOUND', 'Patient not found.');
}
async function ownAppointment(doctorId: string, apptId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(apptId)) throw new AppError(404, 'NOT_FOUND', 'Appointment not found.');
  const a = await queryOne<any>(
    `SELECT a.*, u.full_name AS patient_name, pt.gender AS patient_gender, pt.date_of_birth AS patient_dob
     FROM appointments a JOIN patients pt ON pt.id=a.patient_id JOIN users u ON u.id=pt.user_id
     WHERE a.id=$1 AND a.doctor_id=$2`, [apptId, doctorId]);
  if (!a) throw new AppError(404, 'NOT_FOUND', 'Appointment not found.');
  return a;
}

/* ── practice rules (for the doctor's own system) ───────────────────── */
router.get('/practice', async (req, res, next) => {
  try {
    const d = await queryOne<any>('SELECT medical_system, profile_status, governance_status, governance_note, signature_key, clinic_address FROM doctors WHERE id=$1', [dId(req)]);
    sendSuccess(res, {
      system: d?.medical_system, rule: await ruleFor(d?.medical_system), all: await practiceRules(),
      profile_status: d?.profile_status, governance_status: d?.governance_status, governance_note: d?.governance_note,
      has_signature: !!d?.signature_key, clinic_address: d?.clinic_address,
    });
  } catch (e) { next(e); }
});

/* ── home ───────────────────────────────────────────────────────────── */
router.get('/home', async (req, res, next) => {
  try {
    const id = dId(req);
    const appts = await query<any>(
      `SELECT a.id, a.appt_date, a.appt_time, a.consult_type, a.status, a.payment_status, a.is_instant, u.full_name AS patient_name, pt.id AS patient_id,
              pt.gender, pt.date_of_birth, pa.chief_complaint, COALESCE(jsonb_array_length(pa.red_flags), 0) > 0 AS urgent,
              EXISTS (SELECT 1 FROM emr_notes e WHERE e.appointment_id=a.id) AS has_emr,
              EXISTS (SELECT 1 FROM prescriptions rx WHERE rx.appointment_id::text=a.id::text) AS has_rx
       FROM appointments a JOIN patients pt ON pt.id=a.patient_id JOIN users u ON u.id=pt.user_id
       LEFT JOIN pre_assessments pa ON pa.appointment_id=a.id
       WHERE a.doctor_id=$1 AND a.appt_date BETWEEN $2 AND $3 AND a.status IN ('booked','confirmed','ongoing','completed','no_show')
       ORDER BY a.appt_date, a.appt_time`, [id, today(-7), today(7)]);
    const list = appts.map(a => ({ ...a, appt_date: ymd(a.appt_date), appt_time: hhmm(a.appt_time), age: ageOf(a.date_of_birth), date_of_birth: undefined }));
    const todays = list.filter(a => a.appt_date === today());
    const pending = list.filter(a => a.status === 'booked' && a.appt_date! >= today());

    const [money] = await query<any>(
      `SELECT COALESCE(SUM(amount_paise) FILTER (WHERE entry_type IN ('doctor_earning','doctor_earning_reversal') AND (created_at + INTERVAL '330 minutes')::date = $2::date),0)::bigint AS today,
              COALESCE(SUM(amount_paise) FILTER (WHERE entry_type IN ('doctor_earning','doctor_earning_reversal') AND created_at >= date_trunc('month', NOW() + INTERVAL '330 minutes') - INTERVAL '330 minutes'),0)::bigint AS month,
              COALESCE(SUM(amount_paise) FILTER (WHERE entry_type IN ('doctor_earning','doctor_earning_reversal')),0)::bigint AS earned,
              COALESCE(-SUM(amount_paise) FILTER (WHERE entry_type='payout'),0)::bigint AS paid_out
       FROM ledger_entries WHERE doctor_id=$1`, [id, today()]).catch(() => [{ today: 0, month: 0, earned: 0, paid_out: 0 }]);

    const slotsLeft = await queryOne<any>(
      `SELECT COUNT(*)::int AS n FROM doctor_availability da
       WHERE da.doctor_id=$1 AND da.is_active AND da.day_of_week = EXTRACT(DOW FROM $2::date)::int
         AND da.slot_start > (NOW() AT TIME ZONE 'Asia/Kolkata')::time
         AND NOT EXISTS (SELECT 1 FROM appointments a WHERE a.doctor_id=da.doctor_id AND a.appt_date=$2::date AND a.appt_time=da.slot_start AND a.status NOT IN ('cancelled','no_show'))
         AND NOT EXISTS (SELECT 1 FROM doctor_time_off o WHERE o.doctor_id=da.doctor_id AND o.off_date=$2::date AND (o.from_time IS NULL OR (da.slot_start >= o.from_time AND da.slot_start < o.to_time)))`,
      [id, today()]).catch(() => ({ n: 0 }));
    const offToday = await queryOne<any>(`SELECT kind, reason FROM doctor_time_off WHERE doctor_id=$1 AND off_date=$2 AND from_time IS NULL LIMIT 1`, [id, today()]).catch(() => null);
    const doc = await queryOne<any>(`SELECT d.avg_rating, d.total_reviews, d.medical_system, d.profile_status, d.governance_status, u.full_name
                                      FROM doctors d JOIN users u ON u.id=d.user_id WHERE d.id=$1`, [id]);
    const followDue = await query<any>(
      `SELECT f.id, f.due_date, f.reason, f.status, u.full_name AS patient_name, f.patient_id FROM follow_ups f
       JOIN patients pt ON pt.id=f.patient_id JOIN users u ON u.id=pt.user_id
       WHERE f.doctor_id=$1 AND f.status='planned' AND f.due_date <= $2 ORDER BY f.due_date LIMIT 6`, [id, today(7)]).catch(() => []);
    const openQs = await queryOne<any>(`SELECT COUNT(*)::int AS n FROM doctor_questions WHERE specialty=$1 AND status='pending'`, [doc?.medical_system]).catch(() => ({ n: 0 }));
    const credAlerts = await query<any>(
      `SELECT id, title, status, valid_until, next_review_at FROM doctor_credentials
       WHERE doctor_id=$1 AND (status IN ('expired','rejected','review_due') OR valid_until <= $2 OR next_review_at <= $2)`, [id, today(45)]).catch(() => []);
    const unread = await queryOne<any>(
      `SELECT COUNT(*)::int AS n FROM chat_messages cm JOIN appointments a ON a.id=cm.appointment_id
       LEFT JOIN chat_reads r ON r.appointment_id=a.id AND r.user_id=$2
       WHERE a.doctor_id=$1 AND cm.sender_id <> $2 AND cm.created_at > COALESCE(r.last_read_at, 'epoch') AND cm.created_at > NOW() - INTERVAL '30 days'`,
      [id, req.user!.sub]).catch(() => ({ n: 0 }));

    sendSuccess(res, {
      doctor: { name: doc?.full_name, online: await redis.exists(`doctor:online:${id}`).then((n: number) => n > 0).catch(() => false), rating: Number(doc?.avg_rating) || 0, reviews: doc?.total_reviews || 0, system: doc?.medical_system, profile_status: doc?.profile_status, governance_status: doc?.governance_status },
      today: todays, pending, week: list,
      stats: {
        today_total: todays.length, today_done: todays.filter(a => a.status === 'completed').length,
        pending_requests: pending.length, slots_left_today: slotsLeft?.n || 0, off_today: offToday,
        earnings_today: Number(money?.today || 0), earnings_month: Number(money?.month || 0), payable: Number(money?.earned || 0) - Number(money?.paid_out || 0),
        open_questions: openQs?.n || 0, unread_messages: unread?.n || 0,
      },
      follow_ups_due: followDue.map(f => ({ ...f, due_date: ymd(f.due_date) })),
      credential_alerts: credAlerts.map(c => ({ ...c, valid_until: ymd(c.valid_until), next_review_at: ymd(c.next_review_at) })),
    });
  } catch (e) { next(e); }
});

/* ── patients ───────────────────────────────────────────────────────── */
router.get('/patients', async (req, res, next) => {
  try {
    const q = s(req.query.q, 60);
    const rows = await query<any>(
      `SELECT pt.id, u.full_name, pt.gender, pt.date_of_birth,
              COUNT(a.id) FILTER (WHERE a.status='completed')::int AS visits,
              MAX(a.appt_date) FILTER (WHERE a.status='completed') AS last_visit,
              MIN(a.appt_date) FILTER (WHERE a.status IN ('booked','confirmed') AND a.appt_date >= $2::date) AS next_visit,
              (SELECT f.due_date FROM follow_ups f WHERE f.doctor_id=$1 AND f.patient_id=pt.id AND f.status='planned' ORDER BY f.due_date LIMIT 1) AS follow_up,
              (SELECT e.data->>'assessment' FROM emr_notes e WHERE e.doctor_id=$1 AND e.patient_id=pt.id ORDER BY e.updated_at DESC LIMIT 1) AS last_assessment
       FROM appointments a JOIN patients pt ON pt.id=a.patient_id JOIN users u ON u.id=pt.user_id
       WHERE a.doctor_id=$1 ${q ? 'AND u.full_name ILIKE $3' : ''}
       GROUP BY pt.id, u.full_name, pt.gender, pt.date_of_birth
       ORDER BY MAX(a.appt_date) DESC NULLS LAST LIMIT 200`, q ? [dId(req), today(), `%${q}%`] : [dId(req), today()]);
    sendSuccess(res, rows.map(r => ({ ...r, age: ageOf(r.date_of_birth), date_of_birth: undefined, last_visit: ymd(r.last_visit), next_visit: ymd(r.next_visit), follow_up: ymd(r.follow_up) })));
  } catch (e) { next(e); }
});

router.get('/patients/:patientId', async (req, res, next) => {
  try {
    const id = dId(req), pid = req.params.patientId;
    await mustKnowPatient(id, pid);
    const p = await queryOne<any>(`SELECT pt.id, u.full_name, pt.gender, pt.date_of_birth, pt.blood_group FROM patients pt JOIN users u ON u.id=pt.user_id WHERE pt.id=$1`, [pid]).catch(async () =>
      queryOne<any>(`SELECT pt.id, u.full_name, pt.gender, pt.date_of_birth FROM patients pt JOIN users u ON u.id=pt.user_id WHERE pt.id=$1`, [pid]));
    const history = await queryOne<any>('SELECT * FROM patient_medical_history WHERE patient_id=$1', [pid]).catch(() => null);
    const visits = await query<any>(
      `SELECT a.id, a.appt_date, a.appt_time, a.consult_type, a.status, pa.chief_complaint, e.data AS emr, e.status AS emr_status,
              (SELECT JSON_AGG(json_build_object('id', rx.id, 'issued_at', rx.issued_at)) FROM prescriptions rx WHERE rx.appointment_id::text=a.id::text) AS prescriptions
       FROM appointments a LEFT JOIN pre_assessments pa ON pa.appointment_id=a.id LEFT JOIN emr_notes e ON e.appointment_id=a.id
       WHERE a.doctor_id=$1 AND a.patient_id=$2 ORDER BY a.appt_date DESC, a.appt_time DESC LIMIT 50`, [id, pid]);
    const rx = await query<any>(
      `SELECT p.id, p.issued_at, p.diagnosis, JSON_AGG(json_build_object('name', pi.medicine_name, 'kind', pi.kind, 'dosage', pi.dosage, 'frequency', pi.frequency, 'duration_days', pi.duration_days) ORDER BY pi.id) AS items
       FROM prescriptions p LEFT JOIN prescription_items pi ON pi.prescription_id=p.id
       WHERE p.patient_id=$1 AND p.doctor_id=$2 GROUP BY p.id ORDER BY p.issued_at DESC LIMIT 20`, [pid, id]);
    const access = await doctorAccess(id, pid);
    const allRecords = await query<any>(`SELECT r.id, r.test_name, r.category, r.report_date, r.file_key IS NOT NULL AS has_file, a.escalation, (SELECT COUNT(*)::int FROM report_values v WHERE v.record_id=r.id AND v.flag IN ('high','low')) AS out_of_range
      FROM patient_records r LEFT JOIN report_analyses a ON a.record_id=r.id WHERE r.patient_id=$1 ORDER BY COALESCE(r.report_date, r.created_at::date) DESC LIMIT 100`, [pid]).catch(() => []);
    const records = allRecords.filter(r => canSeeRecord(access, r.id));
    const vitals = await query<any>(`SELECT DISTINCT ON (kind) kind, value, value2, taken_at FROM health_readings WHERE patient_id=$1 ORDER BY kind, taken_at DESC`, [pid]).catch(() => []);
    const follow = await query<any>(`SELECT id, due_date, reason, status FROM follow_ups WHERE doctor_id=$1 AND patient_id=$2 ORDER BY due_date DESC LIMIT 20`, [id, pid]).catch(() => []);
    const meds = await query<any>(`SELECT medicine_name, dosage, times, end_date, source FROM medication_schedules WHERE patient_id=$1 AND active AND (end_date IS NULL OR end_date >= $2::date)`, [pid, today()]).catch(() => []);
    sendSuccess(res, {
      patient: { ...p, age: ageOf(p?.date_of_birth), date_of_birth: ymd(p?.date_of_birth) },
      allergies: await patientAllergies(pid).catch(() => []),
      history: history ? { blood_group: history.blood_group, chronic_conditions: history.chronic_conditions, current_medications: history.current_medications, past_surgeries: history.past_surgeries, family_history: history.family_history } : null,
      visits: visits.map(v => ({ ...v, appt_date: ymd(v.appt_date), appt_time: hhmm(v.appt_time) })),
      prescriptions: rx, records: records.map(r => ({ ...r, report_date: ymd(r.report_date) })),
      records_access: { all: access.all, via: access.via, until: access.consultUntil, hidden: allRecords.length - records.length },
      vitals: vitals.map(v => ({ ...v, value: Number(v.value), value2: v.value2 == null ? null : Number(v.value2), taken_at: ymd(v.taken_at) })),
      follow_ups: follow.map(f => ({ ...f, due_date: ymd(f.due_date) })), current_medicines: meds.map(m => ({ ...m, end_date: ymd(m.end_date) })),
    });
  } catch (e) { next(e); }
});

/* ── patient-shared health insights ─────────────────────────────────── */
/** The doctor-ready summary the patient shared for this consultation (or the latest one shared with this doctor). */
async function sharedSummaryFor(doctorId: string, patientId: string, apptId?: string) {
  const access = await doctorAccess(doctorId, patientId);
  if (!access.summaryIds.size) return null;
  const rows = await query<any>(`SELECT * FROM health_summaries WHERE id = ANY($1) ORDER BY (appointment_id = $2) DESC NULLS LAST, created_at DESC LIMIT 1`, [[...access.summaryIds], apptId || null]);
  const s = shapeSummary(rows[0]);
  if (s) await logView(patientId, 'viewed_summary', { doctorId });
  return s;
}

router.get('/patients/:patientId/insights', async (req, res, next) => {
  try {
    const id = dId(req), pid = req.params.patientId;
    await mustKnowPatient(id, pid);
    const access = await doctorAccess(id, pid);
    const summary = await sharedSummaryFor(id, pid);
    if (!access.all) { sendSuccess(res, { access: { all: false, via: access.via }, summary, biomarkers: [], conditions: [], vitals: [] }); return; }
    const [biomarkers, conditions, vitals] = await Promise.all([biomarkerSeries(pid), conditionsView(pid), vitalsStats(pid, 90)]);
    await logView(pid, 'viewed_insights', { doctorId: id, userId: req.user!.sub });
    sendSuccess(res, { access: { all: true, via: access.via, until: access.consultUntil }, summary, biomarkers, conditions: conditions.conditions, vitals: vitals.vitals });
  } catch (e) { next(e); }
});

/* ── EMR: structured consultation record ────────────────────────────── */
const EMR_FIELDS = ['chief_complaint', 'hpi', 'history', 'examination', 'vitals', 'system', 'assessment', 'plan', 'follow_up', 'private_note'];
function cleanEmr(d: any) {
  const out: any = {};
  for (const k of EMR_FIELDS) {
    const v = d?.[k];
    if (v == null) continue;
    if (typeof v === 'object') out[k] = Object.fromEntries(Object.entries(v).slice(0, 40).map(([kk, vv]) => [String(kk).slice(0, 40), typeof vv === 'object' ? JSON.stringify(vv).slice(0, 2000) : s(vv, 4000)]));
    else out[k] = s(v, 6000);
  }
  return out;
}

router.get('/emr/:appointmentId', async (req, res, next) => {
  try {
    const id = dId(req);
    const a = await ownAppointment(id, req.params.appointmentId);
    const note = await queryOne<any>('SELECT * FROM emr_notes WHERE appointment_id=$1', [a.id]);
    const doc = await queryOne<any>('SELECT medical_system FROM doctors WHERE id=$1', [id]);
    const assessment = await queryOne<any>('SELECT * FROM pre_assessments WHERE appointment_id=$1', [a.id]).catch(() => null);
    const history = await queryOne<any>('SELECT blood_group, chronic_conditions, current_medications, past_surgeries FROM patient_medical_history WHERE patient_id=$1', [a.patient_id]).catch(() => null);
    const vitals = await query<any>(`SELECT DISTINCT ON (kind) kind, value, value2, taken_at FROM health_readings WHERE patient_id=$1 ORDER BY kind, taken_at DESC`, [a.patient_id]).catch(() => []);
    const previous = await query<any>(
      `SELECT e.appointment_id, e.data->>'assessment' AS assessment, e.data->>'plan' AS plan, a2.appt_date FROM emr_notes e JOIN appointments a2 ON a2.id=e.appointment_id
       WHERE e.patient_id=$1 AND e.doctor_id=$2 AND e.appointment_id <> $3 ORDER BY a2.appt_date DESC LIMIT 5`, [a.patient_id, id, a.id]).catch(() => []);
    const rx = await query<any>(`SELECT id, issued_at, verify_code FROM prescriptions WHERE appointment_id::text=$1 ORDER BY issued_at DESC`, [String(a.id)]).catch(() => []);
    const follow = await queryOne<any>(`SELECT id, due_date, reason, status FROM follow_ups WHERE appointment_id=$1 AND status IN ('planned','booked') ORDER BY id DESC LIMIT 1`, [a.id]).catch(() => null);
    sendSuccess(res, {
      appointment: { id: a.id, appt_date: ymd(a.appt_date), appt_time: hhmm(a.appt_time), consult_type: a.consult_type, status: a.status, patient_id: a.patient_id,
        patient_name: a.patient_name, gender: a.patient_gender, age: ageOf(a.patient_dob) },
      system: doc?.medical_system, rule: await ruleFor(doc?.medical_system),
      note: note ? { ...note, data: note.data || {} } : null,
      assessment, history, allergies: await patientAllergies(a.patient_id).catch(() => []),
      vitals: vitals.map(v => ({ kind: v.kind, value: Number(v.value), value2: v.value2 == null ? null : Number(v.value2), taken_at: ymd(v.taken_at) })),
      shared_summary: await sharedSummaryFor(id, a.patient_id, a.id),
      previous: previous.map(p => ({ ...p, appt_date: ymd(p.appt_date) })), prescriptions: rx, follow_up: follow ? { ...follow, due_date: ymd(follow.due_date) } : null,
    });
  } catch (e) { next(e); }
});

router.put('/emr/:appointmentId', async (req, res, next) => {
  try {
    const id = dId(req);
    const a = await ownAppointment(id, req.params.appointmentId);
    const existing = await queryOne<any>('SELECT status FROM emr_notes WHERE appointment_id=$1', [a.id]);
    if (existing?.status === 'final' && !req.body.amend) throw new AppError(409, 'FINAL', 'This record is finalised. Add an amendment instead.');
    const doc = await queryOne<any>('SELECT medical_system FROM doctors WHERE id=$1', [id]);
    const data = cleanEmr(req.body.data || {});
    if (existing?.status === 'final' && req.body.amend) {
      const amendment = s(req.body.amend, 3000);
      await query(`UPDATE emr_notes SET data = jsonb_set(data, '{amendments}', COALESCE(data->'amendments','[]'::jsonb) || jsonb_build_array(jsonb_build_object('at', NOW(), 'text', $2::text))), updated_at=NOW() WHERE appointment_id=$1`, [a.id, amendment]);
    } else {
      await query(
        `INSERT INTO emr_notes (appointment_id, doctor_id, patient_id, template, data) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (appointment_id) DO UPDATE SET data=$5, template=$4, updated_at=NOW()`,
        [a.id, id, a.patient_id, String(doc?.medical_system || 'allopathy'), JSON.stringify(data)]);
    }
    const note = await queryOne<any>('SELECT * FROM emr_notes WHERE appointment_id=$1', [a.id]);
    sendSuccess(res, note);
  } catch (e) { next(e); }
});

router.post('/emr/:appointmentId/finalize', async (req, res, next) => {
  try {
    const id = dId(req);
    const a = await ownAppointment(id, req.params.appointmentId);
    const note = await queryOne<any>('SELECT * FROM emr_notes WHERE appointment_id=$1', [a.id]);
    if (!note) throw new AppError(400, 'EMPTY', 'Save the consultation record first.');
    const d = note.data || {};
    if (!String(d.chief_complaint || '').trim() || !String(d.assessment || '').trim()) throw new AppError(400, 'INCOMPLETE', 'Chief complaint and assessment are required before finalising.');
    await withTransaction(async (c) => {
      await c.query(`UPDATE emr_notes SET status='final', finalized_at=NOW(), updated_at=NOW() WHERE appointment_id=$1`, [a.id]);
      // Keep the simple consultation notes (used elsewhere in the app) in step.
      const cons = (await c.query('SELECT id FROM consultations WHERE appointment_id=$1', [a.id])).rows[0];
      const notes = [d.hpi && `History: ${d.hpi}`, d.examination && `Examination: ${typeof d.examination === 'string' ? d.examination : JSON.stringify(d.examination)}`, d.plan && `Plan: ${d.plan}`].filter(Boolean).join('\n').slice(0, 6000);
      if (cons) await c.query('UPDATE consultations SET clinical_notes=$2, diagnosis=$3 WHERE id=$1', [cons.id, notes, s(d.assessment, 500)]);
      else await c.query(`INSERT INTO consultations (appointment_id, doctor_id, patient_id, session_status, clinical_notes, diagnosis) VALUES ($1,$2,$3,'completed',$4,$5)`, [a.id, id, a.patient_id, notes, s(d.assessment, 500)]).catch(() => {});
      const fu = d.follow_up && typeof d.follow_up === 'object' ? d.follow_up : null;
      if (fu?.date && isDate(fu.date)) {
        const exists = (await c.query(`SELECT id FROM follow_ups WHERE appointment_id=$1 AND status IN ('planned','booked')`, [a.id])).rows[0];
        if (exists) await c.query('UPDATE follow_ups SET due_date=$2, reason=$3, instructions=$4, updated_at=NOW() WHERE id=$1', [exists.id, fu.date, s(fu.reason, 200), s(fu.instructions, 1000)]);
        else await c.query('INSERT INTO follow_ups (doctor_id, patient_id, appointment_id, due_date, reason, instructions) VALUES ($1,$2,$3,$4,$5,$6)', [id, a.patient_id, a.id, fu.date, s(fu.reason, 200) || 'Follow-up review', s(fu.instructions, 1000)]);
      }
    });
    sendSuccess(res, { finalized: true });
  } catch (e) { next(e); }
});

/* ── medicine catalogue & prescription sets ─────────────────────────── */
router.get('/medicines', async (req, res, next) => {
  try {
    const q = s(req.query.q, 60);
    const rows = await query<any>(
      `SELECT id, name, kind, dosage, frequency, duration_days, instructions, extra, use_count FROM doctor_medicines
       WHERE doctor_id=$1 ${q ? 'AND name ILIKE $2' : ''} ORDER BY use_count DESC, last_used_at DESC NULLS LAST, name LIMIT ${q ? 15 : 200}`,
      q ? [dId(req), `%${q}%`] : [dId(req)]);
    sendSuccess(res, rows);
  } catch (e) { next(e); }
});
router.post('/medicines', async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!s(b.name, 200)) throw new AppError(400, 'MISSING_FIELDS', 'Name is required.');
    const [row] = await query<any>(
      `INSERT INTO doctor_medicines (doctor_id, name, kind, dosage, frequency, duration_days, instructions, extra)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (doctor_id, lower(name)) DO UPDATE SET kind=$3, dosage=$4, frequency=$5, duration_days=$6, instructions=$7, extra=$8 RETURNING *`,
      [dId(req), s(b.name, 200), ['medicine', 'therapy', 'diet', 'exercise', 'advice', 'test'].includes(b.kind) ? b.kind : 'medicine', s(b.dosage, 120), s(b.frequency, 120),
       Number(b.duration_days) > 0 ? Math.min(365, Math.round(Number(b.duration_days))) : null, s(b.instructions, 500), JSON.stringify(b.extra && typeof b.extra === 'object' ? b.extra : {})]);
    sendCreated(res, row);
  } catch (e) { next(e); }
});
router.delete('/medicines/:id', async (req, res, next) => {
  try { await query('DELETE FROM doctor_medicines WHERE id=$1 AND doctor_id=$2', [req.params.id, dId(req)]); sendSuccess(res, { deleted: true }); } catch (e) { next(e); }
});

router.get('/rx-templates', async (req, res, next) => {
  try { sendSuccess(res, await query('SELECT id, name, items, advice, created_at FROM rx_templates WHERE doctor_id=$1 ORDER BY name', [dId(req)])); } catch (e) { next(e); }
});
router.post('/rx-templates', async (req, res, next) => {
  try {
    const b = req.body || {};
    const items = (Array.isArray(b.items) ? b.items : []).filter((i: any) => i?.medicine_name).slice(0, 30);
    if (!s(b.name, 80) || !items.length) throw new AppError(400, 'MISSING_FIELDS', 'Give the set a name and at least one item.');
    const [row] = await query<any>('INSERT INTO rx_templates (doctor_id, name, items, advice) VALUES ($1,$2,$3,$4) RETURNING *', [dId(req), s(b.name, 80), JSON.stringify(items), s(b.advice, 2000)]);
    sendCreated(res, row);
  } catch (e) { next(e); }
});
router.delete('/rx-templates/:id', async (req, res, next) => {
  try { await query('DELETE FROM rx_templates WHERE id=$1 AND doctor_id=$2', [req.params.id, dId(req)]); sendSuccess(res, { deleted: true }); } catch (e) { next(e); }
});

/* ── follow-ups ─────────────────────────────────────────────────────── */
/** Marks follow-ups booked when the patient has booked again, and missed when they are well overdue. */
async function refreshFollowUps(doctorId: string) {
  await query(
    `UPDATE follow_ups f SET status='booked', booked_appointment_id=a.id, updated_at=NOW()
     FROM appointments a
     WHERE f.doctor_id=$1 AND f.status='planned' AND a.doctor_id=f.doctor_id AND a.patient_id=f.patient_id
       AND a.created_at > f.created_at AND a.status IN ('booked','confirmed','ongoing','completed') AND (f.appointment_id IS NULL OR a.id <> f.appointment_id)`, [doctorId]).catch(() => {});
  await query(`UPDATE follow_ups f SET status='completed', updated_at=NOW() FROM appointments a WHERE f.doctor_id=$1 AND f.status='booked' AND a.id=f.booked_appointment_id AND a.status='completed'`, [doctorId]).catch(() => {});
  await query(`UPDATE follow_ups SET status='missed', updated_at=NOW() WHERE doctor_id=$1 AND status='planned' AND due_date < $2::date`, [doctorId, today(-7)]).catch(() => {});
}

router.get('/follow-ups', async (req, res, next) => {
  try {
    await refreshFollowUps(dId(req));
    const st = s(req.query.status, 20);
    const rows = await query<any>(
      `SELECT f.*, u.full_name AS patient_name, ba.appt_date AS booked_date
       FROM follow_ups f JOIN patients pt ON pt.id=f.patient_id JOIN users u ON u.id=pt.user_id
       LEFT JOIN appointments ba ON ba.id=f.booked_appointment_id
       WHERE f.doctor_id=$1 ${st ? 'AND f.status=$2' : ''} ORDER BY CASE f.status WHEN 'planned' THEN 0 WHEN 'missed' THEN 1 WHEN 'booked' THEN 2 ELSE 3 END, f.due_date LIMIT 300`,
      st ? [dId(req), st] : [dId(req)]);
    sendSuccess(res, rows.map(r => ({ ...r, due_date: ymd(r.due_date), booked_date: ymd(r.booked_date) })));
  } catch (e) { next(e); }
});
router.post('/follow-ups', async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!isDate(b.due_date)) throw new AppError(400, 'INVALID', 'Choose a follow-up date.');
    await mustKnowPatient(dId(req), String(b.patient_id || ''));
    const [row] = await query<any>('INSERT INTO follow_ups (doctor_id, patient_id, appointment_id, due_date, reason, instructions) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
      [dId(req), b.patient_id, /^[0-9a-f-]{36}$/i.test(b.appointment_id || '') ? b.appointment_id : null, b.due_date, s(b.reason, 200) || 'Follow-up review', s(b.instructions, 1000)]);
    sendCreated(res, row);
  } catch (e) { next(e); }
});
router.patch('/follow-ups/:id', async (req, res, next) => {
  try {
    const b = req.body || {};
    const f = await queryOne<any>('SELECT * FROM follow_ups WHERE id=$1 AND doctor_id=$2', [req.params.id, dId(req)]);
    if (!f) throw new AppError(404, 'NOT_FOUND', 'Follow-up not found.');
    const status = ['planned', 'booked', 'completed', 'missed', 'cancelled'].includes(b.status) ? b.status : f.status;
    await query(`UPDATE follow_ups SET due_date=$2, reason=$3, instructions=$4, status=$5, reminded=CASE WHEN $2::date <> due_date THEN FALSE ELSE reminded END, updated_at=NOW() WHERE id=$1`,
      [f.id, isDate(b.due_date) ? b.due_date : ymd(f.due_date), b.reason !== undefined ? s(b.reason, 200) : f.reason, b.instructions !== undefined ? s(b.instructions, 1000) : f.instructions, status]);
    sendSuccess(res, { updated: true });
  } catch (e) { next(e); }
});

/* ── messages (secure chat per consultation) ────────────────────────── */
router.get('/messages', async (req, res, next) => {
  try {
    const rows = await query<any>(
      `SELECT a.id AS appointment_id, a.appt_date, a.status, u.full_name AS patient_name, pt.id AS patient_id,
              lm.message AS last_message, lm.created_at AS last_at, lm.sender_id = $2 AS last_from_me,
              (SELECT COUNT(*)::int FROM chat_messages c2 WHERE c2.appointment_id=a.id AND c2.sender_id <> $2 AND c2.created_at > COALESCE(r.last_read_at, 'epoch')) AS unread
       FROM appointments a JOIN patients pt ON pt.id=a.patient_id JOIN users u ON u.id=pt.user_id
       JOIN LATERAL (SELECT message, created_at, sender_id FROM chat_messages cm WHERE cm.appointment_id=a.id ORDER BY created_at DESC LIMIT 1) lm ON TRUE
       LEFT JOIN chat_reads r ON r.appointment_id=a.id AND r.user_id=$2
       WHERE a.doctor_id=$1 ORDER BY lm.created_at DESC LIMIT 100`, [dId(req), req.user!.sub]).catch(() => []);
    sendSuccess(res, rows.map(r => ({ ...r, appt_date: ymd(r.appt_date) })));
  } catch (e) { next(e); }
});
router.post('/messages/:appointmentId/read', async (req, res, next) => {
  try {
    await ownAppointment(dId(req), req.params.appointmentId);
    await query(`INSERT INTO chat_reads (user_id, appointment_id, last_read_at) VALUES ($1,$2,NOW()) ON CONFLICT (user_id, appointment_id) DO UPDATE SET last_read_at=NOW()`, [req.user!.sub, req.params.appointmentId]);
    sendSuccess(res, { read: true });
  } catch (e) { next(e); }
});

/* ── performance & quality ──────────────────────────────────────────── */
router.get('/analytics', async (req, res, next) => {
  try {
    const id = dId(req);
    const days = Math.min(365, Math.max(30, Number(req.query.days) || 90));
    const [t] = await query<any>(
      `SELECT COUNT(*) FILTER (WHERE status='completed')::int AS completed,
              COUNT(*) FILTER (WHERE status='cancelled')::int AS cancelled,
              COUNT(*) FILTER (WHERE status='cancelled' AND cancellation_reason ILIKE '%doctor%')::int AS cancelled_by_doctor,
              COUNT(*) FILTER (WHERE status='no_show')::int AS no_shows,
              COUNT(*) FILTER (WHERE status IN ('completed','cancelled','no_show'))::int AS closed,
              ROUND(AVG(EXTRACT(EPOCH FROM (accepted_at - created_at))/60) FILTER (WHERE accepted_at IS NOT NULL AND accepted_at > created_at))::int AS avg_confirm_minutes,
              COUNT(DISTINCT patient_id) FILTER (WHERE status='completed')::int AS patients
       FROM appointments WHERE doctor_id=$1 AND appt_date >= $2::date AND appt_date <= $3::date`, [id, today(-days), today()])
      .catch(() => [{ completed: 0, cancelled: 0, cancelled_by_doctor: 0, no_shows: 0, closed: 0, avg_confirm_minutes: null, patients: 0 }]);
    const weekly = await query<any>(
      `SELECT date_trunc('week', appt_date)::date AS wk, COUNT(*) FILTER (WHERE status='completed')::int AS completed,
              COUNT(*) FILTER (WHERE status IN ('cancelled','no_show'))::int AS lost
       FROM appointments WHERE doctor_id=$1 AND appt_date >= $2::date AND appt_date <= $3::date GROUP BY 1 ORDER BY 1`, [id, today(-days), today()]).catch(() => []);
    const byType = await query<any>(`SELECT consult_type, COUNT(*)::int AS n FROM appointments WHERE doctor_id=$1 AND status='completed' AND appt_date >= $2::date GROUP BY 1`, [id, today(-days)]).catch(() => []);
    const ratings = await query<any>(`SELECT rating, COUNT(*)::int AS n FROM reviews WHERE doctor_id=$1 GROUP BY rating`, [id]).catch(() => []);
    const recent = await query<any>(`SELECT r.rating, r.review_text, r.created_at, u.full_name AS patient_name FROM reviews r JOIN patients p ON p.id=r.patient_id JOIN users u ON u.id=p.user_id WHERE r.doctor_id=$1 ORDER BY r.created_at DESC LIMIT 6`, [id]).catch(() => []);
    const doc = await queryOne<any>('SELECT avg_rating, total_reviews, medical_system FROM doctors WHERE id=$1', [id]);
    const openQs = await queryOne<any>(`SELECT COUNT(*)::int AS n FROM doctor_questions WHERE specialty=$1 AND status='pending'`, [doc?.medical_system]).catch(() => ({ n: 0 }));
    const answered = await queryOne<any>(`SELECT COUNT(*)::int AS n FROM doctor_questions WHERE doctor_id=$1 AND status<>'pending'`, [id]).catch(() => ({ n: 0 }));
    const complaints = await queryOne<any>(
      `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE c.status NOT IN ('resolved','closed'))::int AS open FROM complaints c
       JOIN appointments a ON a.id::text = c.appointment_id::text WHERE a.doctor_id=$1 AND c.created_at > NOW() - ($2::int * INTERVAL '1 day')`, [id, days]).catch(() => ({ total: 0, open: 0 }));
    const breaches = await queryOne<any>(`SELECT COUNT(*)::int AS n FROM sla_breaches WHERE doctor_id=$1 AND breached_at > NOW() - ($2::int * INTERVAL '1 day')`, [id, days]).catch(() => ({ n: 0 }));
    const completion = t.closed ? Math.round((t.completed / t.closed) * 100) : null;
    sendSuccess(res, {
      days, totals: { ...t, completion_rate: completion, rating: Number(doc?.avg_rating) || 0, reviews: doc?.total_reviews || 0 },
      weekly: weekly.map(w => ({ week: ymd(w.wk), completed: w.completed, lost: w.lost })), by_type: byType,
      ratings: [5, 4, 3, 2, 1].map(r => ({ rating: r, n: ratings.find((x: any) => Number(x.rating) === r)?.n || 0 })), recent_reviews: recent,
      quality: { missed: t.no_shows, cancelled_by_doctor: t.cancelled_by_doctor, avg_confirm_minutes: t.avg_confirm_minutes, open_questions: openQs?.n || 0, answered_questions: answered?.n || 0,
        complaints: complaints?.total || 0, open_complaints: complaints?.open || 0, instant_breaches: breaches?.n || 0 },
    });
  } catch (e) { next(e); }
});

/* ── earnings & payouts ─────────────────────────────────────────────── */
router.get('/earnings', async (req, res, next) => {
  try {
    const id = dId(req);
    const [l] = await query<any>(
      `SELECT COALESCE(SUM(amount_paise) FILTER (WHERE entry_type='doctor_earning'),0)::bigint AS earned,
              COALESCE(-SUM(amount_paise) FILTER (WHERE entry_type='doctor_earning_reversal'),0)::bigint AS reversed,
              COALESCE(-SUM(amount_paise) FILTER (WHERE entry_type='payout'),0)::bigint AS paid_out
       FROM ledger_entries WHERE doctor_id=$1`, [id]).catch(() => [{ earned: 0, reversed: 0, paid_out: 0 }]);
    const [a] = await query<any>(
      `SELECT COALESCE(SUM(COALESCE(fee_paise, fee*100) * (1 - COALESCE(commission_pct,0)/100)) FILTER (WHERE status IN ('booked','confirmed','ongoing') AND payment_status='paid'),0)::bigint AS pending,
              COALESCE(SUM(COALESCE(fee_paise, fee*100) * COALESCE(commission_pct,0)/100) FILTER (WHERE status='completed'),0)::bigint AS commission,
              COALESCE(SUM(COALESCE(fee_paise, fee*100)) FILTER (WHERE status='completed'),0)::bigint AS gross,
              COUNT(*) FILTER (WHERE payment_status IN ('refunded','refund_pending'))::int AS refunds
       FROM appointments WHERE doctor_id=$1`, [id]).catch(() => [{ pending: 0, commission: 0, gross: 0, refunds: 0 }]);
    const monthly = await query<any>(
      `SELECT to_char(date_trunc('month', created_at + INTERVAL '330 minutes'), 'YYYY-MM') AS month,
              COALESCE(SUM(amount_paise) FILTER (WHERE entry_type IN ('doctor_earning','doctor_earning_reversal')),0)::bigint AS net
       FROM ledger_entries WHERE doctor_id=$1 AND created_at > NOW() - INTERVAL '12 months' GROUP BY 1 ORDER BY 1`, [id]).catch(() => []);
    const payouts = await query<any>(`SELECT id, amount_paise, reference, note, created_at FROM doctor_payouts WHERE doctor_id=$1 ORDER BY created_at DESC LIMIT 50`, [id]).catch(() => []);
    const entries = await query<any>(
      `SELECT l.entry_type, l.amount_paise, l.created_at, l.note, a.appt_date, u.full_name AS patient_name FROM ledger_entries l
       LEFT JOIN appointments a ON a.id=l.appointment_id LEFT JOIN patients p ON p.id=a.patient_id LEFT JOIN users u ON u.id=p.user_id
       WHERE l.doctor_id=$1 ORDER BY l.created_at DESC LIMIT 60`, [id]).catch(() => []);
    const commission = await queryOne<any>(`SELECT COALESCE(d.commission_accepted_pct, d.commission_pct, (SELECT (value->>'default_pct')::numeric FROM platform_settings WHERE key='commission'), 0) AS pct FROM doctors d WHERE d.id=$1`, [id]).catch(() => null);
    const earned = Number(l.earned), reversed = Number(l.reversed), paid = Number(l.paid_out);
    sendSuccess(res, {
      summary: { earned, reversed, net: earned - reversed, paid_out: paid, payable: earned - reversed - paid, pending: Number(a.pending), commission: Number(a.commission), gross: Number(a.gross), refunds: a.refunds, commission_pct: Number(commission?.pct || 0) },
      monthly: monthly.map(m => ({ month: m.month, net: Number(m.net) })), payouts, entries: entries.map(e => ({ ...e, appt_date: ymd(e.appt_date) })),
    });
  } catch (e) { next(e); }
});

/* ── credentials & signature ────────────────────────────────────────── */
const CRED_KINDS = ['qualification', 'registration', 'practice_license', 'certificate', 'other'];
router.get('/credentials', async (req, res, next) => {
  try {
    const rows = await query<any>('SELECT * FROM doctor_credentials WHERE doctor_id=$1 ORDER BY kind, created_at', [dId(req)]);
    const events = await query<any>('SELECT action, note, created_at, credential_id FROM credential_events WHERE doctor_id=$1 ORDER BY created_at DESC LIMIT 40', [dId(req)]);
    sendSuccess(res, {
      credentials: rows.map(r => ({ ...r, issued_on: ymd(r.issued_on), valid_until: ymd(r.valid_until), next_review_at: ymd(r.next_review_at), document_key: undefined, has_document: !!r.document_key })),
      events,
    });
  } catch (e) { next(e); }
});
router.post('/credentials/upload-url', async (req, res, next) => {
  try {
    const type = String(req.body?.content_type || '');
    if (!['application/pdf', 'image/jpeg', 'image/png', 'image/webp'].includes(type)) throw new AppError(400, 'INVALID', 'Upload a PDF or photo.');
    const key = `credentials/${dId(req)}/${crypto.randomBytes(8).toString('hex')}.${type === 'application/pdf' ? 'pdf' : type.split('/')[1]}`;
    sendSuccess(res, { upload_url: signedPutUrl(key, type), key });
  } catch (e) { next(e); }
});
router.post('/credentials', async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!CRED_KINDS.includes(b.kind) || !s(b.title, 200)) throw new AppError(400, 'MISSING_FIELDS', 'Choose a type and give a title.');
    const key = typeof b.document_key === 'string' && b.document_key.startsWith(`credentials/${dId(req)}/`) ? b.document_key : null;
    const [row] = await query<any>(
      `INSERT INTO doctor_credentials (doctor_id, kind, title, issuer, number, issued_on, valid_until, document_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [dId(req), b.kind, s(b.title, 200), s(b.issuer, 200), s(b.number, 80), isDate(b.issued_on) ? b.issued_on : null, isDate(b.valid_until) ? b.valid_until : null, key]);
    await query('INSERT INTO credential_events (doctor_id, credential_id, action, actor_id, note) VALUES ($1,$2,$3,$4,$5)', [dId(req), row.id, 'submitted', req.user!.sub, s(b.title, 200)]);
    sendCreated(res, row);
  } catch (e) { next(e); }
});
router.post('/credentials/:id/renew', async (req, res, next) => {
  try {
    const b = req.body || {};
    const c = await queryOne<any>('SELECT * FROM doctor_credentials WHERE id=$1 AND doctor_id=$2', [req.params.id, dId(req)]);
    if (!c) throw new AppError(404, 'NOT_FOUND', 'Credential not found.');
    const key = typeof b.document_key === 'string' && b.document_key.startsWith(`credentials/${dId(req)}/`) ? b.document_key : c.document_key;
    await query(`UPDATE doctor_credentials SET status='pending', valid_until=$2, document_key=$3, number=COALESCE($4, number), review_note=NULL, updated_at=NOW() WHERE id=$1`,
      [c.id, isDate(b.valid_until) ? b.valid_until : null, key, s(b.number, 80)]);
    await query('INSERT INTO credential_events (doctor_id, credential_id, action, actor_id, note) VALUES ($1,$2,$3,$4,$5)', [dId(req), c.id, 'renewal_submitted', req.user!.sub, b.valid_until ? `Valid until ${b.valid_until}` : null]);
    sendSuccess(res, { submitted: true });
  } catch (e) { next(e); }
});
router.delete('/credentials/:id', async (req, res, next) => {
  try {
    const r = await query(`DELETE FROM doctor_credentials WHERE id=$1 AND doctor_id=$2 AND status IN ('pending','rejected') RETURNING id`, [req.params.id, dId(req)]);
    if (!r.length) throw new AppError(409, 'LOCKED', 'Verified credentials can only be changed by renewing them.');
    await query('INSERT INTO credential_events (doctor_id, credential_id, action, actor_id) VALUES ($1,$2,$3,$4)', [dId(req), req.params.id, 'withdrawn', req.user!.sub]);
    sendSuccess(res, { deleted: true });
  } catch (e) { next(e); }
});
router.get('/credentials/:id/document', async (req, res, next) => {
  try {
    const c = await queryOne<any>('SELECT document_key FROM doctor_credentials WHERE id=$1 AND doctor_id=$2', [req.params.id, dId(req)]);
    if (!c?.document_key) throw new AppError(404, 'NOT_FOUND', 'No document.');
    sendSuccess(res, { url: signedGetUrl(c.document_key) });
  } catch (e) { next(e); }
});

router.post('/signature/upload-url', async (req, res, next) => {
  try {
    const type = String(req.body?.content_type || '');
    if (!['image/png', 'image/jpeg'].includes(type)) throw new AppError(400, 'INVALID', 'Upload a PNG or JPG of your signature.');
    const key = `signatures/${dId(req)}/${crypto.randomBytes(6).toString('hex')}.${type === 'image/png' ? 'png' : 'jpg'}`;
    sendSuccess(res, { upload_url: signedPutUrl(key, type), key });
  } catch (e) { next(e); }
});
router.put('/signature', async (req, res, next) => {
  try {
    const key = String(req.body?.key || '');
    if (!key.startsWith(`signatures/${dId(req)}/`)) throw new AppError(400, 'INVALID', 'Upload the signature first.');
    await query('UPDATE doctors SET signature_key=$2 WHERE id=$1', [dId(req), key]);
    await query('INSERT INTO credential_events (doctor_id, action, actor_id, note) VALUES ($1,$2,$3,$4)', [dId(req), 'signature_updated', req.user!.sub, null]);
    sendSuccess(res, { saved: true });
  } catch (e) { next(e); }
});
router.put('/clinic', async (req, res, next) => {
  try { await query('UPDATE doctors SET clinic_address=$2 WHERE id=$1', [dId(req), s(req.body?.clinic_address, 300)]); sendSuccess(res, { saved: true }); } catch (e) { next(e); }
});

export default router;
