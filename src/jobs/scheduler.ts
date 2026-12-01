import cron from 'node-cron';
import { query } from '../config/database';
import { NotificationService } from '../modules/notifications/notifications.service';
import { logger } from '../utils/logger';

/**
 * Runs every day at 08:00 AM IST (02:30 UTC).
 * Sends appointment reminders for appointments 24h and 1h away.
 */
export function startScheduler(): void {
  // ── 24-hour reminder ──────────────────────────────────
  cron.schedule('30 2 * * *', async () => {
    logger.info('[Scheduler] Running 24h appointment reminders');
    try {
      const rows = await query<{
        appointment_id: string; user_id: string; doctor_name: string;
        appt_date: string; appt_time: string; consult_type: string; fcm_token?: string;
      }>(
        `SELECT a.id AS appointment_id, pu.id AS user_id, pu.fcm_token,
                du.full_name AS doctor_name, a.appt_date, a.appt_time, a.consult_type
         FROM appointments a
         JOIN patients pt ON pt.id = a.patient_id
         JOIN users pu ON pu.id = pt.user_id
         JOIN doctors d ON d.id = a.doctor_id
         JOIN users du ON du.id = d.user_id
         WHERE a.appt_date = CURRENT_DATE + INTERVAL '1 day'
           AND a.status = 'booked'`
      );

      for (const row of rows) {
        await NotificationService.send({
          userId:    row.user_id,
          type:      'appt_reminder',
          title:     'Appointment tomorrow',
          body:      `Your ${row.consult_type} consultation with ${row.doctor_name} is tomorrow at ${row.appt_time}.`,
          refType:   'appointment',
          refId:     row.appointment_id,
          fcmToken:  row.fcm_token,
        });
      }
      logger.info(`[Scheduler] 24h reminders sent: ${rows.length}`);
    } catch (err) {
      logger.error('[Scheduler] 24h reminder error', { error: (err as Error).message });
    }
  });

  // ── 1-hour reminder (runs every hour at :00) ──────────
  cron.schedule('0 * * * *', async () => {
    const now   = new Date();
    const inOne = new Date(now.getTime() + 60 * 60 * 1000);
    const date  = inOne.toISOString().slice(0, 10);
    const time  = inOne.toTimeString().slice(0, 5);

    try {
      const rows = await query<{
        appointment_id: string; user_id: string; doctor_name: string;
        consult_type: string; fcm_token?: string;
      }>(
        `SELECT a.id AS appointment_id, pu.id AS user_id, pu.fcm_token,
                du.full_name AS doctor_name, a.consult_type
         FROM appointments a
         JOIN patients pt ON pt.id = a.patient_id
         JOIN users pu ON pu.id = pt.user_id
         JOIN doctors d ON d.id = a.doctor_id
         JOIN users du ON du.id = d.user_id
         WHERE a.appt_date = $1 AND a.appt_time = $2 AND a.status = 'confirmed'`,
        [date, time]
      );

      for (const row of rows) {
        await NotificationService.send({
          userId:   row.user_id,
          type:     'appt_reminder',
          title:    'Your consultation starts in 1 hour',
          body:     `Get ready for your ${row.consult_type} session with ${row.doctor_name}.`,
          refType:  'appointment',
          refId:    row.appointment_id,
          fcmToken: row.fcm_token,
        });
      }
    } catch (err) {
      logger.error('[Scheduler] 1h reminder error', { error: (err as Error).message });
    }
  });

  // ── Post-consultation review prompt (runs at 22:00 daily) ──
  cron.schedule('0 16 * * *', async () => { // 22:00 IST = 16:30 UTC ~ round to 16:00
    logger.info('[Scheduler] Sending review prompts');
    try {
      const rows = await query<{
        consultation_id: string; user_id: string; doctor_name: string; fcm_token?: string;
      }>(
        `SELECT c.id AS consultation_id, pu.id AS user_id, pu.fcm_token,
                du.full_name AS doctor_name
         FROM consultations c
         JOIN appointments a ON a.id = c.appointment_id
         JOIN patients pt ON pt.id = c.patient_id
         JOIN users pu ON pu.id = pt.user_id
         JOIN doctors d ON d.id = c.doctor_id
         JOIN users du ON du.id = d.user_id
         WHERE c.session_status = 'ended'
           AND DATE(c.ended_at) = CURRENT_DATE
           AND NOT EXISTS (SELECT 1 FROM reviews r WHERE r.consultation_id = c.id)`
      );

      for (const row of rows) {
        await NotificationService.send({
          userId:   row.user_id,
          type:     'review_prompt',
          title:    'How was your consultation?',
          body:     `Share your experience with ${row.doctor_name}. It helps others choose the right doctor.`,
          refType:  'consultation',
          refId:    row.consultation_id,
          fcmToken: row.fcm_token,
        });
      }
      logger.info(`[Scheduler] Review prompts sent: ${rows.length}`);
    } catch (err) {
      logger.error('[Scheduler] Review prompt error', { error: (err as Error).message });
    }
  });

  // ── Follow-up reminders ───────────────────────────────
  cron.schedule('30 3 * * *', async () => {
    try {
      const rows = await query<{
        user_id: string; doctor_name: string; follow_up_days: number; fcm_token?: string;
      }>(
        `SELECT pu.id AS user_id, pu.fcm_token,
                du.full_name AS doctor_name, c.follow_up_days
         FROM consultations c
         JOIN patients pt ON pt.id = c.patient_id
         JOIN users pu ON pu.id = pt.user_id
         JOIN doctors d ON d.id = c.doctor_id
         JOIN users du ON du.id = d.user_id
         WHERE c.follow_up_days IS NOT NULL
           AND DATE(c.ended_at) + c.follow_up_days * INTERVAL '1 day' = CURRENT_DATE`
      );

      for (const row of rows) {
        await NotificationService.send({
          userId:   row.user_id,
          type:     'appt_reminder',
          title:    'Follow-up due today',
          body:     `${row.doctor_name} recommended a follow-up today. Book your next consultation.`,
          fcmToken: row.fcm_token,
        });
      }
    } catch (err) {
      logger.error('[Scheduler] Follow-up error', { error: (err as Error).message });
    }
  });

  // ── Payments & instant consultations: release unpaid holds, escalate, breach + refund (every minute) ──
  cron.schedule('* * * * *', async () => {
    try { const { runInstantJobs } = await import('../modules/billing/instant.jobs'); await runInstantJobs(); }
    catch (err) { logger.error('[Scheduler] Instant jobs error', { error: (err as Error).message }); }
  });

  // ── Medicine reminders from prescriptions (every 5 minutes) ──
  cron.schedule('*/5 * * * *', async () => {
    try { const { runMedicationReminders } = await import('../modules/clinical/meds'); await runMedicationReminders(); }
    catch (err) { logger.error('[Scheduler] Medicine reminder error', { error: (err as Error).message }); }
  });

  // ── Care-plan follow-up reminders (daily, 09:15 IST) ──
  cron.schedule('45 3 * * *', async () => {
    try { const { runFollowUpReminders } = await import('../modules/clinical/meds'); await runFollowUpReminders(); }
    catch (err) { logger.error('[Scheduler] Care-plan follow-up error', { error: (err as Error).message }); }
  });

  // ── Credential revalidation: expiry, periodic re-checks, standing (daily, 07:10 IST) ──
  cron.schedule('40 1 * * *', async () => {
    try { const { runCredentialRevalidation } = await import('../modules/doctors/governance'); await runCredentialRevalidation(); }
    catch (err) { logger.error('[Scheduler] Credential revalidation error', { error: (err as Error).message }); }
  });

  // ── Vaccinations due in the next 7 days (daily, 09:25 IST) ──
  cron.schedule('55 3 * * *', async () => {
    try { const { runVaccinationReminders } = await import('../modules/family/care.routes'); await runVaccinationReminders(); }
    catch (err) { logger.error('[Scheduler] Vaccination reminders error', { error: (err as Error).message }); }
  });

  // ── Follow-up check-ins: schedule new ones and send those due (every 15 minutes) ──
  cron.schedule('*/15 * * * *', async () => {
    try {
      const { scheduleCheckins, sendDueCheckins } = await import('../modules/followup/checkins.routes');
      const made = await scheduleCheckins(); const sent = await sendDueCheckins();
      if (made || sent) logger.info(`[Scheduler] Check-ins scheduled ${made}, sent ${sent}`);
    } catch (err) { logger.error('[Scheduler] Check-ins error', { error: (err as Error).message }); }
  });

  // ── Doctor follow-up reminders to patients (daily, 09:20 IST) ──
  cron.schedule('50 3 * * *', async () => {
    try { const { runDoctorFollowUpReminders } = await import('../modules/doctors/followups.job'); await runDoctorFollowUpReminders(); }
    catch (err) { logger.error('[Scheduler] Doctor follow-up error', { error: (err as Error).message }); }
  });

  // ── Retry failed refunds (every 30 minutes) ──
  cron.schedule('*/30 * * * *', async () => {
    try { const { retryFailedRefunds } = await import('../modules/billing/instant.jobs'); await retryFailedRefunds(); }
    catch (err) { logger.error('[Scheduler] Refund retry error', { error: (err as Error).message }); }
  });

  // ── SMS/WhatsApp 1-hour reminder (runs every hour) ────
  cron.schedule('30 * * * *', async () => { // at :30 every hour
    const now   = new Date();
    const inOne = new Date(now.getTime() + 60 * 60 * 1000);
    const date  = inOne.toISOString().slice(0, 10);
    const time  = inOne.toTimeString().slice(0, 5);

    try {
      const rows = await query<{
        appointment_id: string;
        patient_phone: string; patient_name: string;
        doctor_phone: string; doctor_name: string;
        consult_type: string; appt_time: string;
      }>(
        `SELECT a.id AS appointment_id,
                pu.phone AS patient_phone, pu.full_name AS patient_name,
                du.phone AS doctor_phone, du.full_name AS doctor_name,
                a.consult_type, a.appt_time
         FROM appointments a
         JOIN patients pt ON pt.id = a.patient_id
         JOIN users pu ON pu.id = pt.user_id
         JOIN doctors d ON d.id = a.doctor_id
         JOIN users du ON du.id = d.user_id
         WHERE a.appt_date = $1 AND a.appt_time = $2 AND a.status = 'confirmed'`,
        [date, time]
      );

      for (const row of rows) {
        const { notifyAppointmentReminder } = await import('../services/notifications');
        // Remind patient
        await notifyAppointmentReminder({
          phone: row.patient_phone,
          doctorName: row.doctor_name,
          time: String(row.appt_time).slice(0, 5),
          consultType: row.consult_type,
        });
        // Remind doctor
        await notifyAppointmentReminder({
          phone: row.doctor_phone,
          doctorName: `Patient: ${row.patient_name}`,
          time: String(row.appt_time).slice(0, 5),
          consultType: row.consult_type,
        });
      }

      if (rows.length > 0) {
        logger.info(`[Scheduler] SMS reminders sent: ${rows.length} appointments`);
      }
    } catch (err) {
      logger.error('[Scheduler] SMS reminder error', { error: (err as Error).message });
    }
  });

  logger.info('[Scheduler] All cron jobs registered');
}

// force rebuild