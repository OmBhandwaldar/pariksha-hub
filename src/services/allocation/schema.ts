import { bigint, boolean, index, integer, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export * from '../../shared/base-schema.ts';
const at = (name: string) => timestamp(name, { withTimezone: true });

export const centres = pgTable('centres', {
  examId: uuid('exam_id').notNull(),
  code: text().notNull(),
  name: text().notNull(),
  district: text().notNull(),
}, (t) => [primaryKey({ columns: [t.examId, t.code] })]);

/**
 * One row per real seat. A row holds at most one candidate, so a centre cannot be overfilled,
 * and a candidate can appear in at most one row, so nobody holds two seats.
 */
export const seats = pgTable('seats', {
  examId: uuid('exam_id').notNull(),
  centre: text().notNull(),
  shift: integer().notNull(),
  seatNo: integer('seat_no').notNull(),
  kind: text({ enum: ['upper', 'ground', 'scribe'] }).notNull(),
  /** The centre no longer has this seat. */
  lost: boolean().notNull().default(false),
  applicationId: uuid('application_id'),
}, (t) => [
  primaryKey({ columns: [t.examId, t.centre, t.shift, t.seatNo] }),
  uniqueIndex('one_seat_per_candidate').on(t.applicationId).where(sql`application_id is not null`),
]);

export const candidates = pgTable('candidates', {
  applicationId: uuid('application_id').primaryKey(),
  examId: uuid('exam_id').notNull(),
  number: bigint({ mode: 'number' }).notNull(),
  need: text({ enum: ['none', 'ground_floor', 'scribe'] }).notNull(),
  districts: text().array().notNull(),
  submittedAt: at('submitted_at').notNull(),
  status: text({ enum: ['waiting', 'seated', 'needs_placement'] }).notNull().default('waiting'),
  centre: text(),
  shift: integer(),
  /** Goes up each time the centre or shift changes. An admit card belongs to one version. */
  seatVersion: integer('seat_version').notNull().default(0),
  outsidePreference: boolean('outside_preference').notNull().default(false),
}, (t) => [index('candidates_exam').on(t.examId, t.status)]);

export const runs = pgTable('allocation_runs', {
  id: uuid().primaryKey(),
  examId: uuid('exam_id').notNull(),
  seed: integer().notNull(),
  status: text({ enum: ['queued', 'done'] }).notNull().default('queued'),
  /** Fingerprints of the saved input and of the result, to prove a rerun is identical. */
  inputKey: text('input_key'),
  inputChecksum: text('input_checksum'),
  resultChecksum: text('result_checksum'),
  placed: integer(),
  unplaced: integer(),
  createdAt: at('created_at').notNull(),
  finishedAt: at('finished_at'),
});
