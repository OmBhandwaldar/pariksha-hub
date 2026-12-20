import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { outbox } from './base-schema.ts';
import type { Broker } from './broker.ts';
import type { Db } from './db.ts';
import { deadLetterAlert } from './inbox.ts';
import { log } from './trace.ts';

const CHUNK = 500;
export const historyRequest = z.object({ examId: z.string().optional(), queues: z.array(z.object({ queue: z.string(), events: z.array(z.string()) })) });

/** Sends this service's stored events again, unchanged and oldest first, to the queue that asked and to nobody else. */
export async function sendHistory(db: Db, broker: Broker, { examId, queues }: z.infer<typeof historyRequest>) {
  let sent = 0;
  for (const { queue, events } of queues)
    for (let after = 0; ;) {
      const rows = await db.select({ seq: outbox.seq, envelope: outbox.envelope }).from(outbox)
        .where(and(eq(outbox.kind, 'event'), inArray(outbox.destination, events), gt(outbox.seq, after), examId ? sql`${outbox.envelope}->'data'->>'examId' = ${examId}` : undefined))
        .orderBy(asc(outbox.seq)).limit(CHUNK);
      if (rows.length === 0) break;
      await broker.publishAll(rows.map((r) => ({ kind: 'job', destination: queue, envelope: r.envelope })));
      sent += rows.length;
      after = rows.at(-1)!.seq;
    }
  return sent;
}

/** Every service answers. One with nothing to add sends nothing. If it is interrupted, it starts again; repeats are harmless. */
export const answerHistoryRequests = (service: string, { db, broker }: { db: Db; broker: Broker }) => broker.consume({
  queue: `${service}.history`, events: ['HistoryRequested'], prefetch: 1, onDead: deadLetterAlert(db, `${service}.history`),
  handler: async (e) => { log.info({ sent: await sendHistory(db, broker, historyRequest.parse(e.data)) }, 'history sent again'); },
});
