import { bigserial, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { Envelope } from './events.ts';

/** Tables every service has in its own database. */

/** Events and jobs, written in the same transaction as the state they describe. Rows are kept as history. */
export const outbox = pgTable('outbox', {
  seq: bigserial({ mode: 'number' }).primaryKey(),
  id: uuid().notNull().unique(),
  kind: text({ enum: ['event', 'job'] }).notNull(),
  /** Event type, or the job queue name. */
  destination: text().notNull(),
  traceId: text('trace_id').notNull(),
  envelope: jsonb().$type<Envelope>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
}, (t) => [
  index('outbox_unpublished').on(t.seq).where(sql`published_at is null`),
  index('outbox_trace').on(t.traceId),
]);

/** Message IDs already handled, written in the same transaction as their effect. */
export const inbox = pgTable('inbox', {
  consumer: text().notNull(),
  messageId: uuid('message_id').notNull(),
  type: text().notNull(),
  traceId: text('trace_id').notNull(),
  handledAt: timestamp('handled_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.consumer, t.messageId] }), index('inbox_trace').on(t.traceId)]);

/** Append-only: migrate.ts gives the service's database user no right to update or delete it. */
export const auditLog = pgTable('audit_log', {
  seq: bigserial({ mode: 'number' }).primaryKey(),
  at: timestamp({ withTimezone: true }).notNull(),
  actor: text().notNull(),
  action: text().notNull(),
  target: text().notNull(),
  reason: text(),
  detail: jsonb(),
  traceId: text('trace_id').notNull(),
});

/** Things a person must look at, such as a message that kept failing. */
export const staffAlerts = pgTable('staff_alerts', {
  id: uuid().primaryKey(),
  kind: text().notNull(),
  summary: text().notNull(),
  detail: jsonb(),
  attempts: integer().notNull().default(0),
  traceId: text('trace_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
