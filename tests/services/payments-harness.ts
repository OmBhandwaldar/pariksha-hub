import { routes } from '../../src/services/payments/api.ts';
import { handlers } from '../../src/services/payments/consumers.ts';
import { Payments } from '../../src/services/payments/domain.ts';
import type { Gateway, Outcome } from '../../src/services/payments/gateway.ts';
import { config } from '../../src/shared/config.ts';
import { sign } from '../../src/shared/signature.ts';
import { startHarness } from './harness.ts';

/** Stands in for the gateway only: an outside system. It moves money once per order and once per refund key. */
export class FakeGateway implements Gateway {
  timesOut = false;
  declines = false;
  statusSays: 'truth' | 'failed' | 'pending' = 'truth';
  charges: { orderId: string; amountPaise: number }[] = [];
  refunds = new Map<string, string>();
  #orders = new Map<string, Outcome>();
  async charge(order: { orderId: string; amountPaise: number }) {
    if (!this.#orders.has(order.orderId)) {
      this.#orders.set(order.orderId, { orderId: order.orderId, amountPaise: order.amountPaise, status: this.declines ? 'failed' : 'succeeded' });
      if (!this.declines) this.charges.push(order);
    }
    if (this.timesOut) throw new Error('timeout');
    return this.#orders.get(order.orderId)!;
  }
  async status(orderId: string) {
    if (this.statusSays === 'pending') return 'pending' as const;
    const order = this.#orders.get(orderId);
    if (!order) return 'unknown' as const;
    return this.statusSays === 'failed' ? { ...order, status: 'failed' as const } : order;
  }
  async refund(r: { key: string; orderId: string }) {
    const isNew = !this.refunds.has(r.key);
    this.refunds.set(r.key, r.orderId);
    if (isNew && this.timesOut) throw new Error('timeout');
  }
}

export async function startPayments() {
  const gateway = new FakeGateway();
  let payments!: Payments;
  const h = await startHarness('payments', (db, now) => {
    payments = new Payments(db, gateway, now);
    return { routes: (app) => routes(app, db, payments), handlers: handlers(payments) };
  });
  const candidate = (applicationId: string) => ({ subject: applicationId, role: 'candidate' as const });
  const examId = '00000000-0000-4000-8000-000000000001';
  const payBy = () => new Date(h.now().getTime() + 86_400_000).toISOString();
  return {
    ...h, gateway, payments, candidate,
    applicationSubmitted: (d: { applicationId: string; amountPaise: number; waived?: boolean }, times = 1) =>
      h.deliver('ApplicationSubmitted', { examId, waived: false, payBy: payBy(), ...d }, { times }),
    objectionFiled: (d: { objectionId: string; applicationId: string }) =>
      h.deliver('ObjectionFiled', { examId, amountPaise: 10_000, payBy: payBy(), ...d }),
    pay: (id: string, purpose = 'exam_fee', by = id) => h.request('POST', `/fees/${purpose}/${id}/pay`, { as: candidate(by) }),
    fee: (id: string, purpose = 'exam_fee', by = id) => h.request('GET', `/fees/${purpose}/${id}`, { as: candidate(by) }),
    callback(outcome: Outcome, secret = config.gatewaySecret) {
      const body = JSON.stringify(outcome);
      const timestamp = '1800000000';
      return h.request('POST', '/gateway/callback', { body, headers: { 'x-timestamp': timestamp, 'x-signature': sign(secret, timestamp, body) } });
    },
    announced: async (type: string, aggregateId: string) => (await h.published(type)).filter((e) => e.aggregateId === aggregateId),
    /** Runs each queued refund job several times, as redelivery would. */
    async runRefunds(times = 3) {
      for (const job of await h.published('payments.refund'))
        for (let i = 0; i < times; i++) await payments.sendRefund(String(job.data.refundId)).catch(() => {});
    },
  };
}
export type PaymentsHarness = Awaited<ReturnType<typeof startPayments>>;
