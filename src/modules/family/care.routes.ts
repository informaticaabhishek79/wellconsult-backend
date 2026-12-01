import { Router } from 'express';
import crypto from 'crypto';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { query, queryOne } from '../../config/database';
import { sendSuccess, sendCreated } from '../../utils/apiResponse';
import { AppError } from '../../middleware/errorHandler';
import { patientAllergies } from '../clinical/clinical.routes';
import { ageOn } from './family.service';

/* Vaccinations and emergency information for the patient being acted for
   (the account holder, or a family member who has shared their records). */

const IST = 330 * 60000;
const ymd = (v: any): string | null => { if (!v) return null; if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v; const t = new Date(v).getTime(); return Number.isNaN(t) ? null : new Date(t + IST).toISOString().slice(0, 10); };
const today = () => new Date(Date.now() + IST).toISOString().slice(0, 10);
const addTo = (dob: string, days = 0, months = 0, years = 0) => { const d = new Date(`${dob}T00:00:00Z`); d.setUTCFullYear(d.getUTCFullYear() + years); d.setUTCMonth(d.getUTCMonth() + months); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };

/* India's Universal Immunisation Programme schedule (with HPV for girls), and adult reminders.
   A guide only: the doctor or vaccination centre decides what's right for each person. */
type Item = { key: string; name: string; dose: string; at: (dob: string) => string; for?: 'female' };
const CHILD: Item[] = [
  { key: 'bcg', name: 'BCG', dose: 'At birth', at: d => d },
  { key: 'opv0', name: 'Oral polio (OPV)', dose: 'Birth dose', at: d => d },
  { key: 'hepb0', name: 'Hepatitis B', dose: 'Birth dose', at: d => d },
  { key: 'penta1', name: 'Pentavalent (DPT-HepB-Hib)', dose: 'Dose 1 · 6 weeks', at: d => addTo(d, 42) },
  { key: 'opv1', name: 'Oral polio (OPV)', dose: 'Dose 1 · 6 weeks', at: d => addTo(d, 42) },
  { key: 'rota1', name: 'Rotavirus', dose: 'Dose 1 · 6 weeks', at: d => addTo(d, 42) },
  { key: 'pcv1', name: 'Pneumococcal (PCV)', dose: 'Dose 1 · 6 weeks', at: d => addTo(d, 42) },
  { key: 'fipv1', name: 'Injectable polio (fIPV)', dose: 'Dose 1 · 6 weeks', at: d => addTo(d, 42) },
  { key: 'penta2', name: 'Pentavalent (DPT-HepB-Hib)', dose: 'Dose 2 · 10 weeks', at: d => addTo(d, 70) },
  { key: 'opv2', name: 'Oral polio (OPV)', dose: 'Dose 2 · 10 weeks', at: d => addTo(d, 70) },
  { key: 'rota2', name: 'Rotavirus', dose: 'Dose 2 · 10 weeks', at: d => addTo(d, 70) },
  { key: 'penta3', name: 'Pentavalent (DPT-HepB-Hib)', dose: 'Dose 3 · 14 weeks', at: d => addTo(d, 98) },
  { key: 'opv3', name: 'Oral polio (OPV)', dose: 'Dose 3 · 14 weeks', at: d => addTo(d, 98) },
  { key: 'rota3', name: 'Rotavirus', dose: 'Dose 3 · 14 weeks', at: d => addTo(d, 98) },
  { key: 'pcv2', name: 'Pneumococcal (PCV)', dose: 'Dose 2 · 14 weeks', at: d => addTo(d, 98) },
  { key: 'fipv2', name: 'Injectable polio (fIPV)', dose: 'Dose 2 · 14 weeks', at: d => addTo(d, 98) },
  { key: 'mr1', name: 'Measles-Rubella (MR)', dose: 'Dose 1 · 9 months', at: d => addTo(d, 0, 9) },
  { key: 'pcvb', name: 'Pneumococcal (PCV)', dose: 'Booster · 9 months', at: d => addTo(d, 0, 9) },
  { key: 'fipv3', name: 'Injectable polio (fIPV)', dose: 'Dose 3 · 9 months', at: d => addTo(d, 0, 9) },
  { key: 'mr2', name: 'Measles-Rubella (MR)', dose: 'Dose 2 · 16–24 months', at: d => addTo(d, 0, 16) },
  { key: 'dptb1', name: 'DPT', dose: 'Booster 1 · 16–24 months', at: d => addTo(d, 0, 16) },
  { key: 'opvb', name: 'Oral polio (OPV)', dose: 'Booster · 16–24 months', at: d => addTo(d, 0, 16) },
  { key: 'dptb2', name: 'DPT', dose: 'Booster 2 · 5–6 years', at: d => addTo(d, 0, 0, 5) },
  { key: 'td10', name: 'Tetanus-diphtheria (Td)', dose: '10 years', at: d => addTo(d, 0, 0, 10) },
  { key: 'hpv1', name: 'HPV (cervical cancer)', dose: 'Dose 1 · 9–14 years', at: d => addTo(d, 0, 0, 9), for: 'female' },
  { key: 'hpv2', name: 'HPV (cervical cancer)', dose: 'Dose 2 · 6 months after dose 1', at: d => addTo(d, 0, 6, 9), for: 'female' },
  { key: 'td16', name: 'Tetanus-diphtheria (Td)', dose: '16 years', at: d => addTo(d, 0, 0, 16) },
];

async function patientOf(req: any) {
  const p = await queryOne<any>('SELECT id, date_of_birth, gender FROM patients WHERE user_id=$1', [req.user.sub]);
  if (!p) throw new AppError(404, 'NOT_FOUND', 'Patient profile not found.');
  return p;
}

/** Adds any schedule items that apply to this person and aren't listed yet. */
async function ensureSchedule(p: any) {
  const dob = ymd(p.date_of_birth);
  if (!dob) return;
  const age = ageOn(dob) ?? 0;
  const female = /^f/i.test(String(p.gender || ''));
  const items: { key: string; name: string; dose: string; due: string | null }[] = [];
  if (age < 18) for (const i of CHILD) if (!i.for || female) items.push({ key: i.key, name: i.name, dose: i.dose, due: i.at(dob) });
  if (age >= 18) items.push({ key: 'td_adult', name: 'Tetanus-diphtheria (Td)', dose: 'Booster every 10 years, and after a deep wound', due: null });
  if (age >= 50) { const y = new Date().getFullYear(); const due = `${today() > `${y}-10-31` ? y + 1 : y}-10-01`; items.push({ key: `flu_${due.slice(0, 4)}`, name: 'Influenza (flu)', dose: `Yearly · ${due.slice(0, 4)} season`, due }); }
  if (age >= 65) items.push({ key: 'pcv_adult', name: 'Pneumococcal', dose: 'Once, at 65 or older', due: null });
  for (const i of items)
    await query(`INSERT INTO vaccinations (patient_id, vaccine_key, name, dose, due_date, status, source) VALUES ($1,$2,$3,$4,$5,$6,'schedule') ON CONFLICT DO NOTHING`,
      [p.id, i.key, i.name, i.dose, i.due, i.due ? 'due' : 'recommended']).catch(() => {});
}

const shapeVac = (v: any) => {
  const due = ymd(v.due_date), given = ymd(v.given_date);
  const state = given || v.status === 'given' ? 'given' : v.status === 'skipped' ? 'skipped' : !due ? 'recommended' : due < today() ? 'overdue' : due <= new Date(Date.now() + IST + 30 * 86400000).toISOString().slice(0, 10) ? 'due_soon' : 'upcoming';
  return { id: Number(v.id), key: v.vaccine_key, name: v.name, dose: v.dose, due_date: due, given_date: given, state, provider: v.provider, batch: v.batch, notes: v.notes, source: v.source };
};

export const vaccinationsRouter = Router();
vaccinationsRouter.use(authenticate, authorize('patient'));

vaccinationsRouter.get('/', async (req, res, next) => {
  try {
    const p = await patientOf(req);
    await ensureSchedule(p);
    const rows = await query<any>(`SELECT * FROM vaccinations WHERE patient_id=$1 ORDER BY given_date IS NOT NULL, COALESCE(due_date, '2999-01-01'), id`, [p.id]);
    const list = rows.map(shapeVac);
    sendSuccess(res, {
      age: ageOn(p.date_of_birth), has_dob: !!p.date_of_birth, items: list,
      counts: { overdue: list.filter(x => x.state === 'overdue').length, due_soon: list.filter(x => x.state === 'due_soon').length, given: list.filter(x => x.state === 'given').length },
      source_note: "Schedule based on India's Universal Immunisation Programme, with HPV for girls and common adult reminders. Your doctor or vaccination centre may advise differently.",
    });
  } catch (e) { next(e); }
});
vaccinationsRouter.post('/', async (req, res, next) => {
  try {
    const p = await patientOf(req);
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 120);
    if (!name) throw new AppError(400, 'MISSING_FIELDS', 'Name the vaccine.');
    const given = /^\d{4}-\d{2}-\d{2}$/.test(b.given_date || '') ? b.given_date : null;
    const due = /^\d{4}-\d{2}-\d{2}$/.test(b.due_date || '') ? b.due_date : null;
    const [row] = await query<any>(`INSERT INTO vaccinations (patient_id, name, dose, due_date, given_date, status, provider, batch, notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [p.id, name, b.dose ? String(b.dose).slice(0, 80) : null, due, given, given ? 'given' : 'due', b.provider ? String(b.provider).slice(0, 120) : null, b.batch ? String(b.batch).slice(0, 60) : null, b.notes ? String(b.notes).slice(0, 300) : null]);
    sendCreated(res, shapeVac(row));
  } catch (e) { next(e); }
});
vaccinationsRouter.patch('/:id', async (req, res, next) => {
  try {
    const p = await patientOf(req);
    const v = await queryOne<any>('SELECT * FROM vaccinations WHERE id=$1 AND patient_id=$2', [req.params.id, p.id]);
    if (!v) throw new AppError(404, 'NOT_FOUND', 'Vaccination not found.');
    const b = req.body || {};
    const status = ['given', 'skipped', 'due', 'recommended'].includes(b.status) ? b.status : v.status;
    const given = status === 'given' ? (/^\d{4}-\d{2}-\d{2}$/.test(b.given_date || '') ? b.given_date : b.given_date === null ? null : ymd(v.given_date)) : null;
    await query(`UPDATE vaccinations SET status=$3, given_date=$4, due_date=COALESCE($5, due_date), provider=COALESCE($6, provider), batch=COALESCE($7, batch), notes=COALESCE($8, notes), updated_at=NOW() WHERE id=$1 AND patient_id=$2`,
      [v.id, p.id, status, given, /^\d{4}-\d{2}-\d{2}$/.test(b.due_date || '') ? b.due_date : null, b.provider ? String(b.provider).slice(0, 120) : null, b.batch ? String(b.batch).slice(0, 60) : null, b.notes ? String(b.notes).slice(0, 300) : null]);
    sendSuccess(res, { updated: true });
  } catch (e) { next(e); }
});
/** "Already had everything before today" for a child joining with a vaccination card. */
vaccinationsRouter.post('/mark-past-given', async (req, res, next) => {
  try {
    const p = await patientOf(req);
    const r = await query(`UPDATE vaccinations SET status='given', notes=COALESCE(notes, 'Marked as given (date not recorded)'), updated_at=NOW() WHERE patient_id=$1 AND source='schedule' AND given_date IS NULL AND status='due' AND due_date < $2::date RETURNING id`, [p.id, today()]);
    sendSuccess(res, { updated: r.length });
  } catch (e) { next(e); }
});
vaccinationsRouter.delete('/:id', async (req, res, next) => {
  try { const p = await patientOf(req); await query(`DELETE FROM vaccinations WHERE id=$1 AND patient_id=$2 AND source='manual'`, [req.params.id, p.id]); sendSuccess(res, { deleted: true }); } catch (e) { next(e); }
});

/* ── Emergency information ─────────────────────────────────────────────── */
async function medicalSnapshot(patientId: string) {
  const h = await queryOne<any>('SELECT blood_group, chronic_conditions, current_medications FROM patient_medical_history WHERE patient_id=$1', [patientId]).catch(() => null);
  const list = (v: any) => (Array.isArray(v) ? v : String(v || '').split(/[,;\n]/)).map((x: any) => String(typeof x === 'object' ? x?.name || '' : x).trim()).filter(Boolean);
  const conditions = await query<any>(`SELECT name FROM patient_conditions WHERE patient_id=$1 AND status<>'resolved'`, [patientId]).catch(() => []);
  const meds = await query<any>(`SELECT medicine_name, dosage FROM medication_schedules WHERE patient_id=$1 AND active AND (end_date IS NULL OR end_date >= $2::date)`, [patientId, today()]).catch(() => []);
  const p = await queryOne<any>('SELECT pt.date_of_birth, pt.gender, u.full_name FROM patients pt JOIN users u ON u.id=pt.user_id WHERE pt.id=$1', [patientId]);
  return {
    name: p?.full_name, age: ageOn(p?.date_of_birth), gender: p?.gender || null, blood_group: h?.blood_group || null,
    allergies: await patientAllergies(patientId).catch(() => []),
    conditions: Array.from(new Set([...list(h?.chronic_conditions), ...conditions.map(c => c.name)])),
    medicines: Array.from(new Set(meds.length ? meds.map(m => [m.medicine_name, m.dosage].filter(Boolean).join(' ')) : list(h?.current_medications))),
  };
}

export const emergencyRouter = Router();
emergencyRouter.use(authenticate, authorize('patient'));

emergencyRouter.get('/', async (req, res, next) => {
  try {
    const p = await patientOf(req);
    const e = await queryOne<any>('SELECT * FROM emergency_profiles WHERE patient_id=$1', [p.id]);
    sendSuccess(res, {
      contacts: e?.contacts || [], notes: e?.notes || '', organ_donor: e?.organ_donor ?? null,
      card_enabled: !!e?.card_enabled, card_url: e?.card_enabled && e?.card_token ? `${process.env.APP_URL || 'https://doctors.deemona.com'}/?emergency=${e.card_token}` : null,
      medical: await medicalSnapshot(p.id), updated_at: e?.updated_at || null,
    });
  } catch (e) { next(e); }
});
emergencyRouter.put('/', async (req, res, next) => {
  try {
    const p = await patientOf(req);
    const b = req.body || {};
    const contacts = (Array.isArray(b.contacts) ? b.contacts : []).slice(0, 5).map((c: any) => ({
      name: String(c?.name || '').trim().slice(0, 80), relation: String(c?.relation || '').trim().slice(0, 40), phone: String(c?.phone || '').replace(/[^\d+ ]/g, '').slice(0, 20),
    })).filter((c: any) => c.name && c.phone.replace(/\D/g, '').length >= 10);
    await query(`INSERT INTO emergency_profiles (patient_id, contacts, notes, organ_donor, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,NOW())
      ON CONFLICT (patient_id) DO UPDATE SET contacts=$2, notes=$3, organ_donor=$4, updated_by=$5, updated_at=NOW()`,
      [p.id, JSON.stringify(contacts), b.notes ? String(b.notes).slice(0, 600) : null, typeof b.organ_donor === 'boolean' ? b.organ_donor : null, req.user!.actingOwner || req.user!.sub]);
    sendSuccess(res, { saved: true, contacts: contacts.length });
  } catch (e) { next(e); }
});
/** The emergency card: a link (for a phone lock screen or wallet card) anyone can open in an emergency. */
emergencyRouter.post('/card', async (req, res, next) => {
  try {
    const p = await patientOf(req);
    const enable = req.body?.enabled === true;
    const token = crypto.randomBytes(18).toString('base64url');
    await query(`INSERT INTO emergency_profiles (patient_id, card_enabled, card_token, updated_by) VALUES ($1,$2,$3,$4)
      ON CONFLICT (patient_id) DO UPDATE SET card_enabled=$2, card_token=CASE WHEN $2 THEN $3 ELSE NULL END, updated_by=$4, updated_at=NOW()`,
      [p.id, enable, enable ? token : null, req.user!.actingOwner || req.user!.sub]);
    sendSuccess(res, { card_enabled: enable, card_url: enable ? `${process.env.APP_URL || 'https://doctors.deemona.com'}/?emergency=${token}` : null });
  } catch (e) { next(e); }
});

/** Public, read-only: what a first responder needs, nothing more. */
export const emergencyCardRouter = Router();
emergencyCardRouter.get('/:token', async (req, res, next) => {
  try {
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(req.params.token)) throw new AppError(404, 'NOT_FOUND', 'This emergency card is not active.');
    const e = await queryOne<any>('SELECT * FROM emergency_profiles WHERE card_token=$1 AND card_enabled', [req.params.token]);
    if (!e) throw new AppError(404, 'NOT_FOUND', 'This emergency card is not active.');
    const m = await medicalSnapshot(e.patient_id);
    await query(`INSERT INTO record_access_log (patient_id, action) VALUES ($1,'emergency_card_opened')`, [e.patient_id]).catch(() => {});
    sendSuccess(res, { ...m, contacts: e.contacts || [], notes: e.notes, organ_donor: e.organ_donor, updated_at: e.updated_at });
  } catch (err) { next(err); }
});

/** Daily: remind account holders of vaccinations due in the next 7 days (once per dose). */
export async function runVaccinationReminders() {
  const rows = await query<any>(
    `UPDATE vaccinations v SET reminded_at=NOW() FROM patients p
     WHERE p.id=v.patient_id AND v.given_date IS NULL AND v.status='due' AND v.reminded_at IS NULL AND v.due_date BETWEEN $1::date AND $1::date + 7
     RETURNING v.name, v.dose, v.due_date, p.user_id`, [today()]);
  if (!rows.length) return;
  const { NotificationService } = await import('../notifications/notifications.service');
  for (const r of rows) {
    const who = await queryOne<any>('SELECT fm.owner_user_id, u.full_name FROM family_members fm JOIN users u ON u.id=fm.member_user_id WHERE fm.member_user_id=$1 AND fm.active', [r.user_id]).catch(() => null);
    await NotificationService.send({ userId: who?.owner_user_id || r.user_id, type: 'vaccination', title: `Vaccination due${who ? ` for ${String(who.full_name).split(' ')[0]}` : ''}`,
      body: `${r.name} (${r.dose}) is due on ${ymd(r.due_date)}. Book it with your doctor or vaccination centre.`, refType: 'vaccination', refId: r.user_id } as any).catch(() => {});
  }
}
