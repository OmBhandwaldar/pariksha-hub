import { bigint, bigserial, boolean, date, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import type { Parameters } from './merit.ts';

export * from '../../shared/base-schema.ts';
const at = (name: string) => timestamp(name, { withTimezone: true });

export const people = pgTable('people', {
  applicationId: uuid('application_id').primaryKey(),
  examId: uuid('exam_id').notNull(),
  number: bigint({ mode: 'number' }).notNull(),
  dob: date().notNull(),
  posts: text().array().notNull(),
}, (t) => [index('people_exam').on(t.examId)]);

export const posts = pgTable('posts', {
  examId: uuid('exam_id').notNull(),
  code: text().notNull(),
  title: text().notNull(),
  department: text().notNull(),
  vacancies: integer().notNull(),
}, (t) => [primaryKey({ columns: [t.examId, t.code] })]);

export type ScoreData = { sheetId: string; sheetKey: string; shift: number; quarters: number; wrong: number; correct: number; blank: number; dropped: number; previousQuarters: number | null; changes: unknown[] };
/** Every score ever announced to us, and every one taken back. Never edited: merit lists are rebuilt from it. */
export const scoreLog = pgTable('score_log', {
  seq: bigserial({ mode: 'number' }).primaryKey(),
  releaseId: uuid('release_id').notNull(),
  applicationId: uuid('application_id').notNull(),
  occurredAt: at('occurred_at').notNull(),
  /** Null means the score was taken back. */
  score: jsonb().$type<ScoreData>(),
}, (t) => [index('score_log_release').on(t.releaseId, t.applicationId)]);

/** The latest word from Scoring on each key release. */
export const completions = pgTable('completions', {
  releaseId: uuid('release_id').primaryKey(),
  examId: uuid('exam_id').notNull(),
  releaseNumber: integer('release_number').notNull(),
  kind: text().notNull(),
  completion: integer().notNull(),
  count: integer().notNull(),
  checksum: text().notNull(),
  keyReason: text('key_reason').notNull(),
  /** False once Scoring has reopened this completion. */
  valid: boolean().notNull(),
});

export const normalisations = pgTable('normalisations', {
  examId: uuid('exam_id').notNull(),
  version: integer().notNull(),
  releaseId: uuid('release_id').notNull(),
  parameters: jsonb().$type<Parameters>().notNull(),
  reason: text().notNull(),
}, (t) => [primaryKey({ columns: [t.examId, t.version] })]);

export const revisions = pgTable('revisions', {
  id: uuid().primaryKey(),
  examId: uuid('exam_id').notNull(),
  /** Given at approval, so published numbers run 1, 2, 3. */
  number: integer(),
  status: text({ enum: ['draft', 'proposed', 'approved', 'published', 'held'] }).notNull().default('draft'),
  releaseId: uuid('release_id').notNull(),
  keyRelease: integer('key_release').notNull(),
  completion: integer().notNull(),
  normalisationVersion: integer('normalisation_version').notNull(),
  reason: text().notNull(),
  candidates: integer().notNull(),
  checksum: text().notNull(),
  /** What the rows were built from, so they can be rebuilt. */
  logUpTo: bigint('log_up_to', { mode: 'number' }).notNull(),
  postsUsed: jsonb('posts_used').$type<{ code: string; title: string; department: string; vacancies: number }[]>().notNull(),
  createdAt: at('created_at').notNull(),
  publishAt: at('publish_at'),
  proposedBy: text('proposed_by'),
  approvedBy: text('approved_by'),
  loaded: boolean().notNull().default(false),
  lateAlerted: boolean('late_alerted').notNull().default(false),
}, (t) => [unique('revision_number').on(t.examId, t.number), index('revisions_status').on(t.status)]);

export const revisionRows = pgTable('revision_rows', {
  revisionId: uuid('revision_id').notNull().references(() => revisions.id),
  applicationId: uuid('application_id').notNull(),
  number: bigint({ mode: 'number' }).notNull(),
  rank: integer().notNull(),
  marks: text().notNull(),
  post: text(),
  score: jsonb().$type<ScoreData>().notNull(),
}, (t) => [primaryKey({ columns: [t.revisionId, t.applicationId] }), unique('one_rank_each').on(t.revisionId, t.rank)]);
