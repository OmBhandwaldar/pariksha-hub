import type { Express } from 'express';
import { z } from 'zod';
import { HttpError, signToken } from '../../shared/auth.ts';
import type { Context } from '../../shared/service.ts';
import { checkStaffLogin } from './staff.ts';

const login = z.object({ username: z.string().max(100), password: z.string().max(200) });

export function routes(app: Express, _ctx: Context) {
  app.post('/login', (req, res) => {
    const { username, password } = login.parse(req.body);
    const user = checkStaffLogin(username, password);
    if (!user) throw new HttpError(401, 'wrong_login', 'Wrong username or password');
    res.json({ token: signToken(user), role: user.role });
  });
}
