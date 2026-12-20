import { randomUUID } from 'node:crypto';
import { and, eq, lt, lte, notExists, sql } from 'drizzle-orm';
import { HttpError } from '../../shared/auth.ts';
import type { Db, Tx } from '../../shared/db.ts';
import { raiseAlert } from '../../shared/inbox.ts';
import { emit, enqueue } from '../../shared/outbox.ts';
import { currentTrace, log } from '../../shared/trace.ts';
import type { Gateway, Outcome } from './gateway.ts';
import { fees, orders, refunds } from './schema.ts';

export const REFUND_QUEUE = 'payments.refund';
/** One source saying "failed" is not proof. After this long, a repeated answer from it is enough. */
const FAILURE_CONFIRM_MS = 15 * 60_000;
type Source = 'charge' | 'callback' | 'status';
type Fee = typeof fees.$inferSelect;
type Order = typeof orders.$inferSelect;

export class Payments {
  #db: Db; #gateway: Gateway; #now: () => Date;
  constructor(db: Db, gateway: Gateway, now: () => Date) { this.#db = db; this.#gateway = gateway; this.#now = now; }

  async openFee(tx: Tx, fee: Pick<Fee, 'purpose' | 'referenceId' | 'examId' | 'applicationId' | 'amountPaise' | 'payBy'> & { waived: boolean }) {
    const { waived, ...values } = fee;
    await tx.insert(fees).values({ id: randomUUID(), ...values, status: waived ? 'waived' : 'due' }).onConflictDoNothing();
  }

  /**
   * Pay a fee. However often this is called, at most one order is open, and a new one is created
   * only after the previous attempt is confirmed to have failed.
   */
  async pay(feeId: string): Promise<'paid' | 'waived' | 'checking' | 'failed'> {
    const prepared = await this.#db.transaction(async (tx) => {
      const fee = await lockFee(tx, feeId);
      if (fee.status === 'paid' || fee.status === 'waived') return { done: fee.status };
      const [open] = await tx.select().from(orders).where(and(eq(orders.feeId, feeId), eq(orders.status, 'open')));
      if (open) return { fee, order: open, isNew: false };
      if (fee.status === 'expired' || this.#now() > fee.payBy) throw new HttpError(409, 'deadline_passed', 'The payment deadline has passed');
      const order = { id: randomUUID(), feeId, createdAt: this.#now(), nextCheckAt: new Date(Date.now() + 3000) };
      // Saved before the gateway is called, so a callback always finds its order.
      const [saved] = await tx.insert(orders).values(order).returning();
      return { fee, order: saved!, isNew: true };
    });
    if ('done' in prepared) return prepared.done!;

    const { fee, order, isNew } = prepared;
    try {
      if (!isNew) {
        const known = await this.#gateway.status(order.id);
        if (known === 'pending') return 'checking';
        if (known !== 'unknown') return await this.applyOutcome(known, 'status');
        // The gateway never received this order, so sending the same one again is safe.
      }
      const outcome = await this.#gateway.charge({ orderId: order.id, amountPaise: fee.amountPaise, payer: fee.applicationId });
      return await this.applyOutcome(outcome, 'charge');
    } catch (error) {
      log.warn({ orderId: order.id, err: String(error) }, 'payment result unknown; will keep checking');
      return 'checking';
    }
  }

  /** The only place an order changes state, whichever way the gateway's answer reached us. */
  async applyOutcome(outcome: Outcome, source: Source): Promise<'paid' | 'checking' | 'failed'> {
    const result = await this.#db.transaction(async (tx) => {
      const [found] = await tx.select({ feeId: orders.feeId }).from(orders).where(eq(orders.id, outcome.orderId));
      if (!found) throw new HttpError(404, 'unknown_order', 'No such order');
      const fee = await lockFee(tx, found.feeId);
      const [order] = await tx.select().from(orders).where(eq(orders.id, outcome.orderId));
      if (outcome.amountPaise !== fee.amountPaise) {
        await raiseAlert(tx, { kind: 'payment-amount', summary: `Order ${order!.id}: wrong amount from gateway`, detail: outcome, traceId: currentTrace().traceId });
        return 'mismatch' as const;
      }
      return outcome.status === 'succeeded'
        ? this.#succeeded(tx, fee, order!, outcome, source)
        : this.#failed(tx, order!, source);
    });
    // Thrown after the commit, so the alert is kept.
    if (result === 'mismatch') throw new HttpError(422, 'wrong_amount', 'Amount does not match the order');
    return result;
  }

  async #succeeded(tx: Tx, fee: Fee, order: Order, outcome: Outcome, source: Source) {
    if (order.status === 'succeeded') return 'paid' as const;
    const paidAt = outcome.paidAt ? new Date(outcome.paidAt) : this.#now();
    const counts = fee.status === 'due' && paidAt <= fee.payBy;
    const disagreement = order.failedSources.length > 0 ? `${source} says paid; ${order.failedSources.join(', ')} said failed` : order.disagreement;
    await tx.update(orders).set({ status: 'succeeded', counted: counts, paidAt, disagreement }).where(eq(orders.id, order.id));
    if (!counts) {
      await this.#refund(tx, order.id, fee.amountPaise, fee.status === 'paid' || fee.status === 'waived' ? 'duplicate_payment' : 'paid_after_deadline');
      return fee.status === 'paid' ? 'paid' as const : 'failed' as const;
    }
    await tx.update(fees).set({ status: 'paid' }).where(eq(fees.id, fee.id));
    await emit(tx, {
      type: 'PaymentConfirmed', aggregateId: fee.referenceId, aggregateVersion: 1, occurredAt: this.#now(),
      data: { purpose: fee.purpose, referenceId: fee.referenceId, applicationId: fee.applicationId, examId: fee.examId, amountPaise: fee.amountPaise, paidAt: paidAt.toISOString() },
    });
    if (fee.refundWhenPaid) await this.#refund(tx, order.id, fee.amountPaise, 'objection_upheld');
    return 'paid' as const;
  }

  async #failed(tx: Tx, order: Order, source: Source) {
    if (order.status === 'succeeded') {
      await tx.update(orders).set({ disagreement: `${source} says failed after a verified success` }).where(eq(orders.id, order.id));
      return 'paid' as const;
    }
    if (order.status === 'failed') return 'failed' as const;
    const now = this.#now();
    const firstFailedAt = order.firstFailedAt ?? now;
    const sources = [...new Set([...order.failedSources, source])];
    const confirmed = sources.length > 1 || now.getTime() - firstFailedAt.getTime() >= FAILURE_CONFIRM_MS;
    await tx.update(orders).set({ failedSources: sources, firstFailedAt, status: confirmed ? 'failed' : 'open' }).where(eq(orders.id, order.id));
    return confirmed ? 'failed' as const : 'checking' as const;
  }

  async #refund(tx: Tx, orderId: string, amountPaise: number, reason: typeof refunds.$inferInsert['reason']) {
    const [refund] = await tx.insert(refunds).values({ id: randomUUID(), orderId, amountPaise, reason, createdAt: this.#now() }).onConflictDoNothing().returning();
    if (refund) await enqueue(tx, REFUND_QUEUE, { type: 'RefundRequested', aggregateId: refund.id, occurredAt: this.#now(), data: { refundId: refund.id } });
  }

  /** An upheld objection gets its fee back, now or as soon as its payment is confirmed. */
  async objectionUpheld(tx: Tx, objectionId: string) {
    const [found] = await tx.select({ id: fees.id }).from(fees).where(and(eq(fees.purpose, 'objection'), eq(fees.referenceId, objectionId)));
    // The fee event is still on its way: the retry will find it.
    if (!found) throw new Error(`no fee yet for objection ${objectionId}`);
    const fee = await lockFee(tx, found.id);
    await tx.update(fees).set({ refundWhenPaid: true }).where(eq(fees.id, fee.id));
    const [paid] = await tx.select().from(orders).where(and(eq(orders.feeId, fee.id), eq(orders.counted, true)));
    if (paid) await this.#refund(tx, paid.id, fee.amountPaise, 'objection_upheld');
  }

  /** Safe to run any number of times: the refund ID is the gateway's idempotency key. */
  async sendRefund(refundId: string) {
    const [refund] = await this.#db.select().from(refunds).where(eq(refunds.id, refundId));
    if (!refund || refund.status === 'done') return;
    await this.#gateway.refund({ key: refund.id, orderId: refund.orderId, amountPaise: refund.amountPaise });
    await this.#db.transaction(async (tx) => {
      const [done] = await tx.update(refunds).set({ status: 'done', doneAt: this.#now() })
        .where(and(eq(refunds.id, refundId), eq(refunds.status, 'pending'))).returning();
      if (!done) return;
      const [source] = await tx.select({ fee: fees }).from(orders).innerJoin(fees, eq(fees.id, orders.feeId)).where(eq(orders.id, refund.orderId));
      await emit(tx, {
        type: 'RefundCompleted', aggregateId: refund.id, occurredAt: this.#now(),
        data: { purpose: source!.fee.purpose, referenceId: source!.fee.referenceId, applicationId: source!.fee.applicationId, examId: source!.fee.examId, amountPaise: refund.amountPaise, reason: refund.reason },
      });
    });
  }

  /** Ask the gateway about orders we are unsure of, less often each time. */
  async checkOpenOrders(limit = 50) {
    const due = await this.#db.select().from(orders).where(and(eq(orders.status, 'open'), lte(orders.nextCheckAt, new Date()))).limit(limit);
    await Promise.all(due.map(async (order) => {
      const wait = Math.min(3000 * 2 ** order.checks, 10 * 60_000);
      await this.#db.update(orders).set({ checks: order.checks + 1, nextCheckAt: new Date(Date.now() + wait) }).where(eq(orders.id, order.id));
      try {
        const answer = await this.#gateway.status(order.id);
        if (answer !== 'pending' && answer !== 'unknown') await this.applyOutcome(answer, 'status');
      } catch (error) { log.warn({ orderId: order.id, err: String(error) }, 'status check failed'); }
    }));
  }

  /** Unpaid fees lapse at the deadline, except while an order is still unclear. */
  async expireOverdue() {
    await this.#db.transaction(async (tx) => {
      // Locked first, then checked for open orders in a second statement. A fee being paid right now is skipped until next time.
      const overdue = await tx.select({ id: fees.id }).from(fees).where(and(eq(fees.status, 'due'), lt(fees.payBy, this.#now()))).for('update', { skipLocked: true });
      if (overdue.length === 0) return;
      const expired = await tx.update(fees).set({ status: 'expired' }).where(and(
        sql`${fees.id} = any(${sql.param(overdue.map((f) => f.id))}::uuid[])`,
        notExists(tx.select({ one: sql`1` }).from(orders).where(and(eq(orders.feeId, fees.id), eq(orders.status, 'open')))),
      )).returning();
      await emit(tx, ...expired.map((fee) => ({
        type: 'FeeExpired', aggregateId: fee.referenceId, occurredAt: this.#now(),
        data: { purpose: fee.purpose, referenceId: fee.referenceId, applicationId: fee.applicationId },
      })));
    });
  }
}

async function lockFee(tx: Tx, feeId: string): Promise<Fee> {
  const [fee] = await tx.select().from(fees).where(eq(fees.id, feeId)).for('update');
  if (!fee) throw new HttpError(404, 'not_found', 'Not found');
  return fee;
}
