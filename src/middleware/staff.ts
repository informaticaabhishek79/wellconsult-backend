import { Request, Response, NextFunction } from 'express';
import { query, queryOne } from '../config/database';
import { sendError } from '../utils/apiResponse';
import { logger } from '../utils/logger';

/* Staff types for admin logins. Each type reaches only its own modules.
   Customer-service staff (support) never get clinical modules or medical records. */

export const STAFF_ROLES = ['super_admin', 'support', 'clinical', 'finance'] as const;
export type StaffRole = typeof STAFF_ROLES[number];

export const STAFF_LABELS: Record<StaffRole, string> = {
  super_admin: 'Super admin',
  support: 'Support agent',
  clinical: 'Clinical safety',
  finance: 'Finance',
};

export type Module =
  | 'dashboard' | 'patients' | 'doctors' | 'appointments' | 'payments' | 'settlements' | 'subscriptions'
  | 'veda' | 'clinical' | 'support' | 'marketing' | 'content' | 'notifications' | 'compliance' | 'system'
  | 'staff' | 'clinical_records';

const ALL: Module[] = ['dashboard', 'patients', 'doctors', 'appointments', 'payments', 'settlements', 'subscriptions',
  'veda', 'clinical', 'support', 'marketing', 'content', 'notifications', 'compliance', 'system', 'staff', 'clinical_records'];

export const PERMISSIONS: Record<StaffRole, Module[]> = {
  super_admin: ALL,
  support: ['dashboard', 'patients', 'appointments', 'subscriptions', 'support', 'notifications'],
  clinical: ['dashboard', 'patients', 'doctors', 'appointments', 'veda', 'clinical', 'support', 'content', 'clinical_records'],
  finance: ['dashboard', 'payments', 'settlements', 'subscriptions', 'support', 'marketing'],
};

/* Ticket teams each staff type works on. Support can see that a clinical ticket exists
   (to route it) but not its contents. */
export const TICKET_TEAMS: Record<StaffRole, string[]> = {
  super_admin: ['support', 'clinical', 'finance'],
  support: ['support', 'finance'],
  clinical: ['clinical'],
  finance: ['finance'],
};

export const can = (role: StaffRole | null | undefined, m: Module) => !!role && PERMISSIONS[role]?.includes(m);

const cache = new Map<string, { role: StaffRole | null; at: number }>();
export function forgetStaff(userId: string) { cache.delete(userId); }

export async function staffRoleOf(userId: string): Promise<StaffRole | null> {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < 60_000) return hit.role;
  const row = await queryOne<{ role: string; staff_role: string | null; is_active: boolean }>(
    'SELECT role, staff_role, is_active FROM users WHERE id=$1', [userId]);
  let role: StaffRole | null = null;
  if (row && row.role === 'admin' && row.is_active !== false) {
    role = (STAFF_ROLES as readonly string[]).includes(row.staff_role || '') ? row.staff_role as StaffRole : 'super_admin';
  }
  cache.set(userId, { role, at: Date.now() });
  return role;
}

declare global {
  namespace Express { interface Request { staffRole?: StaffRole | null } }
}

/* Older admin endpoints, mapped to modules by URL. Anything not listed is super admin only. */
const LEGACY: [RegExp, Module][] = [
  [/\/admin\/doctors\/[^/]+\/commission/, 'settlements'],
  [/\/admin\/settings\/commission/, 'settlements'],
  [/\/admin\/(overview|stats)\b/, 'dashboard'],
  [/\/admin\/family\b/, 'patients'],
  [/\/admin\/(doctors|review|governance)\b/, 'doctors'],
  [/\/verification\//, 'doctors'],
  [/\/billing\/admin\/(payables|payouts)\b/, 'settlements'],
  [/\/billing\/admin\//, 'payments'],
  [/\/payments\/fees\b/, 'payments'],
  [/\/agents\b/, 'marketing'],
  [/\/support\/admin\//, 'support'],
  [/\/legal\b/, 'compliance'],
];

export function moduleForPath(url: string): Module | null {
  const path = url.split('?')[0];
  for (const [re, m] of LEGACY) if (re.test(path)) return m;
  return null;
}

/** Used by authorize('admin', ...) for older admin routes. */
export async function checkLegacyAdmin(req: Request): Promise<string | null> {
  const role = await staffRoleOf(req.user!.sub);
  req.staffRole = role;
  if (!role) return 'Your staff account is not active.';
  if (/\/admin\/console\//.test(req.originalUrl)) return null; // console routes check their own module
  const m = moduleForPath(req.originalUrl);
  if (role === 'super_admin') return null;
  if (!m || !can(role, m)) return 'Your staff role does not have access to this section.';
  return null;
}

/** Guard for a console module. Pass several modules to allow any of them. */
export function requireModule(...mods: Module[]) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.user || req.user.role !== 'admin') return sendError(res, 403, 'FORBIDDEN', 'Staff access only.');
      const role = await staffRoleOf(req.user.sub);
      req.staffRole = role;
      if (!role) return sendError(res, 403, 'STAFF_INACTIVE', 'Your staff account is not active.');
      if (!mods.some(m => can(role, m))) return sendError(res, 403, 'FORBIDDEN', 'Your staff role does not have access to this section.');
      next();
    } catch (e) { next(e); }
  };
}

/** Record a staff action. Never blocks the response. */
export function staffLog(req: Request, action: string, resourceType?: string, resourceId?: string | number | null, detail?: any, reason?: string | null) {
  const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim().slice(0, 60);
  query(`INSERT INTO staff_audit (actor_id, staff_role, action, resource_type, resource_id, reason, detail, ip)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [req.user!.sub, req.staffRole || null, action, resourceType || null, resourceId == null ? null : String(resourceId),
     reason || null, detail ? JSON.stringify(detail) : null, ip || null])
    .catch(e => logger.warn('staff audit failed', { error: e?.message }));
}
