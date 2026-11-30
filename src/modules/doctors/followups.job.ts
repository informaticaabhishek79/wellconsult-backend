import { query } from '../../config/database';
import { logger } from '../../utils/logger';

/** Reminds patients of follow-ups their doctor planned: 2 days before, once. */
export async function runDoctorFollowUpReminders() {
  const due = new Date(Date.now() + 330 * 60000 + 2 * 86400000).toISOString().slice(0, 10);
  const rows = await query<any>(
    `UPDATE follow_ups f SET reminded=TRUE, updated_at=NOW()
     FROM patients pt, doctors d, users du
     WHERE f.status='planned' AND NOT f.reminded AND f.due_date <= $1::date AND f.due_date >= ($1::date - 9)
       AND pt.id=f.patient_id AND d.id=f.doctor_id AND du.id=d.user_id
     RETURNING f.id, pt.user_id, du.full_name AS doctor_name, f.due_date, f.reason, f.doctor_id`, [due]);
  if (!rows.length) return;
  const { NotificationService } = await import('../notifications/notifications.service');
  for (const r of rows) {
    const day = new Date(new Date(r.due_date).getTime() + 330 * 60000).toISOString().slice(0, 10);
    await NotificationService.send({
      userId: r.user_id, type: 'follow_up', title: `Follow-up with Dr. ${r.doctor_name}`,
      body: `${r.reason || 'Your doctor asked to see you again'} — due ${day}. Book a slot in the app.`, refType: 'doctor', refId: r.doctor_id,
    } as any).catch((e: any) => logger.warn('[follow-ups] notify failed', { error: e?.message }));
  }
  logger.info('[follow-ups] reminders sent', { n: rows.length });
}
