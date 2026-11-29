import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { AppointmentsService } from './appointments.service';
import { sendSuccess, sendCreated } from '../../utils/apiResponse';
import { query } from '../../config/database';
import { AppError } from '../../middleware/errorHandler';

const router = Router();

router.post('/', authenticate, authorize('patient'), async (req, res, next) => {
  try {
    const [patient] = await query<{ id: string }>('SELECT id FROM patients WHERE user_id=$1', [req.user!.sub]);
           if (!patient) throw new AppError(404, 'NOT_FOUND', 'Patient profile not found.');
    const data = await AppointmentsService.book(patient.id, req.body);
    sendCreated(res, data);
  } catch (e) { next(e); }
});

router.get('/:id', authenticate, async (req, res, next) => {
  try {
    const appt: any = await AppointmentsService.getById(req.params.id);
    // Only the patient (or the family member acting for them), the doctor, or staff may see it.
    const u = req.user!;
    const mine = u.role === 'admin'
      || (u.role === 'doctor' && !!(await query('SELECT 1 FROM doctors WHERE id=$1 AND user_id=$2', [appt.doctor_id, u.sub]))[0])
      || (u.role === 'patient' && !!(await query('SELECT 1 FROM patients WHERE id=$1 AND user_id=$2', [appt.patient_id, u.sub]))[0]);
    if (!mine) throw new AppError(404, 'NOT_FOUND', 'Appointment not found.');
    sendSuccess(res, appt);
  } catch (e) { next(e); }
});

router.patch('/:id/cancel', authenticate, async (req, res, next) => {
  try {
    const { cancelWithPolicy } = await import('../billing/billing.service');
    sendSuccess(res, await cancelWithPolicy(req.params.id, { role: req.user!.role, userId: req.user!.sub, doctorId: req.user!.doctorId as any }, req.body?.reason));
  } catch (e) { next(e); }
});

export default router;
