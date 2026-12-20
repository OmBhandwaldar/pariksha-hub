import { bigint, date, index, integer, pgSequence, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

export * from '../../shared/base-schema.ts';
const at = (name: string) => timestamp(name, { withTimezone: true });

export const exams = pgTable('exams', {
  id: uuid().primaryKey(),
  name: text().notNull(),
  feePaise: integer('fee_paise').notNull(),
  applyBy: at('apply_by').notNull(),
  payBy: at('pay_by').notNull(),
});

export const applicationNumbers = pgSequence('application_numbers', { startWith: 100001 });

export const applications = pgTable('applications', {
  id: uuid().primaryKey(),
  examId: uuid('exam_id').notNull().references(() => exams.id),
  number: bigint({ mode: 'number' }).notNull().unique(),
  name: text().notNull(),
  dob: date().notNull(),
  phone: text().notNull(),
  /** A keyed hash: enough to spot a second application, useless for reading the ID back. */
  idHash: text('id_hash').notNull(),
  waiver: text({ enum: ['none', 'disability', 'economic', 'ex_service'] }).notNull(),
  need: text({ enum: ['none', 'ground_floor', 'scribe'] }).notNull(),
  districts: text().array().notNull(),
  posts: text().array().notNull(),
  status: text({ enum: ['payment_pending', 'confirmed', 'expired'] }).notNull(),
  submittedAt: at('submitted_at').notNull(),
  photoKey: text('photo_key'),
  photoVersion: integer('photo_version').notNull().default(0),
}, (t) => [unique('one_application_per_person').on(t.examId, t.idHash), index('applications_exam').on(t.examId)]);
