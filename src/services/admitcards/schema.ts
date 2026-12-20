import { boolean, index, integer, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export * from '../../shared/base-schema.ts';
const at = (name: string) => timestamp(name, { withTimezone: true });

/** Once generation has started, any later seat or photo change makes a new card straight away. */
export const cardExams = pgTable('card_exams', { examId: uuid('exam_id').primaryKey(), started: boolean().notNull().default(false) });

/** What is printed on a candidate's card, built from events that may arrive in any order. */
export const holders = pgTable('holders', {
  applicationId: uuid('application_id').primaryKey(),
  examId: uuid('exam_id').notNull(),
  applicationNo: text('application_no'),
  name: text(),
  photoKey: text('photo_key'),
  photoVersion: integer('photo_version').notNull().default(0),
  centre: text(),
  centreName: text('centre_name'),
  district: text(),
  shift: integer(),
  seatVersion: integer('seat_version').notNull().default(0),
  lastCardVersion: integer('last_card_version').notNull().default(0),
}, (t) => [index('holders_exam').on(t.examId)]);

export const cards = pgTable('cards', {
  applicationId: uuid('application_id').notNull().references(() => holders.applicationId),
  version: integer().notNull(),
  examId: uuid('exam_id').notNull(),
  seatVersion: integer('seat_version').notNull(),
  photoVersion: integer('photo_version').notNull(),
  /** dropped: overtaken by a newer version before it was made. */
  status: text({ enum: ['queued', 'ready', 'replaced', 'dropped'] }).notNull(),
  token: text().unique(),
  objectKey: text('object_key'),
  queuedAt: at('queued_at').notNull(),
  readyAt: at('ready_at'),
}, (t) => [
  primaryKey({ columns: [t.applicationId, t.version] }),
  uniqueIndex('one_ready_card').on(t.applicationId).where(sql`status = 'ready'`),
  uniqueIndex('one_queued_card').on(t.applicationId).where(sql`status = 'queued'`),
  index('cards_exam').on(t.examId, t.status),
]);
