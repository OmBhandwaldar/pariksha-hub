import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { currentTrace } from './trace.ts';

export const envelopeSchema = z.object({
  id: z.uuid(),
  type: z.string(),
  version: z.number().int().positive(),
  occurredAt: z.string(),
  traceId: z.string(),
  causationId: z.string().nullable(),
  aggregateId: z.string(),
  aggregateVersion: z.number().int().nonnegative(),
  data: z.record(z.string(), z.unknown()),
});
export type Envelope = z.infer<typeof envelopeSchema>;

/** A message that can never succeed. It skips the retries and goes straight to the dead-letter queue. */
export class PermanentError extends Error {}

export type NewMessage = {
  type: string;
  version?: number;
  aggregateId: string;
  aggregateVersion?: number;
  occurredAt: Date;
  data: Record<string, unknown>;
};

export function toEnvelope(message: NewMessage): Envelope {
  const trace = currentTrace();
  return {
    id: randomUUID(),
    type: message.type,
    version: message.version ?? 1,
    occurredAt: message.occurredAt.toISOString(),
    traceId: trace.traceId,
    causationId: trace.causationId,
    aggregateId: message.aggregateId,
    aggregateVersion: message.aggregateVersion ?? 0,
    data: message.data,
  };
}
