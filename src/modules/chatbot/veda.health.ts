import AWS from 'aws-sdk';
import crypto from 'crypto';
import { query, queryOne } from '../../config/database';
import { logger } from '../../utils/logger';

/* ──────────────────────────────────────────────────────────────────────────
   Veda — health-record capabilities.
   Everything here reads the patient's own records, and only after they have
   switched on "Let Veda use my health records". Every read is written to
   veda_access_log so the patient (and compliance) can see what Veda opened.
   Nothing here changes treatment: Veda explains what doctors wrote and points
   back to the doctor.
   ────────────────────────────────────────────────────────────────────────── */

const r2 = new AWS.S3({
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  accessKeyId: process.env.R2_ACCESS_KEY_ID,
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  region: 'auto',
  signatureVersion: 'v4',
});
const BUCKET = process.env.R2_BUCKET || 'onlineconsultation';

const PDF_MAX = 9 * 1024 * 1024;
const IMG_MAX = 4.5 * 1024 * 1024;

export type Source = { kind: 'report' | 'prescription' | 'care_plan' | 'vitals' | 'medicines' | 'history'; id?: string; title: string; date?: string | null };
export type Attachment = { type: 'document' | 'image'; media_type: string; data: string; title: string };

/* ── consent ─────────────────────────────────────────────────────────── */

export async function getConsent(userId: string): Promise<{ granted: boolean; granted_at: string | null }> {
  const r = await queryOne<any>('SELECT granted_at, revoked_at FROM veda_consents WHERE user_id=$1', [userId]).catch(() => null);
  const granted = !!r?.granted_at && !r?.revoked_at;
  return { granted, granted_at: granted ? r.granted_at : null };
}

export async function setConsent(userId: string, actorId: string, granted: boolean) {
  if (granted) {
    await query(`INSERT INTO veda_consents (user_id, granted_at, granted_by, revoked_at) VALUES ($1, NOW(), $2, NULL)
                 ON CONFLICT (user_id) DO UPDATE SET granted_at=NOW(), granted_by=$2, revoked_at=NULL`, [userId, actorId]);
  } else {
    await query(`INSERT INTO veda_consents (user_id, revoked_at, granted_by) VALUES ($1, NOW(), $2)
                 ON CONFLICT (user_id) DO UPDATE SET revoked_at=NOW(), granted_by=$2`, [userId, actorId]);
  }
  await logAccess(userId, actorId, granted ? 'consent_granted' : 'consent_revoked', null, null);
  return getConsent(userId);
}

/* ── audit ───────────────────────────────────────────────────────────── */

export async function logAccess(userId: string, actorId: string, action: string, refType: string | null, refIds: string[] | null) {
  await query(`INSERT INTO veda_access_log (user_id, actor_user_id, action, ref_type, ref_ids) VALUES ($1,$2,$3,$4,$5)`,
    [userId, actorId, action, refType, refIds?.length ? refIds.join(',') : null]).catch(e => logger.error('Veda access log failed', { error: e?.message }));
}

export async function accessLog(userId: string) {
  return query<any>(`SELECT action, ref_type, ref_ids, created_at, (actor_user_id <> user_id) AS by_family
                     FROM veda_access_log WHERE user_id=$1 ORDER BY created_at DESC LIMIT 30`, [userId]).catch(() => []);
}

/* ── tools ───────────────────────────────────────────────────────────── */

export const HEALTH_TOOLS: any[] = [
  {
    name: 'list_my_reports',
    description: "List the patient's uploaded medical reports and documents (name, category, date). Use before read_report to find the right one.",
    input_schema: { type: 'object', properties: { search: { type: 'string', description: 'Optional words to match in the report name, e.g. "blood", "thyroid", "x-ray".' } } },
  },
  {
    name: 'read_report',
    description: 'Open one of the patient\'s uploaded reports (PDF or image) so you can read it and explain it. Read at most 2 per answer. Always cite it as [Report: name, date].',
    input_schema: { type: 'object', properties: { record_id: { type: 'string' } }, required: ['record_id'] },
  },
  {
    name: 'get_my_prescriptions',
    description: 'Get prescriptions written for the patient by Deemona doctors: medicines, dosage, frequency, duration and the doctor\'s instructions. Use to explain a prescription in simple words. Cite as [Prescription: doctor, date].',
    input_schema: { type: 'object', properties: { limit: { type: 'number', description: 'How many recent prescriptions, default 3.' } } },
  },
  {
    name: 'get_my_medicines',
    description: "Get the patient's medicine reminders for today (from approved prescriptions or added by the patient) and 7-day adherence.",
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'get_my_care_plans',
    description: 'Get the care plans doctors wrote after consultations: advice, diet, lifestyle, warning signs, tests to do, and follow-up dates. Use for follow-up questions.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'get_my_vitals',
    description: "Get the patient's latest recorded readings (blood pressure, sugar, weight, temperature, SpO2, pulse) with whether each is in range.",
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'propose_consultation_summary',
    description: 'Prepare a short pre-consultation summary for one of the patient\'s upcoming appointments (from get_my_appointments), from what they told you. It is NOT sent until the patient taps "Send to doctor". Only use facts the patient gave you.',
    input_schema: {
      type: 'object',
      properties: {
        appointment_id: { type: 'string' },
        chief_complaint: { type: 'string', description: 'Main problem in the patient\'s words, one sentence.' },
        duration: { type: 'string', description: 'How long, e.g. "3 days".' },
        symptoms: { type: 'array', items: { type: 'string' } },
        severity: { type: 'number', description: '1–10 if the patient said it.' },
        notes: { type: 'string', description: 'Other relevant facts the patient mentioned: medicines already taken, triggers, questions for the doctor.' },
      },
      required: ['appointment_id', 'chief_complaint'],
    },
  },
  {
    name: 'get_health_summary',
    description: "The patient's latest AI health summary across all their records (conditions, medicines, results over time, consultations), with when it was made. Use for questions about their overall health history or 'summarise my records'. If none exists, tell them they can create one in Health Insights.",
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'get_lab_trends',
    description: "How the patient's lab results have changed across their analysed reports: each test with dates, values, reference range and whether the latest change is towards or away from the range. Optionally filter by test names, e.g. ['HbA1c','LDL'].",
    input_schema: { type: 'object', properties: { tests: { type: 'array', items: { type: 'string' } } } },
  },
  {
    name: 'get_report_analysis',
    description: "The structured reading of one analysed report (values, flags, ranges, previous value of each test, escalation level). Prefer this over read_report when the report has been analysed; use list_my_reports for record_id.",
    input_schema: { type: 'object', properties: { record_id: { type: 'string' } }, required: ['record_id'] },
  },
];

export const HEALTH_STEP_LABEL: Record<string, string> = {
  get_health_summary: 'Opened your health summary',
  get_lab_trends: 'Compared your lab results over time',
  get_report_analysis: 'Opened the analysis of your report',
  list_my_reports: 'Looked through your reports',
  read_report: 'Read your report',
  get_my_prescriptions: 'Opened your prescriptions',
  get_my_medicines: "Checked today's medicines",
  get_my_care_plans: 'Checked your care plans',
  get_my_vitals: 'Checked your readings',
  propose_consultation_summary: 'Prepared a summary for your doctor',
};

const isUuid = (s: any) => typeof s === 'string' && /^[0-9a-f-]{36}$/i.test(s);
/** A date/timestamp as YYYY-MM-DD in India time (DATE columns arrive as timestamps shifted by the server's zone). */
export const day = (d: any): string | null => {
  if (!d) return null;
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  const t = new Date(d).getTime();
  return Number.isNaN(t) ? null : new Date(t + 330 * 60000).toISOString().slice(0, 10);
};
const parse = (v: any) => { try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return v; } };

type Ctx = { patientId: string | null; userId: string; actorId: string };
type Out = { result: any; sources?: Source[]; attachments?: Attachment[]; card?: any };

export async function runHealthTool(name: string, input: any, ctx: Ctx, saveProposal: (id: string, data: object) => Promise<void>): Promise<Out> {
  const pid = ctx.patientId;
  if (!pid) return { result: { error: 'No patient profile.' } };

  switch (name) {
    case 'list_my_reports': {
      const s = String(input.search || '').trim().slice(0, 60);
      const rows = await query<any>(
        `SELECT id, test_name, category, report_date, file_name, created_at, EXISTS (SELECT 1 FROM report_analyses a WHERE a.record_id=patient_records.id) AS analysed FROM patient_records
         WHERE patient_id=$1 ${s ? 'AND (test_name ILIKE $2 OR category ILIKE $2 OR file_name ILIKE $2)' : ''}
         ORDER BY COALESCE(report_date, created_at::date) DESC LIMIT 25`, s ? [pid, `%${s}%`] : [pid]);
      await logAccess(ctx.userId, ctx.actorId, 'list_reports', 'report', null);
      return { result: rows.length ? rows.map(r => ({ record_id: r.id, name: r.test_name, category: r.category, date: day(r.report_date || r.created_at), file: r.file_name, analysed: !!r.analysed }))
        : { message: 'No reports uploaded. The patient can upload them under My Records.' } };
    }

    case 'read_report': {
      if (!isUuid(input.record_id)) return { result: { error: 'Use a record_id from list_my_reports.' } };
      const r = await queryOne<any>('SELECT * FROM patient_records WHERE id=$1 AND patient_id=$2', [input.record_id, pid]);
      if (!r) return { result: { error: 'Report not found for this patient.' } };
      const title = `${r.test_name}${r.report_date ? `, ${day(r.report_date)}` : ''}`;
      const source: Source = { kind: 'report', id: r.id, title: r.test_name, date: day(r.report_date || r.created_at) };
      await logAccess(ctx.userId, ctx.actorId, 'read_report', 'report', [r.id]);
      if (!r.file_key) return { result: { name: r.test_name, note: 'This record has no file attached — only its name and date.', notes: r.notes }, sources: [source] };
      const name = String(r.file_name || r.file_key).toLowerCase();
      const media = name.endsWith('.pdf') ? 'application/pdf' : name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : /\.(jpe?g)$/.test(name) ? 'image/jpeg' : null;
      if (!media) return { result: { name: r.test_name, error: 'This file type cannot be read. Ask the patient to upload a PDF or photo.' }, sources: [source] };
      try {
        const obj = await r2.getObject({ Bucket: BUCKET, Key: r.file_key }).promise();
        const buf = obj.Body as Buffer;
        if (!buf?.length) throw new Error('empty');
        if (buf.length > (media === 'application/pdf' ? PDF_MAX : IMG_MAX)) {
          return { result: { name: r.test_name, error: 'The file is too large to read here. Suggest the patient ask the doctor, or upload a smaller photo of the relevant page.' }, sources: [source] };
        }
        return {
          result: { name: r.test_name, category: r.category, date: day(r.report_date), patient_notes: r.notes || undefined, note: 'The report file is attached right after these results. Read it carefully; quote values exactly.' },
          sources: [source],
          attachments: [{ type: media === 'application/pdf' ? 'document' : 'image', media_type: media, data: buf.toString('base64'), title }],
        };
      } catch (e: any) {
        logger.error('Veda could not read report', { record: r.id, error: e?.message });
        return { result: { name: r.test_name, error: 'The file could not be opened right now.' }, sources: [source] };
      }
    }

    case 'get_my_prescriptions': {
      const limit = Math.min(5, Math.max(1, Number(input.limit) || 3));
      const rows = await query<any>(
        `SELECT p.id, p.medical_system, p.issued_at, u.full_name AS doctor_name,
                JSON_AGG(pi ORDER BY pi.id) FILTER (WHERE pi.id IS NOT NULL) AS items
         FROM prescriptions p JOIN doctors d ON d.id = p.doctor_id JOIN users u ON u.id = d.user_id
         LEFT JOIN prescription_items pi ON pi.prescription_id = p.id
         WHERE p.patient_id=$1 GROUP BY p.id, u.full_name ORDER BY p.issued_at DESC LIMIT ${limit}`, [pid]);
      await logAccess(ctx.userId, ctx.actorId, 'read_prescriptions', 'prescription', rows.map(r => String(r.id)));
      if (!rows.length) return { result: { message: 'No prescriptions from Deemona doctors yet.' } };
      return {
        result: rows.map(r => ({
          doctor: r.doctor_name, system: r.medical_system, date: day(r.issued_at),
          medicines: (r.items || []).map((i: any) => ({ name: i.medicine_name || i.name, dosage: i.dosage, frequency: i.frequency, duration_days: i.duration_days ?? i.duration, instructions: i.instructions })),
        })),
        sources: rows.map(r => ({ kind: 'prescription' as const, id: String(r.id), title: `Prescription · ${r.doctor_name}`, date: day(r.issued_at) })),
      };
    }

    case 'get_my_medicines': {
      const scheds = await query<any>(
        `SELECT id, medicine_name, dosage, instructions, times, start_date, end_date, source FROM medication_schedules
         WHERE patient_id=$1 AND active AND (end_date IS NULL OR end_date >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date) ORDER BY medicine_name`, [pid]).catch(() => []);
      const adh = await queryOne<any>(
        `SELECT COUNT(*) FILTER (WHERE md.status='taken')::int AS taken, COUNT(*)::int AS total
         FROM medication_doses md JOIN medication_schedules ms ON ms.id = md.schedule_id
         WHERE ms.patient_id=$1 AND md.due_at > NOW() - INTERVAL '7 days' AND md.due_at <= NOW()`, [pid]).catch(() => null);
      await logAccess(ctx.userId, ctx.actorId, 'read_medicines', 'medicines', null);
      return {
        result: { medicines: scheds.map(s => ({ name: s.medicine_name, dosage: s.dosage, times: s.times, until: day(s.end_date), from: s.source === 'prescription' ? 'doctor prescription' : 'added by patient', instructions: s.instructions })),
          adherence_7_days: adh?.total ? `${adh.taken} of ${adh.total} doses marked taken` : 'no doses tracked yet',
          note: 'Reminders are managed on the Medicines page. Do not tell the patient to start, stop or change any medicine.' },
        sources: scheds.length ? [{ kind: 'medicines', title: 'Medicine reminders', date: null }] : [],
      };
    }

    case 'get_my_care_plans': {
      const rows = await query<any>(
        `SELECT cp.id, cp.diagnosis, cp.summary, cp.advice, cp.diet, cp.lifestyle, cp.warning_signs, cp.tests, cp.follow_up_date, cp.created_at, u.full_name AS doctor_name
         FROM care_plans cp JOIN doctors d ON d.id = cp.doctor_id JOIN users u ON u.id = d.user_id
         WHERE cp.patient_id=$1 ORDER BY cp.created_at DESC LIMIT 3`, [pid]).catch(() => []);
      await logAccess(ctx.userId, ctx.actorId, 'read_care_plans', 'care_plan', rows.map(r => String(r.id)));
      if (!rows.length) return { result: { message: 'No care plans yet.' } };
      return {
        result: rows.map(r => ({ doctor: r.doctor_name, date: day(r.created_at), doctor_wrote_diagnosis: r.diagnosis, summary: r.summary, advice: r.advice, diet: r.diet, lifestyle: r.lifestyle, warning_signs: r.warning_signs, tests: parse(r.tests), follow_up_date: day(r.follow_up_date) })),
        sources: rows.map(r => ({ kind: 'care_plan' as const, id: String(r.id), title: `Care plan · ${r.doctor_name}`, date: day(r.created_at) })),
      };
    }

    case 'get_my_vitals': {
      const rows = await query<any>(
        `SELECT DISTINCT ON (kind) kind, value, value2, context, taken_at FROM health_readings
         WHERE patient_id=$1 ORDER BY kind, taken_at DESC`, [pid]).catch(() => []);
      await logAccess(ctx.userId, ctx.actorId, 'read_vitals', 'vitals', null);
      if (!rows.length) return { result: { message: 'No readings recorded. The patient can add them in Health Tracker.' } };
      let classify: any = null;
      try { classify = (await import('../clinical/readings.routes')).classify; } catch { /* optional */ }
      return {
        result: rows.map(r => ({ kind: r.kind, value: Number(r.value), value2: r.value2 == null ? null : Number(r.value2), context: r.context, when: day(r.taken_at),
          status: classify ? classify(r.kind, Number(r.value), r.value2 == null ? null : Number(r.value2), r.context) : undefined })),
        sources: [{ kind: 'vitals', title: 'Health Tracker readings', date: day(rows.map(r => r.taken_at).sort().pop()) }],
      };
    }

    case 'get_health_summary': {
      const r = await queryOne<any>(`SELECT * FROM health_summaries WHERE patient_id=$1 AND kind='patient' ORDER BY created_at DESC LIMIT 1`, [pid]);
      await logAccess(ctx.userId, ctx.actorId, 'read_health_summary', 'summary', r ? [String(r.id)] : null);
      if (!r) return { result: { message: 'No health summary yet. The patient can create one in Health Insights → Summary.' } };
      return { result: { created: day(r.created_at), headline: r.content?.headline, sections: (r.content?.sections || []).map((x: any) => ({ title: x.title, points: x.points.map((p: any) => p.text) })), note: 'AI-generated from their records; may be out of date if new records were added since.' },
        sources: [{ kind: 'summary', id: String(r.id), title: 'Health summary', date: day(r.created_at) } as any] };
    }

    case 'get_lab_trends': {
      const { biomarkerSeries } = await import('../intelligence/insights.service');
      const { matchBiomarker } = await import('../intelligence/biomarkers');
      const keys = (Array.isArray(input.tests) ? input.tests : []).map((t: any) => matchBiomarker(String(t))?.key).filter(Boolean) as string[];
      const series = await biomarkerSeries(pid, keys.length ? keys : undefined);
      await logAccess(ctx.userId, ctx.actorId, 'read_lab_trends', 'biomarkers', keys.length ? keys : null);
      if (!series.length) return { result: { message: 'No analysed lab values yet. The patient can analyse uploaded reports in Health Insights → Reports.' } };
      return { result: series.slice(0, 25).map(x => ({ test: x.name, unit: x.unit, range: [x.ref_low, x.ref_high], values: x.points.map((p: any) => ({ date: p.date, value: p.value, flag: p.flag })), latest_change: x.change, change_pct: x.change_pct, direction: x.direction })),
        sources: [{ kind: 'trends', title: 'Lab results over time', date: series.map(x => x.latest?.date).filter(Boolean).sort().pop() } as any] };
    }

    case 'get_report_analysis': {
      if (!isUuid(input.record_id)) return { result: { error: 'Use a record_id from list_my_reports.' } };
      const { getAnalysis } = await import('../intelligence/insights.service');
      const a = await getAnalysis(pid, input.record_id);
      await logAccess(ctx.userId, ctx.actorId, 'read_report_analysis', 'report', [input.record_id]);
      if (!a) return { result: { message: 'This report has not been analysed yet. Use read_report to read it directly, or the patient can tap Analyse in Health Insights.' } };
      return { result: { report: a.record?.test_name, date: a.report_date, escalation: a.escalation, escalation_text: a.escalation_text, summary: a.summary,
          values: a.values.map((v: any) => ({ test: v.name, value: v.value_text, unit: v.unit, range: v.ref_text || [v.ref_low, v.ref_high], flag: v.flag, previous: v.previous })) },
        sources: [{ kind: 'report', id: input.record_id, title: a.record?.test_name || 'Report', date: a.report_date || undefined } as any] };
    }

    case 'propose_consultation_summary': {
      if (!isUuid(input.appointment_id)) return { result: { error: 'Use an appointment_id from get_my_appointments.' } };
      const a = await queryOne<any>(
        `SELECT a.id, a.appt_date, a.appt_time, a.status, u.full_name AS doctor_name FROM appointments a
         JOIN doctors d ON d.id = a.doctor_id JOIN users u ON u.id = d.user_id
         WHERE a.id=$1 AND a.patient_id=$2`, [input.appointment_id, pid]);
      if (!a) return { result: { error: 'Appointment not found for this patient.' } };
      if (!['pending_payment', 'booked', 'confirmed'].includes(a.status)) return { result: { error: `This appointment is ${a.status}; a summary can only be sent before the consultation.` } };
      const complaint = String(input.chief_complaint || '').trim().slice(0, 300);
      if (complaint.length < 3) return { result: { error: 'chief_complaint is required.' } };
      const id = crypto.randomBytes(12).toString('hex');
      const summary = {
        chief_complaint: complaint,
        duration: input.duration ? String(input.duration).slice(0, 60) : null,
        symptoms: Array.isArray(input.symptoms) ? input.symptoms.map((s: any) => String(s).slice(0, 60)).slice(0, 12) : [],
        severity: Number.isFinite(Number(input.severity)) ? Math.min(10, Math.max(1, Math.round(Number(input.severity)))) : null,
        notes: input.notes ? String(input.notes).slice(0, 800) : null,
      };
      await saveProposal(id, { kind: 'summary', userId: ctx.userId, appointmentId: a.id, summary });
      return {
        result: { prepared: true, note: 'A summary card is shown. Tell the patient to check it and tap "Send to doctor". It is not sent yet.' },
        card: { type: 'summary_proposal', proposal_id: id, appointment_id: a.id, doctor_name: a.doctor_name, date: day(a.appt_date), time: String(a.appt_time).slice(0, 5), ...summary },
      };
    }
  }
  return { result: { error: `Unknown tool ${name}` } };
}

/** Saves a confirmed summary as the appointment's pre-consultation form (patient tapped "Send to doctor"). */
export async function sendSummary(prop: any, patientId: string) {
  const s = prop.summary;
  const exists = await queryOne<any>('SELECT id, chief_complaint, notes FROM pre_assessments WHERE appointment_id=$1', [prop.appointmentId]).catch(() => null);
  const notes = [s.notes, 'Prepared with Veda and confirmed by the patient.'].filter(Boolean).join('\n');
  if (exists) {
    await query(`UPDATE pre_assessments SET chief_complaint=$2, duration=COALESCE($3, duration), symptoms=$4, severity=COALESCE($5, severity),
                 notes=$6, updated_at=NOW() WHERE appointment_id=$1`,
      [prop.appointmentId, s.chief_complaint, s.duration, JSON.stringify(s.symptoms || []), s.severity, notes]);
  } else {
    await query(`INSERT INTO pre_assessments (appointment_id, patient_id, chief_complaint, duration, symptoms, severity, notes)
                 VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [prop.appointmentId, patientId, s.chief_complaint, s.duration, JSON.stringify(s.symptoms || []), s.severity, notes]);
  }
}
