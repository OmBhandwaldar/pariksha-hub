import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { fees, orders } from '../../src/services/payments/schema.ts';
import { startPayments, type PaymentsHarness } from './payments-harness.ts';

let p: PaymentsHarness;
beforeAll(async () => { p = await startPayments(); });
afterAll(() => p.close());
beforeEach(() => { p.gateway.timesOut = false; p.gateway.declines = false; p.gateway.statusSays = 'truth'; p.gateway.charges = []; p.gateway.refunds.clear(); });

async function applicant() {
  const applicationId = randomUUID();
  await p.applicationSubmitted({ applicationId, amountPaise: 50_000 });
  return applicationId;
}
const success = (orderId: string, amountPaise = 50_000) => ({ orderId, amountPaise, status: 'succeeded' as const });

test('the gateway times out, then reports success twice: the applicant has paid once', async () => {
  const applicationId = randomUUID();
  await p.applicationSubmitted({ applicationId, amountPaise: 50_000 });
  p.gateway.timesOut = true;

  const first = await p.pay(applicationId);
  expect(first.body.status).toBe('checking');
  const order = p.gateway.charges[0]!;
  await p.callback({ orderId: order.orderId, amountPaise: 50_000, status: 'succeeded' });
  await p.callback({ orderId: order.orderId, amountPaise: 50_000, status: 'succeeded' });

  expect((await p.fee(applicationId)).body.status).toBe('paid');
  expect(await p.announced('PaymentConfirmed', applicationId)).toHaveLength(1);
});

test('fifty clicks at the same moment charge the applicant once', async () => {
  const id = await applicant();
  await Promise.all(Array.from({ length: 50 }, () => p.pay(id)));
  expect(p.gateway.charges).toHaveLength(1);
  expect((await p.fee(id)).body.status).toBe('paid');
  expect(await p.announced('PaymentConfirmed', id)).toHaveLength(1);
});

test('a repeated application event does not create a second fee', async () => {
  const applicationId = randomUUID();
  await p.applicationSubmitted({ applicationId, amountPaise: 50_000 }, 3);
  await p.applicationSubmitted({ applicationId, amountPaise: 50_000 });
  await p.pay(applicationId);
  expect((await p.fee(applicationId)).body.attempts).toHaveLength(1);
});

test('a waived applicant is never charged', async () => {
  const applicationId = randomUUID();
  await p.applicationSubmitted({ applicationId, amountPaise: 50_000, waived: true });
  expect((await p.pay(applicationId)).body.status).toBe('waived');
  expect(p.gateway.charges).toHaveLength(0);
});

test('a forged callback is refused', async () => {
  const id = await applicant();
  p.gateway.timesOut = true;
  await p.pay(id);
  p.gateway.statusSays = 'pending';
  const forged = await p.callback(success(p.gateway.charges[0]!.orderId), 'wrong-secret');
  expect(forged.status).toBe(401);
  expect((await p.fee(id)).body.status).toBe('checking');
});

test('a callback for the wrong amount does not settle the fee', async () => {
  const id = await applicant();
  p.gateway.timesOut = true;
  await p.pay(id);
  const answer = await p.callback(success(p.gateway.charges[0]!.orderId, 100));
  expect(answer.status).toBe(422);
  expect((await p.fee(id)).body.status).toBe('checking');
});

test('while the gateway is unsure, paying again does not start a second payment', async () => {
  const id = await applicant();
  p.gateway.timesOut = true;
  await p.pay(id);
  p.gateway.statusSays = 'pending';
  expect((await p.pay(id)).body.status).toBe('checking');
  expect((await p.fee(id)).body.attempts).toHaveLength(1);
});

test('a status query that wrongly says failed cannot cause a second charge', async () => {
  const id = await applicant();
  p.gateway.timesOut = true;
  await p.pay(id);
  p.gateway.statusSays = 'failed';
  await p.pay(id);
  await p.pay(id);
  expect(p.gateway.charges).toHaveLength(1);
  await p.callback(success(p.gateway.charges[0]!.orderId));
  expect((await p.fee(id)).body.status).toBe('paid');
});

test('after a confirmed failure the applicant can try again', async () => {
  const id = await applicant();
  p.gateway.declines = true;
  await p.pay(id);
  expect((await p.pay(id)).body.status).toBe('failed');
  p.gateway.declines = false;
  expect((await p.pay(id)).body.status).toBe('paid');
  expect(p.gateway.charges).toHaveLength(1);
});

test('money taken for an attempt declared dead is returned exactly once', async () => {
  const id = await applicant();
  p.gateway.timesOut = true;
  await p.pay(id);
  const first = p.gateway.charges[0]!.orderId;
  p.gateway.statusSays = 'failed';
  await p.pay(id);
  p.advance(16 * 60_000);
  await p.pay(id);
  p.gateway.statusSays = 'truth';
  p.gateway.timesOut = false;
  expect((await p.pay(id)).body.status).toBe('paid');
  await Promise.all([p.callback(success(first)), p.callback(success(first))]);
  p.gateway.timesOut = true;
  await p.runRefunds();
  expect([...p.gateway.refunds.values()]).toEqual([first]);
  expect(await p.announced('PaymentConfirmed', id)).toHaveLength(1);
});

test('an upheld objection is refunded once, though the gateway times out and the event repeats', async () => {
  const applicationId = randomUUID();
  const objectionId = randomUUID();
  await p.objectionFiled({ objectionId, applicationId });
  await p.pay(objectionId, 'objection', applicationId);
  await p.deliver('ObjectionUpheld', { objectionId }, { times: 2 });
  await p.deliver('ObjectionUpheld', { objectionId });
  p.gateway.timesOut = true;
  await p.runRefunds();
  expect([...p.gateway.refunds.values()].filter((o) => o === p.gateway.charges[0]!.orderId)).toHaveLength(1);
  expect((await p.fee(objectionId, 'objection', applicationId)).body.attempts[0].refund).toBe('done');
});

test('an objection upheld before its payment is confirmed is refunded once the payment arrives', async () => {
  const applicationId = randomUUID();
  const objectionId = randomUUID();
  await p.objectionFiled({ objectionId, applicationId });
  p.gateway.timesOut = true;
  await p.pay(objectionId, 'objection', applicationId);
  await p.deliver('ObjectionUpheld', { objectionId });
  await p.runRefunds();
  const orderId = p.gateway.charges[0]!.orderId;
  expect([...p.gateway.refunds.values()]).not.toContain(orderId);
  await p.callback(success(orderId, 10_000));
  await p.runRefunds();
  expect([...p.gateway.refunds.values()].filter((o) => o === orderId)).toHaveLength(1);
});

test('paid before the deadline but confirmed after it still counts', async () => {
  const id = await applicant();
  p.gateway.timesOut = true;
  const paidAt = p.now().toISOString();
  await p.pay(id);
  p.advance(2 * 86_400_000);
  await p.payments.expireOverdue();
  expect((await p.fee(id)).body.status).toBe('checking');
  await p.callback({ ...success(p.gateway.charges[0]!.orderId), paidAt });
  expect((await p.fee(id)).body.status).toBe('paid');
});

test('an unpaid fee lapses at the deadline and can no longer be paid', async () => {
  const id = await applicant();
  p.advance(2 * 86_400_000);
  await p.payments.expireOverdue();
  expect((await p.pay(id)).status).toBe(409);
  expect(await p.announced('FeeExpired', id)).toHaveLength(1);
});

test("one candidate cannot see or pay another candidate's fee", async () => {
  const id = await applicant();
  expect((await p.fee(id, 'exam_fee', randomUUID())).status).toBe(404);
  expect((await p.pay(id, 'exam_fee', randomUUID())).status).toBe(404);
});

test('a fee whose payment began just before the deadline does not lapse while that payment is open', async () => {
  const applicationId = await applicant();
  const [fee] = await p.db.select().from(fees).where(eq(fees.referenceId, applicationId));
  let lapsing!: Promise<void>;
  await p.db.transaction(async (tx) => {
    await tx.select().from(fees).where(eq(fees.id, fee!.id)).for('update');
    await tx.insert(orders).values({ id: randomUUID(), feeId: fee!.id, createdAt: p.now(), nextCheckAt: new Date() });
    p.advance(2 * 86_400_000);
    lapsing = p.payments.expireOverdue();
    await new Promise((r) => setTimeout(r, 100));
    // Any change to the fee row makes a waiting update look at it again, but not at the orders table.
    await tx.update(fees).set({ amountPaise: 50_000 }).where(eq(fees.id, fee!.id));
  });
  await lapsing;
  await p.payments.expireOverdue();
  expect((await p.fee(applicationId)).body.status).toBe('checking');
});
