import { index, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

export * from '../../shared/base-schema.ts';

/** Where each candidate's admit card is. Versions only go up, so events can arrive in any order. */
export const cardStatus = pgTable('card_status', {
  applicationId: text('application_id').primaryKey(),
  examId: text('exam_id').notNull(),
  seatVersion: integer('seat_version').notNull().default(0),
  queuedVersion: integer('queued_version').notNull().default(0),
  readyVersion: integer('ready_version').notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('card_status_exam').on(t.examId)]);

/** Every card ever issued. Validity is worked out on each check, never stored. */
export const issuedCards = pgTable('issued_cards', {
  token: text().primaryKey(),
  applicationId: text('application_id').notNull(),
  version: integer().notNull(),
  seatVersion: integer('seat_version').notNull(),
  objectKey: text('object_key').notNull(),
}, (t) => [index('issued_cards_application').on(t.applicationId, t.version)]);
