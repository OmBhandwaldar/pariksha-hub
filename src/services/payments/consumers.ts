import { z } from 'zod';
import type { Broker } from '../../shared/broker.ts';
import type { Db, Tx } from '../../shared/db.ts';
import type { Envelope } from '../../shared/events.ts';
import { deadLetterAlert, subscribe } from '../../shared/inbox.ts';
import { REFUND_QUEUE, type Payments } from './domain.ts';

const submitted = z.object({ examId: z.uuid(), applicationId: z.uuid(), amountPaise: z.number().int(), waived: z.boolean(), payBy: z.coerce.date() });
const filed = z.object({ examId: z.uuid(), objectionId: z.uuid(), applicationId: z.uuid(), amountPaise: z.number().int(), payBy: z.coerce.date() });
const upheld = z.object({ objectionId: z.uuid() });

export const handlers = (payments: Payments): Record<string, (tx: Tx, e: Envelope) => Promise<void>> => ({
  ApplicationSubmitted: async (tx, e) => {
    const { applicationId, ...rest } = submitted.parse(e.data);
    await payments.openFee(tx, { ...rest, applicationId, purpose: 'exam_fee', referenceId: applicationId });
  },
  ObjectionFiled: async (tx, e) => {
    const { objectionId, ...rest } = filed.parse(e.data);
    await payments.openFee(tx, { ...rest, purpose: 'objection', referenceId: objectionId, waived: false });
  },
  ObjectionUpheld: (tx, e) => payments.objectionUpheld(tx, upheld.parse(e.data).objectionId),
});

export async function consumers(db: Db, broker: Broker, payments: Payments) {
  const table = handlers(payments);
  await subscribe(db, broker, { queue: 'payments.events', events: Object.keys(table), handlers: table, prefetch: 20 });
  await broker.consume({
    queue: REFUND_QUEUE, prefetch: 40, onDead: deadLetterAlert(db, REFUND_QUEUE),
    handler: (e) => payments.sendRefund(String(e.data.refundId)),
  });
}
