import { scryptSync, timingSafeEqual } from 'node:crypto';
import type { Role } from '../../shared/auth.ts';

/** Demo logins, one per role, listed in the README. A real deployment would use the Board's own sign-in. */
const DEMO_PASSWORD = process.env.DEMO_PASSWORD ?? 'demo1234';
const SALT = 'pariksha-demo';
const demoHash = scryptSync(DEMO_PASSWORD, SALT, 32);

const STAFF: Record<string, Role> = {
  controller: 'controller', approver: 'approver', finance: 'finance', scanner: 'scanner',
  reviewer: 'reviewer', expert: 'expert', helpdesk: 'helpdesk',
};

export function checkStaffLogin(username: string, password: string): { subject: string; role: Role } | null {
  const ok = timingSafeEqual(scryptSync(password, SALT, 32), demoHash);
  // Departments log in as dept-<code> and see only their own posts.
  const department = /^dept-([A-Z0-9]+)$/.exec(username)?.[1];
  const role = department ? 'department' as const : STAFF[username];
  return ok && role ? { subject: department ?? username, role } : null;
}
