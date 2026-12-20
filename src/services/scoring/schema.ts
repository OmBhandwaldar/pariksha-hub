import { bigint, boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { Change, KeyItem } from './marks.ts';

export * from '../../shared/base-schema.ts';
const at = (name: string) => timestamp(name, { withTimezone: true });

/** Who should sit which shift, built from events. */
export const takers = pgTable('takers', {
  applicationId: uuid('application_id').primaryKey(),
  examId: uuid('exam_id').notNull(),
  number: bigint({ mode: 'number' }),
  shift: integer(),
  seatVersion: integer('seat_version').notNull().default(0),
}, (t) => [uniqueIndex('taker_number').on(t.examId, t.number), index('takers_exam').on(t.examId)]);

/** The newest record by the time it was written down at the centre, not by when it reached us. */
export const attendance = pgTable('attendance', {
  applicationId: uuid('application_id').primaryKey(),
  examId: uuid('exam_id').notNull(),
  present: boolean().notNull(),
  recordedAt: at('recorded_at').notNull(),
}, (t) => [index('attendance_exam').on(t.examId)]);

export const batches = pgTable('batches', {
  id: uuid().primaryKey(),
  examId: uuid('exam_id').notNull(),
  hub: text().notNull(),
  name: text().notNull(),
  createdAt: at('created_at').notNull(),
}, (t) => [unique('batch_name').on(t.examId, t.hub, t.name)]);

/** What the hub says is in the batch. Anything not yet received is what it must still send. */
export const batchItems = pgTable('batch_items', {
  batchId: uuid('batch_id').notNull().references(() => batches.id),
  serial: text().notNull(),
  sha256: text().notNull(),
  received: boolean().notNull().default(false),
}, (t) => [primaryKey({ columns: [t.batchId, t.serial] })]);

export const sheets = pgTable('sheets', {
  id: uuid().primaryKey(),
  examId: uuid('exam_id').notNull(),
  /** Printed on the paper: one per physical sheet, however many times it is scanned. */
  serial: text().notNull(),
  sha256: text().notNull(),
  objectKey: text('object_key').notNull(),
  status: text({ enum: ['uploaded', 'awaiting_attendance', 'accepted', 'marked_absent', 'in_review', 'rejected'] }).notNull().default('uploaded'),
  applicationId: uuid('application_id'),
  shift: integer(),
  answers: text(),
  readBy: text('read_by'),
  uploadedAt: at('uploaded_at').notNull(),
}, (t) => [
  unique('one_row_per_physical_sheet').on(t.examId, t.serial),
  uniqueIndex('one_sheet_per_candidate').on(t.applicationId).where(sql`status in ('awaiting_attendance', 'accepted', 'marked_absent')`),
  index('sheets_exam').on(t.examId, t.status),
]);

export const REVIEW_REASONS = ['corrupt', 'unreadable', 'unknown_roll', 'wrong_shift', 'second_sheet', 'different_image', 'marked_absent'] as const;
export const reviews = pgTable('reviews', {
  id: uuid().primaryKey(),
  examId: uuid('exam_id').notNull(),
  sheetId: uuid('sheet_id').notNull().references(() => sheets.id),
  reason: text({ enum: REVIEW_REASONS }).notNull(),
  imageKey: text('image_key').notNull(),
  imageSha: text('image_sha').notNull(),
  status: text({ enum: ['open', 'resolved'] }).notNull().default('open'),
  resolution: text(),
  resolvedBy: text('resolved_by'),
  openedAt: at('opened_at').notNull(),
  resolvedAt: at('resolved_at'),
}, (t) => [
  uniqueIndex('one_open_review').on(t.sheetId, t.reason, t.imageSha).where(sql`status = 'open'`),
  index('reviews_exam').on(t.examId, t.status),
]);

/** One release is one key for every shift, so a key can never reach two shifts and miss the third. */
export const releases = pgTable('key_releases', {
  id: uuid().primaryKey(),
  examId: uuid('exam_id').notNull(),
  number: integer().notNull(),
  kind: text({ enum: ['provisional', 'final'] }).notNull(),
  shifts: jsonb().$type<Record<string, KeyItem[]>>().notNull(),
  reason: text().notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: at('created_at').notNull(),
  /** The release whose marks this one is explained against. */
  previousId: uuid('previous_id'),
  status: text({ enum: ['scoring', 'complete', 'superseded'] }).notNull().default('scoring'),
  completions: integer().notNull().default(0),
}, (t) => [unique('release_number').on(t.examId, t.number)]);

export const scores = pgTable('scores', {
  sheetId: uuid('sheet_id').notNull().references(() => sheets.id),
  releaseId: uuid('release_id').notNull().references(() => releases.id),
  applicationId: uuid('application_id').notNull(),
  shift: integer().notNull(),
  quarters: integer().notNull(),
  wrong: integer().notNull(),
  /** Taken back because the sheet is no longer accepted. */
  voided: boolean().notNull().default(false),
  changes: jsonb().$type<Change[]>().notNull(),
}, (t) => [primaryKey({ name: 'one_score_per_sheet_and_key', columns: [t.sheetId, t.releaseId] }), index('scores_release').on(t.releaseId)]);

export const objectionWindows = pgTable('objection_windows', {
  examId: uuid('exam_id').primaryKey(),
  closesAt: at('closes_at').notNull(),
});

/** One per candidate per question. Payment and decision are separate facts, because either can arrive first. */
export const objections = pgTable('objections', {
  id: uuid().primaryKey(),
  examId: uuid('exam_id').notNull(),
  applicationId: uuid('application_id').notNull(),
  shift: integer().notNull(),
  question: integer().notNull(),
  claim: text().notNull(),
  payment: text({ enum: ['awaiting', 'paid', 'lapsed'] }).notNull().default('awaiting'),
  decision: text({ enum: ['upheld', 'rejected'] }),
  decisionReason: text('decision_reason'),
  refunded: boolean().notNull().default(false),
  filedAt: at('filed_at').notNull(),
}, (t) => [unique('one_objection_per_question').on(t.applicationId, t.question), index('objections_question').on(t.examId, t.shift, t.question)]);

/** A present candidate whose sheet cannot be found. Two people must agree before results go ahead without them. */
export const exclusions = pgTable('exclusions', {
  applicationId: uuid('application_id').primaryKey(),
  examId: uuid('exam_id').notNull(),
  reason: text().notNull(),
  proposedBy: text('proposed_by').notNull(),
  approvedBy: text('approved_by'),
}, (t) => [index('exclusions_exam').on(t.examId)]);
