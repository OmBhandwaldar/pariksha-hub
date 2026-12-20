import { index, integer, jsonb, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export * from '../../shared/base-schema.ts';
const at = (name: string) => timestamp(name, { withTimezone: true });

export const contacts = pgTable('contacts', {
  applicationId: uuid('application_id').primaryKey(),
  examId: uuid('exam_id').notNull(),
  applicationNo: text('application_no').notNull(),
  phone: text().notNull(),
}, (t) => [index('contacts_exam').on(t.examId, t.applicationId)]);

/** Something one candidate must be told once. The key says what it is about, so a repeated event adds nothing. */
export const notifications = pgTable('notifications', {
  id: uuid().primaryKey(),
  examId: uuid('exam_id').notNull(),
  applicationId: uuid('application_id').notNull(),
  kind: text({ enum: ['seat_changed', 'result', 'result_corrected', 'refund'] }).notNull(),
  key: text().notNull().unique(),
  text: text().notNull(),
  status: text({ enum: ['pending', 'delivered', 'helpdesk', 'told_by_helpdesk'] }).notNull().default('pending'),
  createdAt: at('created_at').notNull(),
  deliveredAt: at('delivered_at'),
}, (t) => [index('notifications_exam').on(t.examId, t.kind, t.status), index('notifications_person').on(t.applicationId)]);

/**
 * One try on one channel. The unique rule is what stops a second message on the same channel.
 * sending: saved before the vendor is called. If we crash there we cannot know whether it went, so it is never sent again.
 */
export const deliveries = pgTable('deliveries', {
  id: uuid().primaryKey(),
  notificationId: uuid('notification_id').notNull().references(() => notifications.id),
  channel: text({ enum: ['sms', 'whatsapp'] }).notNull(),
  status: text({ enum: ['queued', 'sending', 'sent', 'delivered', 'no_receipt', 'refused', 'not_needed'] }).notNull().default('queued'),
  sentAt: at('sent_at'),
  /** Real time, so moving the demo clock forward cannot declare a receipt missing before it had a chance to arrive. */
  sentRealAt: at('sent_real_at'),
}, (t) => [
  unique('one_delivery_per_channel').on(t.notificationId, t.channel),
  index('deliveries_waiting').on(t.sentAt).where(sql`status in ('sending', 'sent')`),
]);

/** Progress of telling a whole exam about a result. A restarted run carries on from the cursor. */
export const broadcasts = pgTable('broadcasts', {
  examId: uuid('exam_id').primaryKey(),
  text: text().notNull(),
  total: integer().notNull(),
  done: integer().notNull().default(0),
  cursor: uuid(),
});

export const departmentAlerts = pgTable('department_alerts', {
  id: uuid().primaryKey(),
  examId: uuid('exam_id').notNull(),
  department: text().notNull(),
  revision: integer().notNull(),
  body: jsonb().$type<Record<string, unknown>>().notNull(),
  status: text({ enum: ['waiting', 'delivered'] }).notNull().default('waiting'),
  attempts: integer().notNull().default(0),
  nextAttemptAt: at('next_attempt_at').notNull(),
  lastError: text('last_error'),
  createdAt: at('created_at').notNull(),
  deliveredAt: at('delivered_at'),
}, (t) => [unique('one_alert_per_revision').on(t.examId, t.department, t.revision), index('alerts_due').on(t.nextAttemptAt).where(sql`status = 'waiting'`)]);
