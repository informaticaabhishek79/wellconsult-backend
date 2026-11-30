import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { query, queryOne, withTransaction } from '../../config/database';
import { sendSuccess, sendCreated } from '../../utils/apiResponse';
import { AppError } from '../../middleware/errorHandler';
import { checkAllergies } from '../clinical/allergy';
import { schedulesFromPrescription } from '../clinical/meds';
import { patientAllergies } from '../clinical/clinical.routes';
import { NotificationService } from '../notifications/notifications.service';
import crypto from 'crypto';
import { ruleFor, scopeProblem } from '../doctors/practice';
import { dataUrl } from '../../services/storage';

/* Prescription items differ by system; system-specific fields live in item.extra. */
const KINDS = ['medicine', 'therapy', 'diet', 'exercise', 'advice', 'test'];
const clean = (v: any, n = 300) => (v == null || v === '' ? null : String(v).slice(0, n));
const VERIFY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const verifyCode = () => Array.from(crypto.randomBytes(10)).map(b => VERIFY_ALPHABET[b % VERIFY_ALPHABET.length]).join('');

/** Hash of what the prescription says, so a printed copy can be checked for changes. */
export function rxHash(rx: { id: any; doctor_id: string; patient_id: string; issued_at: any; diagnosis?: string | null; advice?: string | null }, items: any[]) {
  const canon = JSON.stringify({
    id: String(rx.id), doctor: rx.doctor_id, patient: rx.patient_id, issued: new Date(rx.issued_at).toISOString(),
    diagnosis: rx.diagnosis || '', advice: rx.advice || '',
    items: items.map(i => [i.kind || 'medicine', i.medicine_name || '', i.dosage || '', i.frequency || '', i.duration_days ?? '', i.instructions || '']),
  });
  return crypto.createHash('sha256').update(canon).digest('hex');
}

/* Public check of a printed prescription (scanned QR). Shows only what's needed to confirm it's genuine. */
export const verifyRouter = Router();
verifyRouter.get('/rx/:code', async (req, res, next) => {
  try {
    const code = String(req.params.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
    const rx = await queryOne<any>(
      `SELECT p.id, p.doctor_id, p.patient_id, p.issued_at, p.diagnosis, p.advice, p.content_hash, p.medical_system,
              du.full_name AS doctor_name, d.reg_number, d.reg_body, d.profile_status, d.governance_status, pu.full_name AS patient_name
       FROM prescriptions p JOIN doctors d ON d.id=p.doctor_id JOIN users du ON du.id=d.user_id
       JOIN patients pt ON pt.id=p.patient_id JOIN users pu ON pu.id=pt.user_id
       WHERE p.verify_code=$1`, [code]);
    if (!rx) { sendSuccess(res, { valid: false, reason: 'No prescription has this code.' }); return; }
    const items = await query<any>('SELECT kind, medicine_name, dosage, frequency, duration_days, instructions FROM prescription_items WHERE prescription_id=$1 ORDER BY id', [rx.id]);
    const unchanged = rx.content_hash === rxHash(rx, items);
    const initials = String(rx.patient_name || '').split(' ').filter(Boolean).map((w: string) => `${w[0]}.`).join(' ');
    sendSuccess(res, {
      valid: unchanged, unchanged, code,
      issued_at: rx.issued_at, medical_system: rx.medical_system,
      doctor: { name: rx.doctor_name, registration: rx.reg_number, council: rx.reg_body, verified: rx.profile_status === 'verified', in_good_standing: rx.governance_status !== 'suspended' },
      patient_initials: initials,
      items: items.map(i => ({ kind: i.kind, name: i.medicine_name, dosage: i.dosage, frequency: i.frequency, duration_days: i.duration_days })),
      reason: unchanged ? null : 'This prescription has been changed since it was issued.',
    });
  } catch (e) { next(e); }
});

const router = Router();
router.use(authenticate);

// POST /prescriptions (doctor only)
router.post('/', authorize('doctor'), async (req, res, next) => {
  try {
    const { consultation_id, appointment_id, items, allergy_acknowledged, allergy_override_reason } = req.body;
    let c: { doctor_id: string; patient_id: string } | null = null;

    if (consultation_id) {
      c = await queryOne<{ doctor_id: string; patient_id: string }>(
        'SELECT doctor_id, patient_id FROM consultations WHERE id=$1', [consultation_id]
      );
    } else if (appointment_id) {
      // Get doctor and patient from appointment directly
      const appt = await queryOne<{ doctor_id: string; patient_id: string }>(
        'SELECT doctor_id, patient_id FROM appointments WHERE id=$1', [appointment_id]
      );
      c = appt || null;
    }
    if (!c) throw new AppError(404, 'NOT_FOUND', 'Consultation not found.');
    if (c.doctor_id !== req.user!.doctorId) throw new AppError(403, 'FORBIDDEN', 'You can only prescribe for your own patients.');
    const list = (Array.isArray(items) ? items : []).filter((i: any) => i?.medicine_name && String(i.medicine_name).trim())
      .slice(0, 40).map((i: any) => ({
        kind: KINDS.includes(i.kind) ? i.kind : 'medicine',
        medicine_name: String(i.medicine_name).trim().slice(0, 200),
        dosage: clean(i.dosage, 120), frequency: clean(i.frequency, 120),
        duration_days: Number.isFinite(Number(i.duration_days)) && Number(i.duration_days) > 0 ? Math.min(365, Math.round(Number(i.duration_days))) : null,
        instructions: clean(i.instructions, 500),
        extra: i.extra && typeof i.extra === 'object' ? Object.fromEntries(Object.entries(i.extra).slice(0, 12).map(([k, v]) => [String(k).slice(0, 40), clean(v, 200)])) : {},
      }));
    if (!list.length) throw new AppError(400, 'MISSING_FIELDS', 'Add at least one item.');

    // Who may prescribe what: the doctor's own system decides, and their standing must be good.
    const doc = await queryOne<any>('SELECT medical_system, profile_status, governance_status FROM doctors WHERE id=$1', [c.doctor_id]);
    if (doc?.profile_status !== 'verified') throw new AppError(403, 'NOT_VERIFIED', 'Your profile must be verified before you can issue prescriptions.');
    if (doc?.governance_status === 'suspended') throw new AppError(403, 'SUSPENDED', 'Prescribing is paused while your credentials are under review. Contact Deemona support.');
    const medical_system = String(doc?.medical_system || 'allopathy');
    const scope = scopeProblem(medical_system, await ruleFor(medical_system), list);
    if (scope) throw new AppError(403, 'OUT_OF_SCOPE', scope);
    const medicines = list.filter(i => i.kind === 'medicine');
    const diagnosis = clean(req.body.diagnosis, 500), advice = clean(req.body.advice, 2000);
    const followUp = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.follow_up_date || '')) ? String(req.body.follow_up_date) : null;

    // Drug-allergy safety check: the doctor must confirm before prescribing against a recorded allergy.
    const warnings = checkAllergies(await patientAllergies(c.patient_id), medicines.map((i: any) => String(i.medicine_name)));
    if (warnings.length && !allergy_acknowledged)
      throw new AppError(409, 'ALLERGY_WARNING', 'This prescription may conflict with the patient\'s recorded allergies.', { warnings });
    if (warnings.length && !String(allergy_override_reason || '').trim())
      throw new AppError(400, 'REASON_REQUIRED', 'Give a reason for prescribing despite the allergy warning.', { warnings });

    const result = await withTransaction(async (client) => {
      const [rx] = await client.query(
        `INSERT INTO prescriptions (consultation_id, doctor_id, patient_id, medical_system, appointment_id, diagnosis, advice, follow_up_date, verify_code)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, issued_at, verify_code`,
        [consultation_id || null, c!.doctor_id, c!.patient_id, medical_system, appointment_id ? String(appointment_id) : null, diagnosis, advice, followUp, verifyCode()]
      ).then(r => r.rows);

      for (const item of list) {
        await client.query(
          `INSERT INTO prescription_items (prescription_id, medicine_name, dosage, frequency, duration_days, instructions, kind, extra)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [rx.id, item.medicine_name, item.dosage, item.frequency, item.duration_days, item.instructions, item.kind, JSON.stringify(item.extra)]
        );
        // The doctor's catalogue learns what they prescribe.
        await client.query(
          `INSERT INTO doctor_medicines (doctor_id, name, kind, dosage, frequency, duration_days, instructions, extra, use_count, last_used_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,NOW())
           ON CONFLICT (doctor_id, lower(name)) DO UPDATE SET use_count=doctor_medicines.use_count+1, last_used_at=NOW(),
             kind=EXCLUDED.kind, dosage=COALESCE(EXCLUDED.dosage, doctor_medicines.dosage), frequency=COALESCE(EXCLUDED.frequency, doctor_medicines.frequency),
             duration_days=COALESCE(EXCLUDED.duration_days, doctor_medicines.duration_days), instructions=COALESCE(EXCLUDED.instructions, doctor_medicines.instructions), extra=EXCLUDED.extra`,
          [c!.doctor_id, item.medicine_name, item.kind, item.dosage, item.frequency, item.duration_days, item.instructions, JSON.stringify(item.extra)]);
      }
      await client.query('UPDATE prescriptions SET content_hash=$2 WHERE id=$1',
        [rx.id, rxHash({ id: rx.id, doctor_id: c!.doctor_id, patient_id: c!.patient_id, issued_at: rx.issued_at, diagnosis, advice }, list)]);
      if (medicines.length) await schedulesFromPrescription(client, rx.id, c!.patient_id, medicines);
      if (followUp) {
        await client.query(
          `INSERT INTO follow_ups (doctor_id, patient_id, appointment_id, due_date, reason)
           SELECT $1,$2,$3,$4,$5 WHERE NOT EXISTS (SELECT 1 FROM follow_ups WHERE appointment_id=$3 AND status IN ('planned','booked'))`,
          [c!.doctor_id, c!.patient_id, appointment_id || null, followUp, diagnosis ? `Review: ${diagnosis}`.slice(0, 200) : 'Follow-up review']);
      }
      if (warnings.length)
        await client.query(`INSERT INTO allergy_overrides (prescription_id, doctor_id, patient_id, warnings) VALUES ($1,$2,$3,$4)`,
          [String(rx.id), c!.doctor_id, c!.patient_id, JSON.stringify({ warnings, reason: String(allergy_override_reason).slice(0, 500) })]);
      return rx;
    });

    queryOne<any>(`SELECT u.id, u.fcm_token FROM patients p JOIN users u ON u.id=p.user_id WHERE p.id=$1`, [c.patient_id]).then(u => u && NotificationService.send({
      userId: u.id, type: 'prescription', title: 'New prescription', body: 'Your medicines and reminders are in Medicines.', refType: 'prescription', refId: String(result.id), fcmToken: u.fcm_token,
    })).catch(() => {});
    sendCreated(res, { ...result, allergy_warnings: warnings });
  } catch (e) { next(e); }
});

// GET /prescriptions (patient gets their prescriptions)
router.get('/', async (req, res, next) => {
  try {
    const { query } = await import('../../config/database');
    let prescriptions: any[] = [];
    if (req.user!.role === 'patient') {
      const [patient] = await query<{ id: string }>('SELECT id FROM patients WHERE user_id=$1', [req.user!.sub]);
      if (!patient) { sendSuccess(res, []); return; }
      prescriptions = await query(
        `SELECT p.id, p.medical_system, p.issued_at,
                u.full_name AS doctor_name,
                JSON_AGG(pi ORDER BY pi.id) FILTER (WHERE pi.id IS NOT NULL) AS items
         FROM prescriptions p
         JOIN doctors d ON d.id = p.doctor_id
         JOIN users u ON u.id = d.user_id
         LEFT JOIN prescription_items pi ON pi.prescription_id = p.id
         WHERE p.patient_id = $1
         GROUP BY p.id, u.full_name
         ORDER BY p.issued_at DESC`,
        [patient.id]
      );
    } else if (req.user!.role === 'doctor') {
      prescriptions = await query(
        `SELECT p.id, p.medical_system, p.issued_at,
                pu.full_name AS patient_name,
                JSON_AGG(pi ORDER BY pi.id) FILTER (WHERE pi.id IS NOT NULL) AS items
         FROM prescriptions p
         JOIN patients pat ON pat.id = p.patient_id
         JOIN users pu ON pu.id = pat.user_id
         LEFT JOIN prescription_items pi ON pi.prescription_id = p.id
         WHERE p.doctor_id = $1
         GROUP BY p.id, pu.full_name
         ORDER BY p.issued_at DESC`,
        [req.user!.doctorId]
      );
    } else { prescriptions = []; }
    sendSuccess(res, prescriptions);
  } catch (e) { next(e); }
});

// GET /prescriptions/:id
router.get('/:id', async (req, res, next) => {
  try {
    const rx = await queryOne<any>(
      `SELECT p.*, u.full_name AS doctor_name, d.user_id AS doctor_user_id, d.reg_number, d.reg_body, d.degree, d.specialization,
              d.city AS doctor_city, d.clinic_address, d.signature_key, d.medical_system AS doctor_system,
              pu.full_name AS patient_name, pu.id AS patient_user_id, pt.gender AS patient_gender, pt.date_of_birth AS patient_dob,
              JSON_AGG(pi ORDER BY pi.id) FILTER (WHERE pi.id IS NOT NULL) AS items
       FROM prescriptions p
       JOIN doctors d ON d.id = p.doctor_id JOIN users u ON u.id = d.user_id
       JOIN patients pt ON pt.id = p.patient_id JOIN users pu ON pu.id = pt.user_id
       LEFT JOIN prescription_items pi ON pi.prescription_id = p.id
       WHERE p.id=$1 GROUP BY p.id, u.full_name, d.user_id, d.reg_number, d.reg_body, d.degree, d.specialization, d.city, d.clinic_address, d.signature_key, d.medical_system,
                pu.full_name, pu.id, pt.gender, pt.date_of_birth`,
      [req.params.id]
    );
    // Only the patient (or the family member acting for them), the prescribing doctor, or staff.
    const u = req.user!;
    if (!rx || !(u.role === 'admin' || u.sub === rx.doctor_user_id || u.sub === rx.patient_user_id)) throw new AppError(404, 'NOT_FOUND', 'Prescription not found.');
    const { signature_key, doctor_user_id, patient_user_id, ...out } = rx;
    if (req.query.render === '1' && signature_key) (out as any).signature_data_url = await dataUrl(signature_key);
    sendSuccess(res, out);
  } catch (e) { next(e); }
});

export default router;
