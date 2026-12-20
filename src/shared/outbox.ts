import { asc, inArray, isNull } from 'drizzle-orm';
import { outbox } from './base-schema.ts';
import type { Broker } from './broker.ts';
import type { Db, Tx } from './db.ts';
import { toEnvelope, type NewMessage } from './events.ts';
import { log } from './trace.ts';

const INSERT_CHUNK = 1000;

async function save(tx: Tx, kind: 'event' | 'job', rows: { destination: string; message: NewMessage }[]) {
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    await tx.insert(outbox).values(rows.slice(i, i + INSERT_CHUNK).map(({ destination, message }) => {
      const envelope = toEnvelope(message);
      return { id: envelope.id, kind, destination, traceId: envelope.traceId, envelope };
    }));
  }
}

/** Announce something that happened. Must run in the transaction that made it happen. */
export const emit = (tx: Tx, ...messages: NewMessage[]) =>
  save(tx, 'event', messages.map((message) => ({ destination: message.type, message })));

/** Queue work for a worker, in the same transaction as the state that needs it. */
export const enqueue = (tx: Tx, queue: string, ...messages: NewMessage[]) =>
  save(tx, 'job', messages.map((message) => ({ destination: queue, message })));

/**
 * Publish one batch. Rows are marked only after the broker confirms them, so a crash in between
 * republishes them: at-least-once delivery, made safe by the inbox.
 * SKIP LOCKED lets several copies of a service relay side by side.
 */
export async function relayOnce(db: Db, broker: Broker, limit = 500): Promise<number> {
  return db.transaction(async (tx) => {
    const rows = await tx.select().from(outbox).where(isNull(outbox.publishedAt))
      .orderBy(asc(outbox.seq)).limit(limit).for('update', { skipLocked: true });
    if (rows.length === 0) return 0;
    await broker.publishAll(rows.map((r) => ({ kind: r.kind, destination: r.destination, envelope: r.envelope })));
    await tx.update(outbox).set({ publishedAt: new Date() }).where(inArray(outbox.seq, rows.map((r) => r.seq)));
    return rows.length;
  });
}

/** Run the relay until stopped. If the broker or database is down, work waits in the outbox. */
export function startRelay(db: Db, broker: Broker) {
  let running = true;
  const done = (async () => {
    while (running) {
      let count = 0;
      try {
        count = await relayOnce(db, broker);
      } catch (error) {
        log.warn({ err: String(error) }, 'outbox relay waiting');
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (count === 0) await new Promise((r) => setTimeout(r, 100));
    }
  })();
  return async () => { running = false; await done; };
}
