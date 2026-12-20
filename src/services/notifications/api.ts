import type { Express, Request } from 'express';
import { z } from 'zod';
import { allow, HttpError, ownOrStaff, userOf } from '../../shared/auth.ts';
import { config } from '../../shared/config.ts';
import { verify } from '../../shared/signature.ts';
import type { DepartmentAlerts } from './departments.ts';
import type { Notifications } from './domain.ts';

const id = z.uuid();
const receipt = z.object({ key: z.uuid(), status: z.literal('delivered') });

export function routes(app: Express, notifications: Notifications, departments: DepartmentAlerts) {
  /** Called by the SMS and WhatsApp vendors. Only signed receipts are believed. */
  app.post('/vendors/receipts', async (req, res) => {
    const raw = (req as Request & { rawBody?: Buffer }).rawBody ?? Buffer.alloc(0);
    if (!verify(config.vendorSecret, req.header('x-timestamp') ?? '', raw, req.header('x-signature') ?? '')) throw new HttpError(401, 'bad_signature', 'Signature does not match');
    await notifications.receipt(receipt.parse(req.body).key);
    res.json({ received: true });
  });
  app.get('/applications/:id/notifications', async (req, res) => {
    const applicationId = id.parse(req.params.id);
    ownOrStaff(req, applicationId, 'helpdesk');
    res.json(await notifications.mine(applicationId));
  });
  app.get('/exams/:examId/progress', allow('controller', 'helpdesk', 'approver'), async (req, res) => { res.json(await notifications.progress(id.parse(req.params.examId))); });
  app.get('/exams/:examId/helpdesk', allow('helpdesk'), async (req, res) => { res.json(await notifications.helpdesk(id.parse(req.params.examId))); });
  app.post('/notifications/:id/told', allow('helpdesk'), async (req, res) => { await notifications.toldByHelpdesk(id.parse(req.params.id), userOf(req).subject); res.json({ told: true }); });

  /** A department sees every alert meant for it, including ones its server missed. */
  app.get('/departments/me/alerts', allow('department'), async (req, res) => { res.json((await departments.list({ department: userOf(req).subject })).map((a) => a.body)); });
  app.get('/exams/:examId/department-alerts', allow('controller', 'approver', 'helpdesk'), async (req, res) => {
    res.json((await departments.list({ examId: id.parse(req.params.examId) })).map(({ body, ...a }) => a));
  });
}
