import { randomUUID } from 'node:crypto';
import { inbox, staffAlerts } from './base-schema.ts';
import type { Broker, ConsumeOptions } from './broker.ts';
import type { Db, Tx } from './db.ts';
import type { Envelope } from './events.ts';

/** Runs the handler at most once per message: its effect and the message ID commit together. */
export async function handleOnce(db: Db, consumer: string, envelope: Envelope, handler: (tx: Tx) => Promise<void>) {
  return db.transaction(async (tx) => {
    const fresh = await tx.insert(inbox)
      .values({ consumer, messageId: envelope.id, type: envelope.type, traceId: envelope.traceId })
      .onConflictDoNothing().returning({ id: inbox.messageId });
    if (fresh.length === 0) return false;
    await handler(tx);
    return true;
  });
}

/** Tell staff about something a person must look at. */
export const raiseAlert = (tx: Tx | Db, alert: { kind: string; summary: string; detail?: unknown; attempts?: number; traceId: string }) =>
  tx.insert(staffAlerts).values({ id: randomUUID(), ...alert });

type SubscribeOptions = Omit<ConsumeOptions, 'handler' | 'onDead'> & {
  handlers: Record<string, (tx: Tx, envelope: Envelope) => Promise<void>>;
};

/** Standard consumer: exactly-once effects, and a staff alert when a message is given up on. */
export function subscribe(db: Db, broker: Broker, { handlers, ...options }: SubscribeOptions) {
  return broker.consume({
    ...options,
    handler: async (envelope) => {
      const handler = handlers[envelope.type];
      if (handler) await handleOnce(db, options.queue, envelope, (tx) => handler(tx, envelope));
    },
    onDead: deadLetterAlert(db, options.queue),
  });
}

export const deadLetterAlert = (db: Db, queue: string) =>
  async (envelope: Envelope | null, error: string, attempts: number) => {
    await raiseAlert(db, {
      kind: 'dead-letter', summary: `${queue}: ${error}`.slice(0, 500), attempts,
      detail: envelope, traceId: envelope?.traceId ?? 'unknown',
    });
  };
