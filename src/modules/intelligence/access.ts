import { query, queryOne } from '../../config/database';

/* Who may see a patient's uploaded records and health insights.
   • The patient (and whoever acts for them) always.
   • A doctor during a consultation: from booking until CONSULT_DAYS after the consultation date,
     unless the patient has switched automatic sharing off.
   • A doctor the patient has shared with explicitly: everything, selected records, or a summary,
     until the share expires or is revoked.
   Every doctor view is written to record_access_log, which the patient can read. */

export const CONSULT_DAYS = 30;
const IST_TODAY = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

export type DoctorAccess = {
  all: boolean;                 // every record and insight
  recordIds: Set<string>;       // individually shared records
  summaryIds: Set<number>;      // shared summaries
  via: string[];                // 'consultation' | 'share'
  consultUntil: string | null;  // when consultation access ends
};

export async function doctorAccess(doctorId: string | undefined, patientId: string): Promise<DoctorAccess> {
  const out: DoctorAccess = { all: false, recordIds: new Set(), summaryIds: new Set(), via: [], consultUntil: null };
  if (!doctorId) return out;
  const p = await queryOne<any>('SELECT auto_share FROM patients WHERE id=$1', [patientId]).catch(() => null);
  if (p && p.auto_share !== false) {
    const a = await queryOne<any>(
      `SELECT MAX(appt_date) AS last FROM appointments
       WHERE doctor_id=$1 AND patient_id=$2 AND status::text NOT IN ('cancelled','expired','declined')
         AND appt_date >= ($3::date - $4::int)`, [doctorId, patientId, IST_TODAY(), CONSULT_DAYS]).catch(() => null);
    if (a?.last) {
      out.all = true; out.via.push('consultation');
      const last = new Date(new Date(a.last).getTime() + 330 * 60000);
      out.consultUntil = new Date(last.getTime() + CONSULT_DAYS * 86400000).toISOString().slice(0, 10);
    }
  }
  const shares = await query<any>(
    `SELECT scope, record_ids, summary_id FROM record_shares
     WHERE doctor_id=$1 AND patient_id=$2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())`, [doctorId, patientId]).catch(() => []);
  for (const s of shares) {
    if (!out.via.includes('share')) out.via.push('share');
    if (s.scope === 'all') out.all = true;
    for (const id of parseIds(s.record_ids)) out.recordIds.add(id);
    if (s.summary_id) out.summaryIds.add(Number(s.summary_id));
  }
  return out;
}

export const canSeeRecord = (a: DoctorAccess, recordId: string) => a.all || a.recordIds.has(recordId);

export async function logView(patientId: string, action: string, opts: { recordId?: string | null; doctorId?: string | null; userId?: string | null }) {
  // One entry per doctor, item and action every 30 minutes, so reopening a page doesn't flood the patient's log.
  await query(
    `INSERT INTO record_access_log (patient_id, record_id, doctor_id, user_id, action)
     SELECT $1,$2,$3,$4,$5 WHERE NOT EXISTS (
       SELECT 1 FROM record_access_log WHERE patient_id=$1 AND action=$5 AND doctor_id IS NOT DISTINCT FROM $3
         AND record_id IS NOT DISTINCT FROM $2 AND created_at > NOW() - INTERVAL '30 minutes')`,
    [patientId, opts.recordId || null, opts.doctorId || null, opts.userId || null, action]).catch(() => {});
}

function parseIds(v: any): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === 'string') return v.replace(/[{}"]/g, '').split(',').filter(Boolean);
  return [];
}
