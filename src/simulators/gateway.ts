import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../shared/auth.ts';
import { config } from '../shared/config.ts';
import { callbackSender, hang, startSimulator } from './common.ts';

/** Payment gateway. Its ledger records money that really moved, so tests can check it against our records. */
const faults = z.object({
  /** Take the money, but never answer the charge request. */
  chargeTimesOut: z.boolean().default(false),
  /** Fail before taking any money. */
  chargeDeclined: z.boolean().default(false),
  /** One success callback per entry, each delayed by that many milliseconds of system time. [] sends none. */
  callbackDelaysMs: z.array(z.number().nonnegative()).default([0]),
  /** What the status query says, whatever the truth is. */
  statusSays: z.enum(['truth', 'pending', 'failed', 'unavailable']).default('truth'),
  /** Make the refund, but never answer the first request for each key. */
  refundTimesOutOnce: z.boolean().default(false),
});

type Order = { orderId: string; amountPaise: number; status: 'succeeded' | 'failed'; gatewayRef: string; paidAt: string };
type Refund = { key: string; orderId: string; amountPaise: number };
const orders = new Map<string, Order>();
const captures: { orderId: string; amountPaise: number; payer: string; at: string }[] = [];
const refunds = new Map<string, Refund>();

const charge = z.object({ orderId: z.string(), amountPaise: z.number().int().positive(), payer: z.string(), callbackUrl: z.url() });
const refund = z.object({ key: z.string(), orderId: z.string(), amountPaise: z.number().int().positive() });

await startSimulator('gateway', faults, (app, get, clock) => {
  const callbacks = callbackSender(clock);

  app.post('/charges', async (req, res) => {
    const body = charge.parse(req.body);
    let order = orders.get(body.orderId);
    // Like real gateways, one order can be captured only once.
    if (!order || order.status === 'failed') {
      const status = get().chargeDeclined ? 'failed' as const : 'succeeded' as const;
      order = { orderId: body.orderId, amountPaise: body.amountPaise, status, gatewayRef: randomUUID(), paidAt: clock.now().toISOString() };
      orders.set(order.orderId, order);
      if (status === 'succeeded') captures.push({ orderId: order.orderId, amountPaise: order.amountPaise, payer: body.payer, at: order.paidAt });
      const traceId = req.header('x-trace-id');
      for (const delay of get().callbackDelaysMs) callbacks.send(body.callbackUrl, order, config.gatewaySecret, delay, traceId);
    }
    if (get().chargeTimesOut) await hang();
    res.json(order);
  });

  app.get('/orders/:id', (req, res) => {
    const says = get().statusSays;
    if (says === 'unavailable') throw new HttpError(503, 'unavailable', 'Gateway is busy');
    const order = orders.get(String(req.params.id));
    if (!order) { res.json({ orderId: req.params.id, status: 'unknown' }); return; }
    res.json(says === 'truth' ? order : { ...order, status: says });
  });

  app.post('/refunds', async (req, res) => {
    const body = refund.parse(req.body);
    const known = refunds.has(body.key);
    if (!known) {
      if (orders.get(body.orderId)?.status !== 'succeeded') throw new HttpError(409, 'nothing_to_refund', 'Order was not paid');
      refunds.set(body.key, body);
      if (get().refundTimesOutOnce) await hang();
    }
    res.json({ ...refunds.get(body.key), status: 'refunded' });
  });

  app.get('/ledger', (req, res) => {
    const ids = typeof req.query.orderIds === 'string' ? new Set(req.query.orderIds.split(',')) : null;
    const payer = req.query.payer;
    const taken = captures.filter((c) => (!ids || ids.has(c.orderId)) && (!payer || c.payer === payer));
    const takenIds = new Set(taken.map((c) => c.orderId));
    res.json({ captures: taken, refunds: [...refunds.values()].filter((r) => takenIds.has(r.orderId)), callbacksWaiting: callbacks.waiting() });
  });
});
