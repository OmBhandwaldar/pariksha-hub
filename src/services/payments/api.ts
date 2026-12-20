import { and, count, eq, isNotNull } from 'drizzle-orm';
import type { Express, Request } from 'express';
import { z } from 'zod';
import { allow, HttpError, ownOrStaff } from '../../shared/auth.ts';
import { config } from '../../shared/config.ts';
import type { Db } from '../../shared/db.ts';
import { verify } from '../../shared/signature.ts';
import { outcomeSchema } from './gateway.ts';
import type { Payments } from './domain.ts';
import { fees, orders, refunds } from './schema.ts';

const purpose = z.enum(['exam_fee', 'objection']);
const uuid = z.uuid();

export function routes(app: Express, db: Db, payments: Payments) {
  /** Finds a fee the caller may see. The reference is an application ID or an objection ID. */
  async function feeFor(req: Request) {
    const [fee] = await db.select().from(fees).where(and(eq(fees.purpose, purpose.parse(req.params.purpose)), eq(fees.referenceId, uuid.parse(req.params.referenceId))));
    ownOrStaff(req, fee?.applicationId ?? '', 'finance', 'helpdesk');
    if (!fee) throw new HttpError(404, 'not_found', 'No fee yet. If you have just applied, try again in a moment');
    return fee;
  }

  app.get('/fees/:purpose/:referenceId', async (req, res) => {
    const fee = await feeFor(req);
    const attempts = await db.select({ status: orders.status, at: orders.createdAt, refund: refunds.status, refundReason: refunds.reason })
      .from(orders).leftJoin(refunds, eq(refunds.orderId, orders.id)).where(eq(orders.feeId, fee.id)).orderBy(orders.createdAt);
    const checking = fee.status === 'due' && attempts.some((a) => a.status === 'open');
    res.json({ status: checking ? 'checking' : fee.status, amountPaise: fee.amountPaise, payBy: fee.payBy, attempts });
  });

  app.post('/fees/:purpose/:referenceId/pay', async (req, res) => {
    const fee = await feeFor(req);
    res.json({ status: await payments.pay(fee.id) });
  });

  /** Called by the gateway. Only a correctly signed message is believed. */
  app.post('/gateway/callback', async (req, res) => {
    const raw = (req as Request & { rawBody?: Buffer }).rawBody ?? Buffer.alloc(0);
    if (!verify(config.gatewaySecret, req.header('x-timestamp') ?? '', raw, req.header('x-signature') ?? '')) {
      throw new HttpError(401, 'bad_signature', 'Signature does not match');
    }
    await payments.applyOutcome(outcomeSchema.parse(req.body), 'callback');
    res.json({ received: true });
  });

  app.get('/finance/disagreements', allow('finance'), async (_req, res) => {
    res.json(await db.select().from(orders).where(isNotNull(orders.disagreement)).limit(500));
  });

  app.get('/finance/exams/:examId', allow('finance', 'controller'), async (req, res) => {
    const examId = uuid.parse(req.params.examId);
    const byStatus = await db.select({ purpose: fees.purpose, status: fees.status, fees: count() }).from(fees)
      .where(eq(fees.examId, examId)).groupBy(fees.purpose, fees.status);
    const refunded = await db.select({ reason: refunds.reason, status: refunds.status, refunds: count() }).from(refunds)
      .innerJoin(orders, eq(orders.id, refunds.orderId)).innerJoin(fees, eq(fees.id, orders.feeId))
      .where(eq(fees.examId, examId)).groupBy(refunds.reason, refunds.status);
    res.json({ fees: byStatus, refunds: refunded });
  });
}
