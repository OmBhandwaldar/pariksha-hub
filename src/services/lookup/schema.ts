import { index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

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

export const resultPeople = pgTable('result_people', {
  applicationId: text('application_id').primaryKey(),
  examId: text('exam_id').notNull(),
  number: integer().notNull(),
  dob: text().notNull(),
}, (t) => [uniqueIndex('result_people_number').on(t.examId, t.number)]);

/** A published result, or one waiting behind its publication time. Held is final for that revision. */
export const resultRevisions = pgTable('result_revisions', {
  revisionId: text('revision_id').primaryKey(),
  examId: text('exam_id').notNull(),
  number: integer(),
  publishAt: timestamp('publish_at', { withTimezone: true }),
  reason: text(),
  count: integer(),
  checksum: text(),
  keyRelease: integer('key_release'),
  normalisationVersion: integer('normalisation_version'),
  parameters: jsonb(),
  state: text({ enum: ['loading', 'loaded', 'held'] }).notNull().default('loading'),
}, (t) => [index('result_revisions_exam').on(t.examId)]);

export const resultRows = pgTable('result_rows', {
  revisionId: text('revision_id').notNull(),
  applicationId: text('application_id').notNull(),
  rank: integer().notNull(),
  marks: text().notNull(),
  post: text(),
  postTitle: text('post_title'),
  department: text(),
  score: jsonb().$type<{ sheetKey: string; shift: number; quarters: number; correct: number; wrong: number; blank: number; dropped: number; previousQuarters: number | null; changes: unknown[] }>().notNull(),
  selectionCode: text('selection_code').unique(),
}, (t) => [primaryKey({ columns: [t.revisionId, t.applicationId] })]);
