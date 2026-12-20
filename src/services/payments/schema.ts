import { boolean, index, integer, pgTable, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export * from '../../shared/base-schema.ts';
const at = (name: string) => timestamp(name, { withTimezone: true });

/** Something owed: one exam fee per application, one fee per objection. */
export const fees = pgTable('fees', {
  id: uuid().primaryKey(),
  purpose: text({ enum: ['exam_fee', 'objection'] }).notNull(),
  /** Application ID or objection ID. */
  referenceId: uuid('reference_id').notNull(),
  examId: uuid('exam_id').notNull(),
  applicationId: uuid('application_id').notNull(),
  amountPaise: integer('amount_paise').notNull(),
  status: text({ enum: ['due', 'paid', 'waived', 'expired'] }).notNull(),
  payBy: at('pay_by').notNull(),
  /** The fee was found refundable before its payment was confirmed. */
  refundWhenPaid: boolean('refund_when_paid').notNull().default(false),
}, (t) => [unique('one_fee_per_reference').on(t.purpose, t.referenceId), index('fees_exam').on(t.examId)]);

/** One attempt to pay a fee. */
export const orders = pgTable('orders', {
  id: uuid().primaryKey(),
  feeId: uuid('fee_id').notNull().references(() => fees.id),
  status: text({ enum: ['open', 'succeeded', 'failed'] }).notNull().default('open'),
  /** True for the one success that settles the fee. A second success is a duplicate and is refunded. */
  counted: boolean().notNull().default(false),
  createdAt: at('created_at').notNull(),
  paidAt: at('paid_at'),
  /** Failure must be confirmed by a second source before another attempt is allowed. */
  failedSources: text('failed_sources').array().notNull().default(sql`'{}'`),
  firstFailedAt: at('first_failed_at'),
  /** Callback and status query disagreed; Finance reviews these. */
  disagreement: text(),
  nextCheckAt: at('next_check_at').notNull(),
  checks: integer().notNull().default(0),
}, (t) => [
  uniqueIndex('one_open_order_per_fee').on(t.feeId).where(sql`status = 'open'`),
  uniqueIndex('one_counted_payment_per_fee').on(t.feeId).where(sql`counted`),
  index('orders_to_check').on(t.nextCheckAt).where(sql`status = 'open'`),
]);

/** The refund ID is also the key sent to the gateway, so every retry is the same refund. */
export const refunds = pgTable('refunds', {
  id: uuid().primaryKey(),
  orderId: uuid('order_id').notNull().references(() => orders.id).unique('one_refund_per_order'),
  amountPaise: integer('amount_paise').notNull(),
  reason: text({ enum: ['duplicate_payment', 'objection_upheld', 'paid_after_deadline'] }).notNull(),
  status: text({ enum: ['pending', 'done'] }).notNull().default('pending'),
  createdAt: at('created_at').notNull(),
  doneAt: at('done_at'),
});
