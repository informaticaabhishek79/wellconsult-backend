import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { query, queryOne } from '../../config/database';
import { sendSuccess } from '../../utils/apiResponse';
import { AppError } from '../../middleware/errorHandler';
import { logger } from '../../utils/logger';
import { mailer } from '../../utils/mailer';
import { NotificationService } from '../notifications/notifications.service';
import { effectiveScopes } from '../family/family.service';
import { structured } from '../intelligence/ai';

/* ──────────────────────────────────────────────────────────────────────────
   Follow-up assistant. A few days after a consultation the patient gets a short
   check-in: how they feel, whether they're taking the medicines, side effects,
   new symptoms. Rules decide the minimum escalation; Veda writes the guidance
   (grounded in the doctor's care plan) and a one-line summary for the doctor.
   Worse, not taking medicines, or warning signs → the doctor is notified.
   Emergency symptoms → the patient is told to call 112 immediately.
   ────────────────────────────────────────────────────────────────────────── */

const IST = 330 * 60000;
const ymd = (v: any): string | null => { if (!v) return null; if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v; const t = new Date(v).getTime(); return Number.isNaN(t) ? null : new Date(t + IST).toISOString().slice(0, 10); };
const s = (v: any, n = 500) => (v == null ? '' : String(v).trim().slice(0, n));
const APP_URL = () => process.env.APP_URL || 'https://doctors.deemona.com';
const LEVEL = { none: 0, review: 1, urgent: 2 } as const;
type Level = keyof typeof LEVEL;
const max = (a: Level, b: Level): Level => (LEVEL[a] >= LEVEL[b] ? a : b);

export const SYMPTOMS = [
  { key: 'fever', label: 'Fever' }, { key: 'pain', label: 'More pain' }, { key: 'vomiting', label: 'Vomiting' }, { key: 'diarrhoea', label: 'Loose motions' },
  { key: 'rash', label: 'Rash or itching' }, { key: 'dizziness', label: 'Dizziness' }, { key: 'swelling', label: 'Swelling' }, { key: 'sleep', label: 'Poor sleep' },
  { key: 'breathless', label: 'Breathlessness', red: true }, { key: 'chest_pain', label: 'Chest pain', red: true }, { key: 'confusion', label: 'Confusion or fainting', red: true },
  { key: 'bleeding', label: 'Bleeding', red: true }, { key: 'face_swelling', label: 'Swelling of lips, face or throat', red: true },
];
const RED_TEXT = /\b(chest pain|can'?t breathe|cannot breathe|breathless|short(ness)? of breath|unconscious|faint(ed|ing)?|seizure|fits|stroke|slurred|paraly|blood in (vomit|stool)|vomiting blood|black stool|severe bleeding|suicid|kill myself|swollen (lips|face|tongue|throat)|anaphyla)/i;
const RED_HI = /(सीने में दर्द|साँस|सांस|बेहोश|दौरा|खून|आत्महत्या|सीना)|\b(seene? (me|mein|main) dard|chhati (me|mein) dard|saa?ns (ph?ool|nahi|lene me|lene mein|ruk)|dam ghut|behosh|daura pad|khoon (ki ulti|aa|nikal)|marna chahta|marna chahti)/i;

/* ── Scheduling ───────────────────────────────────────────────────────── */
/** A check-in 3 days after each completed consultation that ended with a plan. */
export async function scheduleCheckins() {
  const rows = await query<any>(
    `SELECT a.id, a.patient_id, a.doctor_id, a.appt_date, pt.user_id, COALESCE(pt.checkins_enabled, TRUE) AS enabled,
            fm.consent_type, fm.scopes, fm.caregiver_status, pt.date_of_birth AS dob, fm.id AS fm_id
     FROM appointments a JOIN patients pt ON pt.id=a.patient_id
     LEFT JOIN family_members fm ON fm.member_user_id=pt.user_id AND fm.active
     WHERE a.status::text='completed' AND a.appt_date BETWEEN (NOW() AT TIME ZONE 'Asia/Kolkata')::date - 10 AND (NOW() AT TIME ZONE 'Asia/Kolkata')::date - 1
       AND NOT EXISTS (SELECT 1 FROM followup_checkins c WHERE c.appointment_id=a.id)
       AND (EXISTS (SELECT 1 FROM prescriptions p WHERE p.appointment_id::text=a.id::text) OR EXISTS (SELECT 1 FROM care_plans cp WHERE cp.appointment_id=a.id)
            OR EXISTS (SELECT 1 FROM emr_notes e WHERE e.appointment_id=a.id AND e.status='final'))
     LIMIT 500`).catch(e => { logger.error('[checkins] schedule query failed', { error: e.message }); return [] as any[]; });
  let n = 0;
  for (const r of rows) {
    // An adult family member who hasn't shared their records: nobody can answer for them, so no check-in.
    const skip = !r.enabled || (r.fm_id && !effectiveScopes(r).includes('records'));
    const due = new Date(`${addDays(ymd(r.appt_date)!, 3)}T10:00:00+05:30`);
    const when = due.getTime() < Date.now() ? new Date(Date.now() + 15 * 60000) : due;
    await query(`INSERT INTO followup_checkins (appointment_id, patient_id, doctor_id, seq, due_at, status) VALUES ($1,$2,$3,1,$4,$5) ON CONFLICT DO NOTHING`,
      [r.id, r.patient_id, r.doctor_id, when, skip ? 'skipped' : 'scheduled']).catch(() => {});
    n++;
  }
  return n;
}
const addDays = (d: string, k: number) => new Date(new Date(`${d}T00:00:00Z`).getTime() + k * 86400000).toISOString().slice(0, 10);

/** Sends due check-ins and expires unanswered ones after 4 days. */
export async function sendDueCheckins() {
  await query(`UPDATE followup_checkins SET status='expired' WHERE status='sent' AND sent_at < NOW() - INTERVAL '4 days'`).catch(() => {});
  const hour = new Date(Date.now() + IST).getUTCHours();
  if (hour < 8 || hour >= 21) return 0; // no check-ins at night (IST)
  const due = await query<any>(
    `SELECT c.id, c.seq, pu.id AS user_id, pu.email, pu.full_name, pu.fcm_token, du.full_name AS doctor_name
     FROM followup_checkins c JOIN patients pt ON pt.id=c.patient_id JOIN users pu ON pu.id=pt.user_id
     JOIN doctors d ON d.id=c.doctor_id JOIN users du ON du.id=d.user_id
     WHERE c.status='scheduled' AND c.due_at <= NOW() ORDER BY c.due_at LIMIT 200`).catch(() => [] as any[]);
  for (const c of due) {
    const title = c.seq > 1 ? `Still feeling the same? Quick check-in for ${c.doctor_name}` : `How are you feeling since your consultation with ${c.doctor_name}?`;
    await NotificationService.send({ userId: c.user_id, type: 'checkin', title, body: 'Takes 30 seconds. Your doctor sees it if anything needs attention.', refType: 'checkin', refId: String(c.id), fcmToken: c.fcm_token } as any).catch(() => {});
    if (c.email && !/@members\.deemona/.test(c.email))
      mailer.emails.send({ to: c.email, subject: title, html: `<div style="font-family:Arial,sans-serif;max-width:520px;color:#334155"><h2 style="color:#5B3BEA">Deemona Doctors</h2>
        <p>Hi ${esc(c.full_name)},</p><p>${esc(title)} Answer 4 quick questions so we can tell you what to do next and let ${esc(c.doctor_name)} know if anything needs attention.</p>
        <p><a href="${APP_URL()}/?page=checkins" style="display:inline-block;background:#5B3BEA;color:#fff;padding:10px 18px;border-radius:10px;text-decoration:none;font-weight:bold">Answer the check-in</a></p>
        <p style="color:#991B1B">In an emergency call 112.</p></div>` }).catch(() => {});
    await query(`UPDATE followup_checkins SET status='sent', sent_at=NOW() WHERE id=$1`, [c.id]);
  }
  return due.length;
}
const esc = (v: any) => String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as any)[c]);

/* ── Context for one check-in ─────────────────────────────────────────── */
async function checkinContext(c: any) {
  const [plan, rx, doses, appt] = await Promise.all([
    queryOne<any>('SELECT diagnosis, summary, advice, warning_signs, follow_up_date FROM care_plans WHERE appointment_id=$1', [c.appointment_id]).catch(() => null),
    query<any>(`SELECT pi.kind, pi.medicine_name, pi.dosage, pi.frequency, pi.duration_days, p.diagnosis FROM prescriptions p JOIN prescription_items pi ON pi.prescription_id=p.id WHERE p.appointment_id::text=$1 ORDER BY pi.id`, [String(c.appointment_id)]).catch(() => []),
    queryOne<any>(`SELECT COUNT(*)::int AS due, COUNT(*) FILTER (WHERE d.status='taken')::int AS taken FROM medication_doses d JOIN medication_schedules s ON s.id=d.schedule_id
                   WHERE s.patient_id=$1 AND d.due_at BETWEEN NOW() - INTERVAL '4 days' AND NOW()`, [c.patient_id]).catch(() => null),
    queryOne<any>(`SELECT a.appt_date, e.data->>'assessment' AS assessment, u.full_name AS doctor_name FROM appointments a JOIN doctors d ON d.id=a.doctor_id JOIN users u ON u.id=d.user_id
                   LEFT JOIN emr_notes e ON e.appointment_id=a.id WHERE a.id=$1`, [c.appointment_id]).catch(() => null),
  ]);
  return { plan, rx, doses: doses?.due ? { due: doses.due, taken: doses.taken } : null, appt };
}

const shape = (c: any) => ({
  id: Number(c.id), appointment_id: c.appointment_id, seq: c.seq, status: c.status, due_at: c.due_at, sent_at: c.sent_at, answered_at: c.answered_at,
  doctor_name: c.doctor_name, doctor_id: c.doctor_id, appt_date: ymd(c.appt_date), diagnosis: c.diagnosis || null,
  response: c.response || null, escalation: c.escalation || null, guidance: c.guidance || null, doctor_summary: c.doctor_summary || null,
  doctor_seen_at: c.doctor_seen_at || null, doctor_note: c.doctor_note || null,
});
const LIST_SQL = `SELECT c.*, a.appt_date, du.full_name AS doctor_name, COALESCE(cp.diagnosis, e.data->>'assessment') AS diagnosis
  FROM followup_checkins c JOIN appointments a ON a.id=c.appointment_id JOIN doctors d ON d.id=c.doctor_id JOIN users du ON du.id=d.user_id
  LEFT JOIN care_plans cp ON cp.appointment_id=c.appointment_id LEFT JOIN emr_notes e ON e.appointment_id=c.appointment_id`;

/* ── Patient ──────────────────────────────────────────────────────────── */
export const patientCheckinsRouter = Router();
patientCheckinsRouter.use(authenticate, authorize('patient'));
async function myPatient(req: any) {
  const p = await queryOne<any>('SELECT id, COALESCE(checkins_enabled, TRUE) AS enabled FROM patients WHERE user_id=$1', [req.user.sub]);
  if (!p) throw new AppError(404, 'NOT_FOUND', 'Patient profile not found.');
  return p;
}

patientCheckinsRouter.get('/', async (req, res, next) => {
  try {
    const p = await myPatient(req);
    const rows = await query<any>(`${LIST_SQL} WHERE c.patient_id=$1 AND c.status IN ('sent','answered') ORDER BY (c.status='sent') DESC, c.due_at DESC LIMIT 30`, [p.id]);
    sendSuccess(res, { enabled: p.enabled, items: rows.map(shape), symptoms: SYMPTOMS });
  } catch (e) { next(e); }
});
patientCheckinsRouter.put('/settings', async (req, res, next) => {
  try {
    const p = await myPatient(req);
    const on = req.body?.enabled !== false;
    await query('UPDATE patients SET checkins_enabled=$2 WHERE id=$1', [p.id, on]);
    if (!on) await query(`UPDATE followup_checkins SET status='skipped' WHERE patient_id=$1 AND status='scheduled'`, [p.id]);
    sendSuccess(res, { enabled: on });
  } catch (e) { next(e); }
});

const TRIAGE_TOOL = {
  name: 'triage_checkin', description: 'Assess the follow-up check-in.',
  input_schema: { type: 'object', properties: {
    escalation: { type: 'string', enum: ['none', 'review', 'urgent'], description: 'urgent = needs emergency or same-day care; review = the doctor should look at this soon; none = recovering as expected.' },
    patient_message: { type: 'string', description: 'What to tell the patient now: 2–4 short sentences, warm and clear, second person.' },
    advice_points: { type: 'array', items: { type: 'string' }, description: 'Up to 4 practical points drawn from the doctor\'s care plan and prescription. No new medicines, no dose changes.' },
    next_step: { type: 'string', enum: ['continue', 'message_doctor', 'book_followup', 'emergency'] },
    doctor_summary: { type: 'string', description: 'One or two lines for the doctor: status, adherence, new symptoms, anything concerning.' },
    language: { type: 'string' },
  }, required: ['escalation', 'patient_message', 'advice_points', 'next_step', 'doctor_summary', 'language'] },
};

patientCheckinsRouter.post('/:id', async (req, res, next) => {
  try {
    const p = await myPatient(req);
    const c = await queryOne<any>(`${LIST_SQL} WHERE c.id=$1 AND c.patient_id=$2`, [req.params.id, p.id]);
    if (!c) throw new AppError(404, 'NOT_FOUND', 'Check-in not found.');
    if (c.status !== 'sent') throw new AppError(409, 'ANSWERED', c.status === 'answered' ? 'You have already answered this check-in.' : 'This check-in is closed.');
    const b = req.body || {};
    const feeling = ['better', 'same', 'worse'].includes(b.feeling) ? b.feeling : null;
    if (!feeling) throw new AppError(400, 'MISSING_FIELDS', 'Tell us how you are feeling.');
    const adherence = ['all', 'some', 'none', 'na'].includes(b.adherence) ? b.adherence : 'na';
    const symptoms = (Array.isArray(b.symptoms) ? b.symptoms : []).filter((x: string) => SYMPTOMS.some(y => y.key === x)).slice(0, 13);
    const response = { feeling, adherence, adherence_reason: s(b.adherence_reason, 60), side_effects: s(b.side_effects, 600), symptoms, details: s(b.details, 1000) };

    // Rules first: these set the minimum, whatever the AI says.
    const freeText = `${response.side_effects} ${response.details}`;
    const red = symptoms.filter((k: string) => SYMPTOMS.find(y => y.key === k)?.red);
    let floor: Level = 'none';
    const reasons: string[] = [];
    if (red.length || RED_TEXT.test(freeText) || RED_HI.test(freeText)) { floor = 'urgent'; reasons.push('warning symptoms'); }
    if (feeling === 'worse') { floor = max(floor, 'review'); reasons.push('feeling worse'); }
    if (adherence === 'none') { floor = max(floor, 'review'); reasons.push('not taking medicines'); }
    if (response.side_effects) { floor = max(floor, 'review'); reasons.push('side effects'); }

    const ctx = await checkinContext(c);
    let ai: any = null, model: string | null = null;
    try {
      const r = await structured<any>({
        system: `You are Veda, the follow-up assistant of Deemona Doctors (India). A patient is answering a check-in a few days after a teleconsultation with ${ctx.appt?.doctor_name || 'their doctor'}.
Use ONLY the doctor's care plan and prescription for advice. Never suggest new medicines, dose changes or stopping medicines — for those, the patient must ask the doctor. Do not diagnose.
If anything sounds like an emergency (chest pain, breathing difficulty, fainting, severe bleeding, swelling of the face or throat, confusion, suicidal thoughts), escalation is urgent, next_step is emergency and the message tells them to call 112 now.
If they feel worse, aren't taking the medicines, or report side effects, the doctor should review. If they're the same, encourage continuing the plan and offer to message the doctor.
Reply in the language the patient wrote in (default English; Hinglish if they wrote Hinglish). Keep medicine names in English.`,
        tool: TRIAGE_TOOL, maxTokens: 900,
        content: [{ type: 'text', text: JSON.stringify({ answers: response, symptom_labels: symptoms.map((k: string) => SYMPTOMS.find(y => y.key === k)?.label), days_since_consultation: Math.round((Date.now() - new Date(`${ymd(c.appt_date)}T12:00:00+05:30`).getTime()) / 86400000), care_plan: ctx.plan, assessment: ctx.appt?.assessment, prescription: ctx.rx, recorded_doses_last_4_days: ctx.doses, rule_minimum_escalation: floor }) }],
      });
      ai = r.data; model = r.model;
    } catch (e: any) { logger.warn('[checkins] AI triage unavailable, using rules', { error: e?.message }); }

    const escalation: Level = max(floor, (ai && LEVEL[ai.escalation as Level] != null ? ai.escalation : 'none') as Level);
    const nextStep = escalation === 'urgent' ? 'emergency' : ai?.next_step && ai.next_step !== 'emergency' ? ai.next_step : escalation === 'review' ? 'message_doctor' : feeling === 'same' ? 'message_doctor' : 'continue';
    const fallback = escalation === 'urgent' ? 'Some of what you describe can be serious. Call 112 or go to the nearest emergency department now.'
      : escalation === 'review' ? `Thanks for letting us know. We've told ${ctx.appt?.doctor_name || 'your doctor'} so they can review. Don't change or stop medicines on your own; message your doctor if you're unsure.`
      : feeling === 'better' ? 'Good to hear you\'re feeling better. Keep following your plan until it ends.' : 'Thanks. Keep following your plan; if you are not improving in a couple of days, message your doctor.';
    const guidance = {
      message: escalation === 'urgent' ? (ai?.escalation === 'urgent' && /112/.test(ai.patient_message || '') ? ai.patient_message : fallback) : ai?.patient_message || fallback,
      points: Array.isArray(ai?.advice_points) ? ai.advice_points.slice(0, 4) : [], next_step: nextStep, language: ai?.language || null,
    };
    const summary = ai?.doctor_summary || [`Feeling ${feeling}`, adherence !== 'na' && `medicines: ${adherence}`, symptoms.length && `new: ${symptoms.join(', ')}`, response.side_effects && `side effects: ${response.side_effects}`].filter(Boolean).join('; ');

    await query(`UPDATE followup_checkins SET status='answered', answered_at=NOW(), answered_by=$3, response=$4, escalation=$5, rule_reasons=$6, guidance=$7, doctor_summary=$8, model=$9 WHERE id=$1 AND patient_id=$2`,
      [c.id, p.id, req.user!.actingOwner || req.user!.sub, JSON.stringify(response), escalation, reasons.join(', ') || null, JSON.stringify(guidance), s(summary, 600), model]);

    // Same, and nothing concerning: one more check-in in 4 days (at most two per consultation).
    if (feeling === 'same' && escalation === 'none' && c.seq < 2)
      await query(`INSERT INTO followup_checkins (appointment_id, patient_id, doctor_id, seq, due_at, status) VALUES ($1,$2,$3,2,NOW() + INTERVAL '4 days','scheduled') ON CONFLICT DO NOTHING`, [c.appointment_id, c.patient_id, c.doctor_id]).catch(() => {});

    if (escalation !== 'none') {
      const du = await queryOne<any>('SELECT u.id, u.fcm_token FROM doctors d JOIN users u ON u.id=d.user_id WHERE d.id=$1', [c.doctor_id]);
      const pn = await queryOne<any>('SELECT u.full_name FROM patients pt JOIN users u ON u.id=pt.user_id WHERE pt.id=$1', [p.id]);
      if (du) NotificationService.send({ userId: du.id, type: 'checkin', title: `${escalation === 'urgent' ? 'Urgent: ' : ''}${pn?.full_name || 'A patient'} — follow-up check-in`, body: s(summary, 180), refType: 'checkin', refId: String(c.id), fcmToken: du.fcm_token } as any).catch(() => {});
    }
    sendSuccess(res, shape({ ...c, status: 'answered', answered_at: new Date(), response, escalation, guidance, doctor_summary: summary }));
  } catch (e) { next(e); }
});

/* ── Doctor ───────────────────────────────────────────────────────────── */
export const doctorCheckinsRouter = Router();
doctorCheckinsRouter.use(authenticate, authorize('doctor'));

doctorCheckinsRouter.get('/', async (req, res, next) => {
  try {
    const doc = req.user!.doctorId;
    const filter = req.query.filter === 'all' ? '' : `AND c.escalation IN ('review','urgent') AND c.doctor_seen_at IS NULL`;
    const rows = await query<any>(
      `SELECT c.*, a.appt_date, pu.full_name AS patient_name, pt.id AS patient_id, COALESCE(cp.diagnosis, e.data->>'assessment') AS diagnosis
       FROM followup_checkins c JOIN appointments a ON a.id=c.appointment_id JOIN patients pt ON pt.id=c.patient_id JOIN users pu ON pu.id=pt.user_id
       LEFT JOIN care_plans cp ON cp.appointment_id=c.appointment_id LEFT JOIN emr_notes e ON e.appointment_id=c.appointment_id
       WHERE c.doctor_id=$1 AND c.status='answered' ${filter} ORDER BY (c.escalation='urgent') DESC, c.answered_at DESC LIMIT 100`, [doc]);
    const counts = await queryOne<any>(
      `SELECT COUNT(*) FILTER (WHERE status='answered' AND escalation IN ('review','urgent') AND doctor_seen_at IS NULL)::int AS attention,
              COUNT(*) FILTER (WHERE status='answered' AND answered_at > NOW() - INTERVAL '30 days')::int AS answered_30d,
              COUNT(*) FILTER (WHERE status IN ('sent','answered','expired') AND sent_at > NOW() - INTERVAL '30 days')::int AS sent_30d,
              COUNT(*) FILTER (WHERE status='answered' AND answered_at > NOW() - INTERVAL '30 days' AND response->>'feeling'='better')::int AS better_30d
       FROM followup_checkins WHERE doctor_id=$1`, [doc]);
    sendSuccess(res, { counts, items: rows.map(r => ({ ...shape(r), patient_name: r.patient_name, patient_id: r.patient_id, rule_reasons: r.rule_reasons })), symptoms: SYMPTOMS });
  } catch (e) { next(e); }
});
doctorCheckinsRouter.post('/:id/seen', async (req, res, next) => {
  try {
    const r = await queryOne<any>(`UPDATE followup_checkins SET doctor_seen_at=NOW(), doctor_note=$3 WHERE id=$1 AND doctor_id=$2 RETURNING id`, [req.params.id, req.user!.doctorId, s(req.body?.note, 500) || null]);
    if (!r) throw new AppError(404, 'NOT_FOUND', 'Check-in not found.');
    sendSuccess(res, { seen: true });
  } catch (e) { next(e); }
});
