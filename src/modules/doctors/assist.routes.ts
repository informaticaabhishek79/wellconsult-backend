import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { query, queryOne } from '../../config/database';
import { sendSuccess } from '../../utils/apiResponse';
import { AppError } from '../../middleware/errorHandler';
import { redis } from '../../config/redis';
import { ruleFor, scopeProblem } from './practice';
import { patientAllergies } from '../clinical/clinical.routes';
import { checkAllergies } from '../clinical/allergy';
import { doctorAccess, logView } from '../intelligence/access';
import { gatherInputs } from '../intelligence/insights.service';
import { structured } from '../intelligence/ai';

/* ──────────────────────────────────────────────────────────────────────────
   Veda Assist for doctors. Drafts, never decisions:
   • brief      — what to know before the consultation
   • draft      — consultation record from dictation, the chat and the intake form
   • rx-suggest — a starting prescription within the doctor's system and scope
   • rx-check   — safety review of the prescription being written
   • care-plan  — patient-friendly care plan in the patient's language
   • reply      — a reply to the patient's latest chat message
   Every run is logged with its output; the doctor reviews and applies field by field.
   Patient records beyond this visit are used only when the doctor has access to them.
   ────────────────────────────────────────────────────────────────────────── */

const router = Router();
router.use(authenticate, authorize('doctor'));

const DAILY_LIMIT = Number(process.env.DOCTOR_AI_DAILY_LIMIT || 200);
const IST = 330 * 60000;
const today = () => new Date(Date.now() + IST).toISOString().slice(0, 10);
const ymd = (v: any): string | null => { if (!v) return null; if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v; const t = new Date(v).getTime(); return Number.isNaN(t) ? null : new Date(t + IST).toISOString().slice(0, 10); };
const ageOf = (dob: any) => { const d = ymd(dob); if (!d) return null; const a = (Date.now() - new Date(d).getTime()) / 31557600000; return a > 0 && a < 130 ? Math.floor(a) : null; };
const s = (v: any, n = 500) => (v == null ? '' : String(v).slice(0, n));
const dId = (req: any) => req.user!.doctorId as string;
const LANGS = ['English', 'Hindi', 'Marathi', 'Bengali', 'Tamil', 'Telugu', 'Gujarati', 'Kannada', 'Malayalam', 'Punjabi', 'Odia', 'Urdu'];

async function ownAppointment(doctorId: string, apptId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(apptId)) throw new AppError(404, 'NOT_FOUND', 'Appointment not found.');
  const a = await queryOne<any>(
    `SELECT a.*, u.full_name AS patient_name, pt.gender AS patient_gender, pt.date_of_birth AS patient_dob, pt.user_id AS patient_user_id
     FROM appointments a JOIN patients pt ON pt.id=a.patient_id JOIN users u ON u.id=pt.user_id WHERE a.id=$1 AND a.doctor_id=$2`, [apptId, doctorId]);
  if (!a) throw new AppError(404, 'NOT_FOUND', 'Appointment not found.');
  return a;
}

/** One budget per doctor per day, so a runaway client can't run up costs. */
async function spend(doctorId: string) {
  const key = `ai:doctor:${doctorId}:${today()}`;
  try {
    const n = await redis.incr(key);
    if (n === 1) await redis.expire(key, 2 * 86400);
    if (n > DAILY_LIMIT) throw new AppError(429, 'AI_LIMIT', `You've used today's ${DAILY_LIMIT} Veda Assist requests. It resets at midnight.`);
    return n;
  } catch (e) { if (e instanceof AppError) throw e; return 0; }
}

async function record(doctorId: string, apptId: string | null, kind: string, r: { data: any; model: string; usage: { input: number; output: number } }, input?: any) {
  const row = await queryOne<any>(
    `INSERT INTO doctor_ai_runs (doctor_id, appointment_id, kind, model, input_tokens, output_tokens, input, output) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, created_at`,
    [doctorId, apptId, kind, r.model, r.usage.input, r.usage.output, input ? JSON.stringify(input) : null, JSON.stringify(r.data)]).catch(() => null);
  return row ? Number(row.id) : null;
}

const parse = (v: any) => { if (v && typeof v === 'object') return v; try { return JSON.parse(v); } catch { return v || null; } };

/** Everything known for this visit, within what the doctor may see. */
async function visitContext(doctorId: string, a: any, opts: { records?: boolean } = {}) {
  const pid = a.patient_id;
  const [pre, hist, allergies, meds, note, previous, vitals, access] = await Promise.all([
    queryOne<any>('SELECT chief_complaint, duration, severity, symptoms, current_medicines, vitals, notes, red_flags FROM pre_assessments WHERE appointment_id=$1', [a.id]).catch(() => null),
    queryOne<any>('SELECT blood_group, chronic_conditions, current_medications, past_surgeries, family_history FROM patient_medical_history WHERE patient_id=$1', [pid]).catch(() => null),
    patientAllergies(pid).catch(() => [] as string[]),
    query<any>(`SELECT medicine_name, dosage, end_date FROM medication_schedules WHERE patient_id=$1 AND active AND (end_date IS NULL OR end_date >= $2::date)`, [pid, today()]).catch(() => []),
    queryOne<any>('SELECT data, status FROM emr_notes WHERE appointment_id=$1', [a.id]).catch(() => null),
    query<any>(`SELECT a2.appt_date, e.data->>'chief_complaint' AS complaint, e.data->>'assessment' AS assessment, e.data->>'plan' AS plan FROM emr_notes e JOIN appointments a2 ON a2.id=e.appointment_id
                WHERE e.patient_id=$1 AND e.doctor_id=$2 AND e.appointment_id <> $3 ORDER BY a2.appt_date DESC LIMIT 5`, [pid, doctorId, a.id]).catch(() => []),
    query<any>(`SELECT DISTINCT ON (kind) kind, value, value2, taken_at FROM health_readings WHERE patient_id=$1 ORDER BY kind, taken_at DESC`, [pid]).catch(() => []),
    doctorAccess(doctorId, pid),
  ]);
  const ctx: any = {
    patient: { age: ageOf(a.patient_dob), sex: a.patient_gender || null },
    visit: { date: ymd(a.appt_date), mode: a.consult_type, status: a.status },
    pre_consultation_form: pre ? { ...pre, symptoms: parse(pre.symptoms), vitals: parse(pre.vitals), red_flags: parse(pre.red_flags) } : null,
    medical_history: hist ? { ...hist, chronic_conditions: parse(hist.chronic_conditions), current_medications: parse(hist.current_medications), past_surgeries: parse(hist.past_surgeries) } : null,
    allergies,
    current_medicines: meds.map(m => [m.medicine_name, m.dosage].filter(Boolean).join(' ')),
    this_visit_record_so_far: note?.data || null,
    previous_visits_with_this_doctor: previous.map(p => ({ date: ymd(p.appt_date), complaint: p.complaint, assessment: p.assessment, plan: s(p.plan, 400) })),
    latest_home_readings: vitals.map(v => ({ kind: v.kind, value: v.value2 != null ? `${Number(v.value)}/${Number(v.value2)}` : Number(v.value), date: ymd(v.taken_at) })),
    wider_records: 'not available — the patient has not shared their records with this doctor',
  };
  if (opts.records !== false && access.all) {
    const g = await gatherInputs(pid).catch(() => null);
    if (g && !g.empty) {
      const d: any = g.data;
      ctx.wider_records = { consultations_elsewhere: d.consultations?.slice(0, 8), prescriptions: d.prescriptions?.slice(0, 6), analysed_reports: d.analysed_reports?.slice(0, 8), lab_trends: d.lab_trends, home_readings_180d: d.home_readings_180d, tracked_conditions: d.tracked_conditions };
      ctx.records_used = true;
    }
  } else if (access.summaryIds.size) {
    const sm = await queryOne<any>('SELECT content FROM health_summaries WHERE id = ANY($1) ORDER BY created_at DESC LIMIT 1', [[...access.summaryIds]]).catch(() => null);
    if (sm) ctx.wider_records = { summary_shared_by_patient: sm.content };
  }
  return { ctx, access };
}

async function chatTranscript(a: any, limit = 60) {
  const rows = await query<any>(
    `SELECT cm.sender_id, cm.message, cm.message_type, cm.created_at FROM chat_messages cm WHERE cm.appointment_id=$1 ORDER BY cm.created_at DESC LIMIT $2`, [a.id, limit]).catch(() => []);
  return rows.reverse().map(m => ({ from: m.sender_id === a.patient_user_id ? 'patient' : 'doctor', text: m.message_type && m.message_type !== 'text' ? `[${m.message_type} shared]` : s(m.message, 1200), at: m.created_at }));
}

const doctorSystemPrompt = async (doctorId: string) => {
  const d = await queryOne<any>(`SELECT d.medical_system, d.specialization, u.full_name FROM doctors d JOIN users u ON u.id=d.user_id WHERE d.id=$1`, [doctorId]);
  const sys = String(d?.medical_system || 'allopathy');
  const rule = await ruleFor(sys);
  return { sys, rule, d, base: `You are Veda Assist, a clinical documentation and decision-support assistant for ${d?.full_name || 'a doctor'} (${sys}${d?.specialization ? `, ${d.specialization}` : ''}) on Deemona Doctors, a teleconsultation service in India.
The doctor is the decision-maker. You prepare drafts they review; you never decide. Write for a busy clinician: short, specific, no filler.
Use ONLY the information provided. Never invent findings, history, vitals, results or anything the patient or doctor did not say. If something isn't there, leave it empty or list it as a gap.
Scope of this practitioner: ${rule.note}${rule.block_allopathic ? ' Do not suggest modern (allopathic) drugs.' : ''}${rule.medical_practitioner ? '' : ' They are not a medical practitioner: no diagnoses or medicines — wellness assessment, therapy, diet, exercise and advice only.'}
Teleconsultation: physical examination is limited; flag anything that needs in-person care or urgent attention.` };
};

/* ── 1. Pre-consultation brief ────────────────────────────────────────── */
const BRIEF_TOOL = {
  name: 'write_brief', description: 'Write the pre-consultation brief.',
  input_schema: { type: 'object', properties: {
    headline: { type: 'string', description: 'One line: who, why they are here, the most important context.' },
    key_points: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, attention: { type: 'boolean' } }, required: ['text', 'attention'] }, description: 'Up to 7 facts that matter for this visit (history, medicines, results, trends, previous plans).' },
    red_flags: { type: 'array', items: { type: 'string' }, description: 'Reported symptoms or results that may need urgent or in-person care. Empty if none.' },
    ask: { type: 'array', items: { type: 'string' }, description: 'Up to 6 focused questions to ask the patient.' },
    consider: { type: 'array', items: { type: 'string' }, description: 'Up to 4 clinical considerations (e.g. interactions with current medicines, tests to review). Phrase as considerations, not diagnoses.' },
    gaps: { type: 'array', items: { type: 'string' }, description: 'Important information that is missing.' },
  }, required: ['headline', 'key_points', 'red_flags', 'ask', 'consider', 'gaps'] },
};

router.post('/brief/:appointmentId', async (req, res, next) => {
  try {
    const doc = dId(req);
    const a = await ownAppointment(doc, req.params.appointmentId);
    if (!req.body?.refresh) {
      const cached = await queryOne<any>(`SELECT id, output, created_at FROM doctor_ai_runs WHERE appointment_id=$1 AND doctor_id=$2 AND kind='brief' AND created_at > NOW() - INTERVAL '6 hours' ORDER BY id DESC LIMIT 1`, [a.id, doc]).catch(() => null);
      if (cached) { sendSuccess(res, { run_id: Number(cached.id), ...cached.output, created_at: cached.created_at, cached: true }); return; }
    }
    await spend(doc);
    const { ctx, access } = await visitContext(doc, a);
    const p = await doctorSystemPrompt(doc);
    const r = await structured<any>({ system: p.base, tool: BRIEF_TOOL, maxTokens: 1500,
      content: [{ type: 'text', text: `Prepare a brief for the upcoming consultation.\n\n${JSON.stringify(ctx)}` }] });
    if (ctx.records_used) await logView(a.patient_id, 'ai_brief', { doctorId: doc, userId: req.user!.sub }).catch(() => {});
    const out = { ...r.data, records: ctx.records_used ? 'full' : access.summaryIds.size ? 'summary' : 'visit_only' };
    const id = await record(doc, a.id, 'brief', { ...r, data: out });
    sendSuccess(res, { run_id: id, ...out, created_at: new Date().toISOString(), cached: false });
  } catch (e) { next(e); }
});

/* ── 2. Draft the consultation record ─────────────────────────────────── */
type SysField = { key: string; label: string; options?: string[]; multi?: boolean };
function draftTool(fields: SysField[]) {
  const sysProps: any = {};
  for (const f of fields.slice(0, 30)) {
    const key = String(f.key || '').replace(/[^a-z0-9_]/gi, '').slice(0, 40);
    if (!key) continue;
    const opts = Array.isArray(f.options) ? f.options.map(o => String(o).slice(0, 60)).slice(0, 20) : null;
    sysProps[key] = opts
      ? { type: 'string', description: `${s(f.label, 80)}. ${f.multi ? 'Comma-separated choices from' : 'One of'}: ${opts.join(' | ')}. Empty if not stated.` }
      : { type: 'string', description: `${s(f.label, 80)}. Empty if not stated.` };
  }
  const str = (d: string) => ({ type: 'string', description: `${d} Empty string if not stated.` });
  return {
    name: 'draft_note', description: 'Draft the consultation record.',
    input_schema: { type: 'object', properties: {
      chief_complaint: str('Main complaint in the patient\'s words, one line.'),
      hpi: str('History of present illness: onset, duration, course, associated symptoms, aggravating/relieving factors.'),
      history: str('Relevant past illness, medicines, surgeries, family and social history.'),
      examination: str('Examination findings or what the patient reported/showed on the call.'),
      vitals: { type: 'object', properties: { bp: { type: 'string' }, pulse: { type: 'string' }, temp: { type: 'string' }, spo2: { type: 'string' }, rr: { type: 'string' }, weight: { type: 'string' } }, description: 'Only values actually stated during this visit.' },
      system: { type: 'object', properties: sysProps, description: 'System-specific fields.' },
      assessment: str('The assessment/diagnosis ONLY if the doctor stated it.'),
      plan: str('Treatment plan, investigations and advice ONLY as the doctor stated them.'),
      follow_up: { type: 'object', properties: { in_days: { type: ['integer', 'null'] }, reason: { type: 'string' }, instructions: { type: 'string' } }, description: 'Only if the doctor mentioned a follow-up.' },
      considerations: { type: 'array', items: { type: 'string' }, description: 'Up to 4 points the doctor may want to consider that were NOT stated (possible assessments to rule out, missing red-flag questions). Never put these into the fields above.' },
      uncertain: { type: 'array', items: { type: 'string' }, description: 'Anything ambiguous in the dictation or chat that the doctor should check.' },
    }, required: ['chief_complaint', 'hpi', 'history', 'examination', 'vitals', 'system', 'assessment', 'plan', 'follow_up', 'considerations', 'uncertain'] },
  };
}

router.post('/draft/:appointmentId', async (req, res, next) => {
  try {
    const doc = dId(req);
    const a = await ownAppointment(doc, req.params.appointmentId);
    const b = req.body || {};
    const dictation = s(b.dictation, 12000).trim();
    const chat = b.include_chat === false ? [] : await chatTranscript(a, 80);
    const { ctx } = await visitContext(doc, a, { records: false });
    if (!dictation && !chat.length && !ctx.pre_consultation_form) throw new AppError(400, 'NOTHING_TO_DRAFT', 'Dictate or type your notes first — there is no chat or intake form to draft from.');
    await spend(doc);
    const p = await doctorSystemPrompt(doc);
    const fields: SysField[] = Array.isArray(b.system_fields) ? b.system_fields : [];
    const r = await structured<any>({ system: `${p.base}
Task: turn the doctor's dictation/notes, the consultation chat and the patient's intake form into a structured consultation record.
The doctor's dictation is the primary source; the patient's own statements (chat, intake) can fill the history. Put the assessment and plan ONLY as the doctor stated them. Keep clinical shorthand where the doctor used it. Same language as the doctor's notes for clinical fields (English if mixed).`,
      tool: draftTool(fields), maxTokens: 3000,
      content: [{ type: 'text', text: JSON.stringify({ doctor_dictation_or_notes: dictation || null, consultation_chat: chat, intake_and_history: { patient: ctx.patient, pre_consultation_form: ctx.pre_consultation_form, medical_history: ctx.medical_history, allergies: ctx.allergies, current_medicines: ctx.current_medicines }, record_so_far: ctx.this_visit_record_so_far }) }] });
    const id = await record(doc, a.id, 'draft', r, { dictation_chars: dictation.length, chat_messages: chat.length });
    sendSuccess(res, { run_id: id, sources: { dictation: !!dictation, chat_messages: chat.length, intake: !!ctx.pre_consultation_form }, ...r.data });
  } catch (e) { next(e); }
});

/* ── 3. Prescription: suggest and check ───────────────────────────────── */
const CHECK = { type: 'object', properties: { severity: { type: 'string', enum: ['high', 'moderate', 'info'] }, items: { type: 'array', items: { type: 'string' } }, text: { type: 'string' } }, required: ['severity', 'items', 'text'] };
const ITEM = (kinds: string[]) => ({ type: 'object', properties: {
  kind: { type: 'string', enum: kinds }, medicine_name: { type: 'string', description: 'Name with strength/form, as it would be written on the prescription.' }, dosage: { type: 'string' },
  frequency: { type: 'string', description: 'e.g. Twice daily, 1-0-1, At bedtime' }, duration_days: { type: ['integer', 'null'] }, instructions: { type: 'string', description: 'e.g. after food' },
  why: { type: 'string', description: 'One line: why this item, for the doctor.' } }, required: ['kind', 'medicine_name', 'dosage', 'frequency', 'duration_days', 'instructions', 'why'] });

async function rxContext(doc: string, a: any, b: any) {
  const { ctx } = await visitContext(doc, a, { records: true });
  const favourites = await query<any>(`SELECT name, kind, dosage, frequency FROM doctor_medicines WHERE doctor_id=$1 ORDER BY use_count DESC LIMIT 60`, [doc]).catch(() => []);
  const sets = await query<any>(`SELECT name, items FROM rx_templates WHERE doctor_id=$1 ORDER BY name LIMIT 20`, [doc]).catch(() => []);
  const items = (Array.isArray(b.items) ? b.items : []).filter((i: any) => i?.medicine_name).slice(0, 30)
    .map((i: any) => ({ kind: s(i.kind, 20) || 'medicine', medicine_name: s(i.medicine_name, 200), dosage: s(i.dosage, 120), frequency: s(i.frequency, 120), duration_days: i.duration_days || null, instructions: s(i.instructions, 300) }));
  return { ctx, items, favourites, sets: sets.map(x => ({ name: x.name, items: (parse(x.items) || []).map((i: any) => i.medicine_name) })), diagnosis: s(b.diagnosis, 300) };
}
function deterministicChecks(allergies: string[], names: string[]) {
  return checkAllergies(allergies, names).map(w => ({ severity: 'high', items: [w.medicine], text: w.reason, source: 'allergy record' }));
}

router.post('/rx-suggest/:appointmentId', async (req, res, next) => {
  try {
    const doc = dId(req);
    const a = await ownAppointment(doc, req.params.appointmentId);
    const b = req.body || {};
    const x = await rxContext(doc, a, b);
    const diagnosis = x.diagnosis || x.ctx.this_visit_record_so_far?.assessment;
    if (!diagnosis) throw new AppError(400, 'NEED_DIAGNOSIS', 'Write the diagnosis (or assessment) first, so suggestions fit it.');
    await spend(doc);
    const p = await doctorSystemPrompt(doc);
    const kinds = p.rule.allowed_kinds;
    const r = await structured<any>({ system: `${p.base}
Task: suggest a starting plan for this diagnosis that the doctor will edit. Prefer the doctor's own frequently used items and saved sets when they fit. Use standard adult/paediatric dosing appropriate to the patient's age; when weight is needed and unknown, say so in "why". Avoid anything that conflicts with the allergies, current medicines or conditions; mention relevant cautions in checks. Keep it minimal: only what the diagnosis needs. Allowed item kinds: ${kinds.join(', ')}.`,
      tool: { name: 'suggest_rx', description: 'Suggest prescription items.', input_schema: { type: 'object', properties: {
        items: { type: 'array', items: ITEM(kinds), description: 'Up to 8 items.' }, advice: { type: 'string', description: 'Short advice for the patient, including warning signs.' },
        checks: { type: 'array', items: CHECK, description: 'Interactions, contraindications, dose cautions for this patient.' } }, required: ['items', 'advice', 'checks'] } },
      maxTokens: 2500,
      content: [{ type: 'text', text: JSON.stringify({ diagnosis, notes: s(b.notes, 1000) || null, already_on_this_prescription: x.items, patient: x.ctx.patient, allergies: x.ctx.allergies, current_medicines: x.ctx.current_medicines, medical_history: x.ctx.medical_history, recent_results: x.ctx.wider_records?.analysed_reports?.slice?.(0, 4) || null, this_visit: x.ctx.this_visit_record_so_far, doctor_favourites: x.favourites, doctor_saved_sets: x.sets }) }] });
    // Keep only items within the doctor's scope.
    const removed: string[] = [];
    const items = (r.data.items || []).filter((it: any) => { const pr = scopeProblem(p.sys, p.rule, [it]); if (pr) removed.push(it.medicine_name); return !pr; });
    const checks = [...deterministicChecks(x.ctx.allergies, items.map((i: any) => i.medicine_name)), ...(r.data.checks || [])];
    const id = await record(doc, a.id, 'rx_suggest', { ...r, data: { ...r.data, items, checks } }, { diagnosis });
    sendSuccess(res, { run_id: id, diagnosis, items, advice: r.data.advice || '', checks, removed });
  } catch (e) { next(e); }
});

router.post('/rx-check/:appointmentId', async (req, res, next) => {
  try {
    const doc = dId(req);
    const a = await ownAppointment(doc, req.params.appointmentId);
    const x = await rxContext(doc, a, req.body || {});
    if (!x.items.length) throw new AppError(400, 'EMPTY', 'Add items to the prescription first.');
    await spend(doc);
    const p = await doctorSystemPrompt(doc);
    const r = await structured<any>({ system: `${p.base}
Task: safety-review the prescription being written for this patient. Check: drug–drug interactions (including with current medicines), drug–condition and drug–allergy conflicts, duplicate therapy, dose/frequency/duration outside usual ranges for the patient's age, pregnancy/lactation cautions when sex and age make it relevant, and missing essentials (e.g. duration). Report only real, specific issues; no generic warnings. If nothing important, return an empty list and say so in summary.`,
      tool: { name: 'check_rx', description: 'Report prescription safety checks.', input_schema: { type: 'object', properties: {
        summary: { type: 'string', description: 'One line overall.' }, checks: { type: 'array', items: CHECK } }, required: ['summary', 'checks'] } },
      maxTokens: 1500,
      content: [{ type: 'text', text: JSON.stringify({ diagnosis: x.diagnosis || x.ctx.this_visit_record_so_far?.assessment || null, prescription: x.items, patient: x.ctx.patient, allergies: x.ctx.allergies, current_medicines: x.ctx.current_medicines, medical_history: x.ctx.medical_history, latest_home_readings: x.ctx.latest_home_readings, recent_results: x.ctx.wider_records?.analysed_reports?.slice?.(0, 4) || null }) }] });
    const checks = [...deterministicChecks(x.ctx.allergies, x.items.map((i: any) => i.medicine_name)), ...(r.data.checks || [])];
    const id = await record(doc, a.id, 'rx_check', { ...r, data: { ...r.data, checks } });
    sendSuccess(res, { run_id: id, summary: r.data.summary, checks });
  } catch (e) { next(e); }
});

/* ── 4. Patient care plan in the patient's language ───────────────────── */
router.post('/care-plan/:appointmentId', async (req, res, next) => {
  try {
    const doc = dId(req);
    const a = await ownAppointment(doc, req.params.appointmentId);
    const lang = LANGS.includes(req.body?.language) ? req.body.language : 'English';
    const { ctx } = await visitContext(doc, a, { records: false });
    const rx = await query<any>(`SELECT pi.kind, pi.medicine_name, pi.dosage, pi.frequency, pi.duration_days, pi.instructions, p.advice, p.diagnosis FROM prescriptions p JOIN prescription_items pi ON pi.prescription_id=p.id
      WHERE p.appointment_id::text=$1 ORDER BY p.issued_at DESC, pi.id`, [String(a.id)]).catch(() => []);
    const note = ctx.this_visit_record_so_far;
    if (!note?.assessment && !note?.plan && !rx.length) throw new AppError(400, 'NOTHING_TO_DRAFT', 'Write the assessment and plan (or issue the prescription) first.');
    await spend(doc);
    const p = await doctorSystemPrompt(doc);
    const r = await structured<any>({ system: `${p.base}
Task: write the patient's care plan from the doctor's record and prescription, in ${lang}${lang === 'English' ? '' : ' (use the native script; keep medicine names in English)'}. Plain words a non-medical person understands, warm and direct, second person. Do not add treatments, tests or diagnoses the doctor did not write. Warning signs: the specific symptoms for this condition that need urgent care.`,
      tool: { name: 'write_care_plan', description: 'Write the care plan.', input_schema: { type: 'object', properties: {
        diagnosis: { type: 'string', description: 'What the doctor found, in simple words (one line).' }, summary: { type: 'string', description: '2–3 sentences.' },
        advice: { type: 'string', description: 'What to do: medicines in plain words, rest, fluids — as bullet lines starting with "• ".' },
        diet: { type: 'string', description: 'Only if the doctor gave diet advice or it is standard for the stated plan; else empty.' }, lifestyle: { type: 'string', description: 'Else empty.' },
        warning_signs: { type: 'string' }, tests: { type: 'array', items: { type: 'string' }, description: 'Only tests the doctor ordered.' }, follow_up_days: { type: ['integer', 'null'] } },
        required: ['diagnosis', 'summary', 'advice', 'diet', 'lifestyle', 'warning_signs', 'tests', 'follow_up_days'] } },
      maxTokens: 2000,
      content: [{ type: 'text', text: JSON.stringify({ record: note, prescription: rx, patient: ctx.patient, allergies: ctx.allergies }) }] });
    const id = await record(doc, a.id, 'care_plan', r, { language: lang });
    sendSuccess(res, { run_id: id, language: lang, ...r.data });
  } catch (e) { next(e); }
});

/* ── 5. Reply to the patient's message ────────────────────────────────── */
router.post('/reply/:appointmentId', async (req, res, next) => {
  try {
    const doc = dId(req);
    const a = await ownAppointment(doc, req.params.appointmentId);
    const chat = await chatTranscript(a, 30);
    const lastPatient = [...chat].reverse().find(m => m.from === 'patient');
    if (!lastPatient) throw new AppError(400, 'NOTHING_TO_REPLY', 'There is no patient message to reply to yet.');
    await spend(doc);
    const { ctx } = await visitContext(doc, a, { records: false });
    const plan = await queryOne<any>('SELECT diagnosis, advice, warning_signs, follow_up_date FROM care_plans WHERE appointment_id=$1', [a.id]).catch(() => null);
    const p = await doctorSystemPrompt(doc);
    const r = await structured<any>({ system: `${p.base}
Task: draft the doctor's reply to the patient's latest message in this consultation chat. Write as the doctor, first person, in the same language and script the patient used. Brief (under 90 words), kind and clear. Stay consistent with the doctor's record and care plan; do not start new medicines or change doses unless the doctor's instruction says so — instead suggest a consultation. If the message describes anything urgent, the reply must tell them to seek emergency care (call 112) now, and flag it.
${s(req.body?.instruction, 400) ? `The doctor's instruction for this reply: ${s(req.body.instruction, 400)}` : ''}`,
      tool: { name: 'draft_reply', description: 'Draft the reply.', input_schema: { type: 'object', properties: {
        reply: { type: 'string' }, language: { type: 'string' },
        flags: { type: 'array', items: { type: 'object', properties: { severity: { type: 'string', enum: ['urgent', 'review', 'info'] }, text: { type: 'string' } }, required: ['severity', 'text'] }, description: 'Things the doctor should know before sending.' } },
        required: ['reply', 'language', 'flags'] } },
      maxTokens: 800,
      content: [{ type: 'text', text: JSON.stringify({ chat, record: ctx.this_visit_record_so_far, care_plan: plan, patient: ctx.patient, allergies: ctx.allergies, current_medicines: ctx.current_medicines }) }] });
    const id = await record(doc, a.id, 'reply', r);
    sendSuccess(res, { run_id: id, ...r.data });
  } catch (e) { next(e); }
});

/* ── Feedback & usage ─────────────────────────────────────────────────── */
router.patch('/runs/:id', async (req, res, next) => {
  try {
    const used = Array.isArray(req.body?.used) ? req.body.used.map((x: any) => String(x).slice(0, 60)).slice(0, 40) : [];
    await query(`UPDATE doctor_ai_runs SET applied=$3, applied_at=NOW() WHERE id=$1 AND doctor_id=$2`, [req.params.id, dId(req), JSON.stringify(used)]);
    sendSuccess(res, { saved: true });
  } catch (e) { next(e); }
});
router.get('/usage', async (req, res, next) => {
  try {
    const doc = dId(req);
    const used = Number(await redis.get(`ai:doctor:${doc}:${today()}`).catch(() => 0)) || 0;
    const kinds = await query<any>(`SELECT kind, COUNT(*)::int AS runs, COUNT(applied)::int AS applied FROM doctor_ai_runs WHERE doctor_id=$1 AND created_at > NOW() - INTERVAL '30 days' GROUP BY kind`, [doc]).catch(() => []);
    sendSuccess(res, { today: used, limit: DAILY_LIMIT, last_30_days: kinds, languages: LANGS });
  } catch (e) { next(e); }
});

export default router;
