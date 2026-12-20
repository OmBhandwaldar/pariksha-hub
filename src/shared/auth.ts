import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from './config.ts';

export const ROLES = ['candidate', 'controller', 'approver', 'finance', 'scanner', 'reviewer', 'expert', 'helpdesk', 'department'] as const;
export type Role = (typeof ROLES)[number];
/** subject: application ID for a candidate, department code for a department, username for staff. */
export type User = { subject: string; role: Role };

export class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}

export const signToken = (user: User) => jwt.sign({ role: user.role }, config.jwtSecret, { subject: user.subject, expiresIn: '12h' });

export function userOf(req: Request): User {
  const token = req.headers.authorization?.replace(/^Bearer /, '');
  if (!token) throw new HttpError(401, 'not_logged_in', 'Log in first');
  try {
    const claims = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    return { subject: String(claims.sub), role: claims.role as Role };
  } catch { throw new HttpError(401, 'bad_token', 'Log in again'); }
}

export const allow = (...roles: Role[]) => (req: Request, _res: Response, next: NextFunction) => {
  if (!roles.includes(userOf(req).role)) throw new HttpError(403, 'not_allowed', 'Your role cannot do this');
  next();
};

/** A candidate may reach only their own record. Others get the same answer as for a record that does not exist. */
export function ownOrStaff(req: Request, applicationId: string, ...staff: Role[]): User {
  const user = userOf(req);
  if (staff.includes(user.role) || (user.role === 'candidate' && user.subject === applicationId)) return user;
  throw new HttpError(404, 'not_found', 'Not found');
}
