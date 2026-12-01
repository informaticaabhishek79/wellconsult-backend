import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { authorize } from '../../middleware/authorize';
import { query, queryOne } from '../../config/database';
import { sendSuccess } from '../../utils/apiResponse';
import { AppError } from '../../middleware/errorHandler';
import { signedGetUrl } from '../../services/storage';
import { ageOn } from './family.service';

/* Staff review of caregiver authorisations: an account holder asking for full access
   to an adult family member who can't decide for themselves. */
const router = Router();
router.use(authenticate, authorize('admin'));

router.get('/caregivers', async (req, res, next) => {
  try {
    const status = ['pending', 'approved', 'rejected'].includes(String(req.query.status)) ? String(req.query.status) : 'pending';
    const rows = await query<any>(
      `SELECT fm.id, fm.relation, fm.caregiver_status, fm.caregiver_reason, fm.caregiver_note, fm.caregiver_requested_at, fm.caregiver_reviewed_at,
              ou.full_name AS holder, ou.email AS holder_email, mu.full_name AS member, p.date_of_birth AS dob, rv.full_name AS reviewer
       FROM family_members fm JOIN users ou ON ou.id=fm.owner_user_id JOIN users mu ON mu.id=fm.member_user_id JOIN patients p ON p.user_id=fm.member_user_id
       LEFT JOIN users rv ON rv.id=fm.caregiver_reviewed_by
       WHERE fm.caregiver_status=$1 ORDER BY fm.caregiver_requested_at DESC LIMIT 200`, [status]);
    const counts = await queryOne<any>(`SELECT COUNT(*) FILTER (WHERE caregiver_status='pending')::int AS pending FROM family_members`);
    sendSuccess(res, { items: rows.map(r => ({ ...r, age: ageOn(r.dob), dob: undefined })), pending: counts?.pending || 0 });
  } catch (e) { next(e); }
});
router.get('/caregivers/:id/document', async (req, res, next) => {
  try {
    const r = await queryOne<any>('SELECT caregiver_doc_key, owner_user_id, member_user_id FROM family_members WHERE id=$1', [req.params.id]);
    if (!r?.caregiver_doc_key) throw new AppError(404, 'NOT_FOUND', 'No document.');
    await query(`INSERT INTO family_access_log (owner_user_id, member_user_id, area, detail) VALUES ($1,$2,'caregiver_document_viewed',$3)`, [r.owner_user_id, r.member_user_id, req.user!.sub]).catch(() => {});
    sendSuccess(res, { url: signedGetUrl(r.caregiver_doc_key) });
  } catch (e) { next(e); }
});
router.patch('/caregivers/:id', async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!['approved', 'rejected'].includes(b.status)) throw new AppError(400, 'INVALID', 'Approve or reject.');
    const note = b.note ? String(b.note).slice(0, 500) : null;
    if (b.status === 'rejected' && !note) throw new AppError(400, 'INVALID', 'Tell the account holder why.');
    const r = await queryOne<any>(`UPDATE family_members SET caregiver_status=$2, caregiver_note=$3, caregiver_reviewed_by=$4, caregiver_reviewed_at=NOW()
      WHERE id=$1 AND caregiver_status='pending' RETURNING owner_user_id, member_user_id`, [req.params.id, b.status, note, req.user!.sub]);
    if (!r) throw new AppError(404, 'NOT_FOUND', 'No pending request.');
    await query(`INSERT INTO family_access_log (owner_user_id, member_user_id, area, detail) VALUES ($1,$2,$3,$4)`, [r.owner_user_id, r.member_user_id, `caregiver_${b.status}`, note]).catch(() => {});
    const { NotificationService } = await import('../notifications/notifications.service');
    await NotificationService.send({ userId: r.owner_user_id, type: 'family', title: b.status === 'approved' ? 'Caregiver access approved' : 'Caregiver request not approved',
      body: b.status === 'approved' ? 'You can now see and manage this family member\'s health records and medicines.' : note!, refType: 'family', refId: r.member_user_id } as any).catch(() => {});
    sendSuccess(res, { updated: true });
  } catch (e) { next(e); }
});
export default router;
