import { auditLog } from './base-schema.ts';
import type { Tx } from './db.ts';
import { currentTrace } from './trace.ts';

/** Record a staff action, in the same transaction as the action itself. */
export const audit = (tx: Tx, at: Date, entry: { actor: string; action: string; target: string; reason?: string; detail?: unknown }) =>
  tx.insert(auditLog).values({ at, ...entry, traceId: currentTrace().traceId });
