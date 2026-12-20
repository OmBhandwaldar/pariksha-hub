import { createHash, randomUUID } from 'node:crypto';
import { and, count, desc, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import { HttpError } from '../../shared/auth.ts';
import { audit } from '../../shared/audit.ts';
import type { Db, Tx } from '../../shared/db.ts';
import { raiseAlert } from '../../shared/inbox.ts';
import { emit, enqueue } from '../../shared/outbox.ts';
import { CorruptSheet, readSheet, UnreadableSheet, type SheetContent } from '../../shared/sheet-image.ts';
import { currentTrace } from '../../shared/trace.ts';
import { scoreSheet, whatChanged, type KeyItem } from './marks.ts';
import { attendance, batches, batchItems, exclusions, releases, reviews, REVIEW_REASONS, scores, sheets, takers } from './schema.ts';

export const SCAN_QUEUE = 'scan.read';
export const SCORE_QUEUE = 'scoring.score';
export const CHECK_QUEUE = 'scoring.check';
const SHEETS_PER_JOB = 100;
type Sheet = typeof sheets.$inferSelect;
type Reason = (typeof REVIEW_REASONS)[number];
export type SheetStore = { put(key: string, image: Uint8Array): Promise<unknown>; get(key: string): Promise<Uint8Array>; link(key: string): Promise<string> };
export type AttendanceRecord = { applicationNo: string; shift: number; present: boolean; recordedAt: Date };
export type Resolution = { action: 'read'; applicationNo: string; shift: number; answers: string } | { action: 'reject' } | { action: 'use_new' };
const ACTIVE = ['awaiting_attendance', 'accepted', 'marked_absent'] as const;

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const numberOf = (applicationNo: string) => Number(applicationNo.replace(/\D/g, ''));

export class Scoring {
  #db: Db; #store: SheetStore; #now: () => Date;
  constructor(db: Db, store: SheetStore, now: () => Date) { this.#db = db; this.#store = store; this.#now = now; }

  // --- Candidates ---

  async learnNumber(tx: Tx, examId: string, applicationId: string, applicationNo: string) {
    await tx.insert(takers).values({ applicationId, examId, number: numberOf(applicationNo) })
      .onConflictDoUpdate({ target: takers.applicationId, set: { number: numberOf(applicationNo) } });
  }
  async learnSeat(tx: Tx, examId: string, applicationId: string, shift: number | null, seatVersion: number) {
    await tx.insert(takers).values({ applicationId, examId, shift, seatVersion })
      .onConflictDoUpdate({ target: takers.applicationId, set: { shift, seatVersion }, setWhere: sql`${takers.seatVersion} < ${seatVersion}` });
  }

  // --- Uploads ---

  /** Starts or resumes a batch. The answer lists the sheets still to be sent. */
  async startBatch(examId: string, hub: string, name: string, list: { serial: string; sha256: string }[]) {
    return this.#db.transaction(async (tx) => {
      await tx.insert(batches).values({ id: randomUUID(), examId, hub, name, createdAt: this.#now() }).onConflictDoNothing();
      const [batch] = await tx.select().from(batches).where(and(eq(batches.examId, examId), eq(batches.hub, hub), eq(batches.name, name))).for('update');
      await tx.execute(sql`insert into batch_items (batch_id, serial, sha256)
        select ${batch!.id}::uuid, * from unnest(${sql.param(list.map((s) => s.serial))}::text[], ${sql.param(list.map((s) => s.sha256))}::text[])
        on conflict (batch_id, serial) do update set sha256 = excluded.sha256, received = false where batch_items.sha256 <> excluded.sha256`);
      // Sheets we already have, from this batch or any other, need not be sent again.
      await tx.execute(sql`update batch_items i set received = true from sheets s
        where i.batch_id = ${batch!.id}::uuid and not i.received and s.exam_id = ${examId}::uuid and s.serial = i.serial and s.sha256 = i.sha256`);
      return this.#batchState(tx, batch!.id);
    });
  }

  async #batchState(db: Db | Tx, batchId: string) {
    const items = await db.select({ serial: batchItems.serial, received: batchItems.received }).from(batchItems).where(eq(batchItems.batchId, batchId)).orderBy(batchItems.serial);
    const missing = items.filter((i) => !i.received).map((i) => i.serial);
    return { batchId, total: items.length, received: items.length - missing.length, missing };
  }
  batchState = (batchId: string) => this.#batchState(this.#db, batchId);

  async receiveSheet(batchId: string, serial: string, image: Uint8Array) {
    const [item] = await this.#db.select({ sha256: batchItems.sha256, received: batchItems.received, examId: batches.examId }).from(batchItems)
      .innerJoin(batches, eq(batches.id, batchItems.batchId)).where(and(eq(batchItems.batchId, batchId), eq(batchItems.serial, serial)));
    if (!item) throw new HttpError(404, 'not_in_batch', 'This sheet is not in the batch list');
    if (item.received) return 'already_received' as const;
    if (sha256(image) !== item.sha256) throw new HttpError(422, 'incomplete_upload', 'The image does not match its checksum. Send it again');
    // Stored first. If we crash before the row is saved, the hub is told it is missing and sends it again.
    const objectKey = `${item.examId}/${item.sha256}`;
    await this.#store.put(objectKey, image);

    return this.#db.transaction(async (tx) => {
      const [added] = await tx.insert(sheets).values({ id: randomUUID(), examId: item.examId, serial, sha256: item.sha256, objectKey, uploadedAt: this.#now() }).onConflictDoNothing().returning();
      await tx.update(batchItems).set({ received: true }).where(and(eq(batchItems.batchId, batchId), eq(batchItems.serial, serial)));
      if (added) { await this.#queueRead(tx, added.id); return 'stored' as const; }
      const [existing] = await tx.select().from(sheets).where(and(eq(sheets.examId, item.examId), eq(sheets.serial, serial)));
      if (existing!.sha256 === item.sha256) return 'already_received' as const;
      await this.#openReview(tx, existing!, 'different_image', { key: objectKey, sha: item.sha256 });
      return 'needs_review' as const;
    });
  }

  #queueRead = (tx: Tx, sheetId: string) =>
    enqueue(tx, SCAN_QUEUE, { type: 'ReadSheet', aggregateId: sheetId, occurredAt: this.#now(), data: { sheetId } });

  // --- Reading ---

  async runJob(queue: string, data: Record<string, unknown>) {
    if (queue === SCAN_QUEUE) return this.#read(String(data.sheetId));
    if (queue === SCORE_QUEUE) return this.#score(String(data.releaseId), data.sheetIds as string[]);
    return this.#complete(String(data.examId));
  }

  async #read(sheetId: string) {
    const [sheet] = await this.#db.select().from(sheets).where(eq(sheets.id, sheetId));
    if (!sheet || sheet.status !== 'uploaded') return;
    const image = await this.#store.get(sheet.objectKey);
    let content: SheetContent | null = null;
    let problem: { reason: Reason; message: string } | null = null;
    try { content = readSheet(image); } catch (error) {
      if (error instanceof CorruptSheet) problem = { reason: 'corrupt', message: error.message };
      else if (error instanceof UnreadableSheet) problem = { reason: 'unreadable', message: error.message };
      else throw error;
    }
    await this.#db.transaction(async (tx) => {
      await this.#share(tx, sheet.examId);
      const [locked] = await tx.select().from(sheets).where(eq(sheets.id, sheetId)).for('update');
      if (locked!.status !== 'uploaded' || locked!.sha256 !== sheet.sha256) return;
      if (content) { await this.#identify(tx, locked!, content, 'machine'); return; }
      await this.#openReview(tx, locked!, problem!.reason);
      if (problem!.reason === 'corrupt') await raiseAlert(tx, { kind: 'corrupt-sheet', summary: `Sheet ${locked!.serial}: ${problem!.message}`, detail: { sheetId, examId: locked!.examId }, traceId: currentTrace().traceId });
    });
  }

  /** Matches a sheet to its candidate. Anything that does not fit goes to a person; we never guess. */
  async #identify(tx: Tx, sheet: Sheet, content: SheetContent, readBy: string) {
    const [taker] = await tx.select().from(takers).where(and(eq(takers.examId, sheet.examId), eq(takers.number, content.roll))).for('update');
    if (!taker) return this.#openReview(tx, sheet, 'unknown_roll');
    if (taker.shift !== content.shift) return this.#openReview(tx, sheet, 'wrong_shift');
    const [other] = await tx.select({ id: sheets.id }).from(sheets).where(and(eq(sheets.applicationId, taker.applicationId), inArray(sheets.status, ACTIVE), ne(sheets.id, sheet.id)));
    if (other) return this.#openReview(tx, sheet, 'second_sheet');
    const [saved] = await tx.update(sheets).set({ applicationId: taker.applicationId, shift: content.shift, answers: content.answers, readBy, status: 'awaiting_attendance' })
      .where(eq(sheets.id, sheet.id)).returning();
    await this.#settle(tx, saved!);
  }

  async #openReview(tx: Tx, sheet: Sheet, reason: Reason, image = { key: sheet.objectKey, sha: sheet.sha256 }) {
    await tx.insert(reviews).values({ id: randomUUID(), examId: sheet.examId, sheetId: sheet.id, reason, imageKey: image.key, imageSha: image.sha, openedAt: this.#now() }).onConflictDoNothing();
    // A second image does not change the sheet we already have until a person decides.
    if (reason !== 'different_image' && reason !== 'marked_absent') await tx.update(sheets).set({ status: 'in_review' }).where(eq(sheets.id, sheet.id));
    await this.#reopen(tx, sheet.examId);
  }

  // --- Attendance ---

  async recordAttendance(examId: string, records: AttendanceRecord[]) {
    return this.#db.transaction(async (tx) => {
      await this.#share(tx, examId);
      const known = await tx.select().from(takers).where(and(eq(takers.examId, examId), sql`${takers.number} = any(${sql.param(records.map((r) => numberOf(r.applicationNo)))}::bigint[])`)).orderBy(takers.applicationId).for('update');
      const byNumber = new Map(known.map((t) => [t.number, t]));
      const usable = new Map<string, AttendanceRecord>();
      const problems: { applicationNo: string; problem: string }[] = [];
      for (const r of records) {
        const taker = byNumber.get(numberOf(r.applicationNo));
        if (!taker) problems.push({ applicationNo: r.applicationNo, problem: 'unknown_candidate' });
        else if (taker.shift !== r.shift) problems.push({ applicationNo: r.applicationNo, problem: 'different_shift' });
        else if ((usable.get(taker.applicationId)?.recordedAt ?? new Date(0)) < r.recordedAt) usable.set(taker.applicationId, r);
      }
      const rows = [...usable];
      if (rows.length) await tx.execute(sql`insert into attendance (application_id, exam_id, present, recorded_at)
        select id, ${examId}::uuid, present, recorded from unnest(${sql.param(rows.map(([id]) => id))}::uuid[], ${sql.param(rows.map(([, r]) => r.present))}::bool[], ${sql.param(rows.map(([, r]) => r.recordedAt.toISOString()))}::timestamptz[]) as t(id, present, recorded)
        on conflict (application_id) do update set present = excluded.present, recorded_at = excluded.recorded_at where attendance.recorded_at < excluded.recorded_at`);
      const waiting = rows.length ? await tx.select().from(sheets).where(and(sql`${sheets.applicationId} = any(${sql.param(rows.map(([id]) => id))}::uuid[])`, inArray(sheets.status, ACTIVE))).orderBy(sheets.id).for('update') : [];
      for (const sheet of waiting) await this.#settle(tx, sheet);
      await this.#reopen(tx, examId);
      return { saved: rows.length, problems };
    });
  }

  /** Brings a sheet into line with attendance: present means scored, absent means flagged, unknown means wait. */
  async #settle(tx: Tx, sheet: Sheet) {
    const [record] = await tx.select().from(attendance).where(eq(attendance.applicationId, sheet.applicationId!));
    const status = !record ? 'awaiting_attendance' as const : record.present ? 'accepted' as const : 'marked_absent' as const;
    if (status === sheet.status) return;
    await tx.update(sheets).set({ status }).where(eq(sheets.id, sheet.id));
    if (status === 'marked_absent') await this.#openReview(tx, sheet, 'marked_absent');
    if (sheet.status === 'marked_absent') await tx.update(reviews).set({ status: 'resolved', resolution: 'attendance_corrected', resolvedBy: 'system', resolvedAt: this.#now() }).where(and(eq(reviews.sheetId, sheet.id), eq(reviews.reason, 'marked_absent'), eq(reviews.status, 'open')));
    if (sheet.status === 'accepted') await this.#voidScores(tx, sheet);
    if (status === 'accepted') {
      const current = await this.#currentRelease(tx, sheet.examId);
      if (current) await this.#queueScoring(tx, current.id, [sheet.id]);
    }
    await this.#reopen(tx, sheet.examId);
  }

  async #voidScores(tx: Tx, sheet: Sheet) {
    const taken = await tx.update(scores).set({ voided: true }).where(and(eq(scores.sheetId, sheet.id), eq(scores.voided, false))).returning();
    await emit(tx, ...taken.map((s) => ({
      type: 'ScoreVoided', aggregateId: s.applicationId, occurredAt: this.#now(), data: { examId: sheet.examId, applicationId: s.applicationId, releaseId: s.releaseId, sheetId: sheet.id },
    })));
  }

  // --- Review by people ---

  async listReviews(examId: string, limit = 200) {
    const rows = await this.#db.select({ id: reviews.id, reason: reviews.reason, serial: sheets.serial, openedAt: reviews.openedAt, imageKey: reviews.imageKey })
      .from(reviews).innerJoin(sheets, eq(sheets.id, reviews.sheetId)).where(and(eq(reviews.examId, examId), eq(reviews.status, 'open'))).orderBy(reviews.openedAt).limit(limit);
    return Promise.all(rows.map(async ({ imageKey, ...r }) => ({ ...r, imageUrl: await this.#store.link(imageKey) })));
  }

  async resolve(reviewId: string, resolution: Resolution, by: string) {
    return this.#db.transaction(async (tx) => {
      const [found] = await tx.select({ examId: reviews.examId }).from(reviews).where(eq(reviews.id, reviewId));
      if (!found) throw new HttpError(404, 'not_found', 'No such review');
      await this.#share(tx, found.examId);
      const [review] = await tx.update(reviews).set({ status: 'resolved', resolution: resolution.action, resolvedBy: by, resolvedAt: this.#now() })
        .where(and(eq(reviews.id, reviewId), eq(reviews.status, 'open'))).returning();
      if (!review) throw new HttpError(409, 'already_resolved', 'Someone has already dealt with this sheet');
      const [sheet] = await tx.select().from(sheets).where(eq(sheets.id, review.sheetId)).for('update');
      const newImage = review.reason === 'different_image';

      if (resolution.action === 'read') {
        if (newImage || review.reason === 'marked_absent') throw new HttpError(409, 'wrong_action', 'Accept or reject this sheet instead');
        await this.#identify(tx, sheet!, { roll: numberOf(resolution.applicationNo), shift: resolution.shift, answers: resolution.answers }, by);
      } else if (resolution.action === 'use_new') {
        if (!newImage) throw new HttpError(409, 'wrong_action', 'There is no newer image to use');
        await this.#voidScores(tx, sheet!);
        // A new sheet ID, so its score can never be confused with one from the old image.
        await tx.update(sheets).set({ status: 'rejected', serial: `${sheet!.serial}#${sheet!.sha256.slice(0, 8)}` }).where(eq(sheets.id, sheet!.id));
        const [replacement] = await tx.insert(sheets).values({ id: randomUUID(), examId: sheet!.examId, serial: sheet!.serial, sha256: review.imageSha, objectKey: review.imageKey, uploadedAt: this.#now() }).returning();
        await this.#queueRead(tx, replacement!.id);
      } else if (!newImage) {
        await this.#voidScores(tx, sheet!);
        await tx.update(sheets).set({ status: 'rejected' }).where(eq(sheets.id, sheet!.id));
      }
      await audit(tx, this.#now(), { actor: by, action: `review.${resolution.action}`, target: sheet!.id, reason: review.reason });
      await this.#reopen(tx, sheet!.examId);
      return { resolved: true };
    });
  }

  // --- Present, but no sheet ---

  missing(examId: string) {
    return this.#db.select({ applicationId: takers.applicationId, number: takers.number, shift: takers.shift, excludeReason: exclusions.reason, proposedBy: exclusions.proposedBy, approvedBy: exclusions.approvedBy }).from(attendance)
      .innerJoin(takers, eq(takers.applicationId, attendance.applicationId)).leftJoin(exclusions, eq(exclusions.applicationId, attendance.applicationId))
      .where(and(eq(attendance.examId, examId), eq(attendance.present, true), sql`not exists (select 1 from ${sheets} s where s.application_id = ${attendance.applicationId} and s.status = 'accepted')`)).orderBy(takers.number).limit(1000);
  }

  async proposeExclusion(examId: string, applicationId: string, reason: string, by: string) {
    await this.#db.transaction(async (tx) => {
      await this.#share(tx, examId);
      const [present] = await tx.select().from(attendance).where(and(eq(attendance.applicationId, applicationId), eq(attendance.examId, examId), eq(attendance.present, true)));
      const [sheet] = await tx.select({ id: sheets.id }).from(sheets).where(and(eq(sheets.applicationId, applicationId), eq(sheets.status, 'accepted')));
      if (!present || sheet) throw new HttpError(409, 'not_missing', 'Only a present candidate without a sheet can be excluded');
      const [saved] = await tx.insert(exclusions).values({ applicationId, examId, reason, proposedBy: by }).onConflictDoUpdate({ target: exclusions.applicationId, set: { reason, proposedBy: by }, setWhere: sql`${exclusions.approvedBy} is null` }).returning();
      if (!saved) throw new HttpError(409, 'already_approved', 'This exclusion is already approved');
      await audit(tx, this.#now(), { actor: by, action: 'exclusion.propose', target: applicationId, reason });
    });
  }

  async approveExclusion(examId: string, applicationId: string, by: string) {
    await this.#db.transaction(async (tx) => {
      await this.#share(tx, examId);
      const [x] = await tx.select().from(exclusions).where(and(eq(exclusions.applicationId, applicationId), eq(exclusions.examId, examId))).for('update');
      if (!x) throw new HttpError(404, 'not_found', 'No such exclusion');
      if (x.proposedBy === by) throw new HttpError(409, 'same_person', 'A different person must approve');
      await tx.update(exclusions).set({ approvedBy: by }).where(eq(exclusions.applicationId, applicationId));
      await audit(tx, this.#now(), { actor: by, action: 'exclusion.approve', target: applicationId, reason: x.reason });
      // If the sheet turns up later it is still read and scored, which reopens the result.
      await this.#reopen(tx, examId);
    });
  }

  // --- Keys and scoring ---

  async #currentRelease(tx: Tx | Db, examId: string) {
    const [release] = await tx.select().from(releases).where(eq(releases.examId, examId)).orderBy(desc(releases.number)).limit(1);
    return release;
  }
  /**
   * Work on single sheets holds the exam lock in shared mode, so it runs side by side. Releasing a key and declaring
   * scoring complete hold it alone. Otherwise a sheet accepted at the same moment as a key release is seen by neither:
   * the sheet finds no key yet, the release finds no sheet yet, and the sheet is never scored.
   */
  #lock = (tx: Tx, examId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${examId}, 0))`);
  #share = (tx: Tx, examId: string) => tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended(${examId}, 0))`);

  /** Publishes a key for every shift at once and re-scores every accepted sheet against it. */
  async releaseKey(examId: string, kind: 'provisional' | 'final', shifts: Record<string, KeyItem[]>, reason: string, by: string) {
    return this.#db.transaction(async (tx) => {
      await this.#lock(tx, examId);
      const needed = await tx.selectDistinct({ shift: takers.shift }).from(takers).where(and(eq(takers.examId, examId), isNotNull(takers.shift)));
      const uncovered = needed.filter((n) => !shifts[String(n.shift)]).map((n) => n.shift);
      if (uncovered.length) throw new HttpError(422, 'shift_missing', `The key must cover every shift. Missing: ${uncovered.join(', ')}`);
      const last = await this.#currentRelease(tx, examId);
      const [previous] = await tx.select().from(releases).where(and(eq(releases.examId, examId), eq(releases.status, 'complete'))).orderBy(desc(releases.number)).limit(1);
      // The newest key wins. Jobs for an older, unfinished key find it superseded and stop.
      await tx.update(releases).set({ status: 'superseded' }).where(and(eq(releases.examId, examId), eq(releases.status, 'scoring')));
      if (last?.status === 'complete') await this.#announceReopened(tx, last);
      const [release] = await tx.insert(releases).values({ id: randomUUID(), examId, number: (last?.number ?? 0) + 1, kind, shifts, reason, createdBy: by, createdAt: this.#now(), previousId: previous?.id ?? null }).returning();
      const ready = await tx.select({ id: sheets.id }).from(sheets).where(and(eq(sheets.examId, examId), eq(sheets.status, 'accepted'))).orderBy(sheets.id);
      await this.#queueScoring(tx, release!.id, ready.map((s) => s.id));
      await this.#queueCheck(tx, examId);
      await audit(tx, this.#now(), { actor: by, action: `key.${kind}`, target: `${examId}/${release!.number}`, reason });
      return { releaseId: release!.id, number: release!.number, sheets: ready.length };
    });
  }

  async #queueScoring(tx: Tx, releaseId: string, sheetIds: string[]) {
    const jobs = Array.from({ length: Math.ceil(sheetIds.length / SHEETS_PER_JOB) }, (_, i) => sheetIds.slice(i * SHEETS_PER_JOB, (i + 1) * SHEETS_PER_JOB));
    await enqueue(tx, SCORE_QUEUE, ...jobs.map((ids) => ({ type: 'ScoreSheets', aggregateId: releaseId, occurredAt: this.#now(), data: { releaseId, sheetIds: ids } })));
  }
  #queueCheck = (tx: Tx, examId: string) =>
    enqueue(tx, CHECK_QUEUE, { type: 'CheckScoring', aggregateId: examId, occurredAt: this.#now(), data: { examId } });

  /** Something changed, so a finished release must be checked again before anyone relies on it. */
  async #reopen(tx: Tx, examId: string) {
    const current = await this.#currentRelease(tx, examId);
    if (!current) return;
    if (current.status === 'complete') {
      // Several sheets may reopen it at the same moment; only the first says so.
      const [reopened] = await tx.update(releases).set({ status: 'scoring' }).where(and(eq(releases.id, current.id), eq(releases.status, 'complete'))).returning();
      if (reopened) await this.#announceReopened(tx, current);
    }
    await this.#queueCheck(tx, examId);
  }

  /** Tells Results to hold anything built on this release that is not yet public. */
  #announceReopened = (tx: Tx, release: typeof releases.$inferSelect) => emit(tx, {
    type: 'ScoringReopened', aggregateId: release.id, aggregateVersion: release.completions, occurredAt: this.#now(),
    data: { examId: release.examId, releaseId: release.id, releaseNumber: release.number, completion: release.completions },
  });

  /** Scores one chunk in one transaction. Repeating it after a crash inserts nothing new. */
  async #score(releaseId: string, sheetIds: string[]) {
    const [target] = await this.#db.select({ examId: releases.examId }).from(releases).where(eq(releases.id, releaseId));
    if (!target) return;
    await this.#db.transaction(async (tx) => {
      await this.#share(tx, target.examId);
      const [release] = await tx.select().from(releases).where(eq(releases.id, releaseId));
      if (!release || release.status === 'superseded') return;
      const [previous] = release.previousId ? await tx.select().from(releases).where(eq(releases.id, release.previousId)) : [];
      const ready = await tx.select().from(sheets).where(and(inArray(sheets.id, sheetIds), eq(sheets.status, 'accepted'))).orderBy(sheets.id).for('share');
      if (ready.length === 0) return;
      const results = ready.map((sheet) => {
        const key = release.shifts[String(sheet.shift)]!;
        const before = previous?.shifts[String(sheet.shift)];
        const score = scoreSheet(sheet.answers!, key);
        return { sheet, score, previousQuarters: before ? scoreSheet(sheet.answers!, before).quarters : null, changes: before ? whatChanged(sheet.answers!, before, key) : [] };
      });
      const saved = await tx.insert(scores).values(results.map((r) => ({ sheetId: r.sheet.id, releaseId, applicationId: r.sheet.applicationId!, shift: r.sheet.shift!, quarters: r.score.quarters, wrong: r.score.wrong, changes: r.changes })))
        .onConflictDoUpdate({ target: [scores.sheetId, scores.releaseId], set: { voided: false }, setWhere: eq(scores.voided, true) }).returning({ sheetId: scores.sheetId });
      const fresh = new Set(saved.map((s) => s.sheetId));
      const announce = results.filter((r) => fresh.has(r.sheet.id));
      if (announce.length) await emit(tx, {
        type: 'ScoresRecorded', aggregateId: releaseId, occurredAt: this.#now(),
        data: {
          examId: release.examId, releaseId, releaseNumber: release.number, kind: release.kind,
          scores: announce.map((r) => ({ applicationId: r.sheet.applicationId, sheetId: r.sheet.id, sheetKey: r.sheet.objectKey, shift: r.sheet.shift, ...r.score, previousQuarters: r.previousQuarters, changes: r.changes })),
        },
      });
      await this.#queueCheck(tx, release.examId);
    });
  }

  /** Announces completion only when nothing at all is outstanding, with a checksum of every score. */
  async #complete(examId: string) {
    await this.#db.transaction(async (tx) => {
      await this.#lock(tx, examId);
      const release = await this.#currentRelease(tx, examId);
      if (!release || release.status !== 'scoring') return;
      if (!(await this.#readiness(tx, examId)).ready) return;
      const [{ checksum, n }] = (await tx.execute<{ checksum: string; n: number }>(sql`select count(*)::int as n,
        encode(sha256(convert_to(coalesce(string_agg(application_id || ':' || shift || ':' || quarters || ':' || wrong, ',' order by application_id), ''), 'UTF8')), 'hex') as checksum
        from scores where release_id = ${release.id}::uuid and not voided`)).rows as [{ checksum: string; n: number }];
      const [done] = await tx.update(releases).set({ status: 'complete', completions: release.completions + 1 }).where(eq(releases.id, release.id)).returning();
      await emit(tx, {
        type: 'ScoringCompleted', aggregateId: release.id, aggregateVersion: done!.completions, occurredAt: this.#now(),
        data: { examId, releaseId: release.id, releaseNumber: release.number, kind: release.kind, completion: done!.completions, count: n, checksum, keyReason: release.reason },
      });
    });
  }

  readiness = (examId: string) => this.#readiness(this.#db, examId);

  async #readiness(tx: Tx | Db, examId: string) {
    const release = await this.#currentRelease(tx, examId);
    const [row] = (await tx.execute<Record<string, number>>(sql`select
      (select count(*)::int from takers where exam_id = ${examId}::uuid and shift is not null) as seated,
      (select count(*)::int from takers t where exam_id = ${examId}::uuid and shift is not null and not exists (select 1 from attendance a where a.application_id = t.application_id)) as "attendanceMissing",
      (select count(*)::int from attendance where exam_id = ${examId}::uuid and present) as present,
      (select count(*)::int from sheets where exam_id = ${examId}::uuid) as uploaded,
      (select count(*)::int from sheets where exam_id = ${examId}::uuid and status = 'uploaded') as unread,
      (select count(*)::int from sheets where exam_id = ${examId}::uuid and status = 'accepted') as accepted,
      (select count(*)::int from reviews where exam_id = ${examId}::uuid and status = 'open') as "openReviews",
      (select count(*)::int from attendance a where exam_id = ${examId}::uuid and present and not exists (select 1 from sheets s where s.application_id = a.application_id and s.status = 'accepted')
        and not exists (select 1 from exclusions x where x.application_id = a.application_id and x.approved_by is not null)) as "missingSheets",
      (select count(*)::int from scores where release_id = ${release?.id ?? null}::uuid and not voided) as scored`)).rows;
    const r = row as { seated: number; attendanceMissing: number; present: number; uploaded: number; unread: number; accepted: number; openReviews: number; missingSheets: number; scored: number };
    const ready = !!release && r.seated > 0 && !r.attendanceMissing && !r.unread && !r.openReviews && !r.missingSheets && r.accepted === r.scored;
    return { ready, ...r, release: release ? { number: release.number, kind: release.kind, status: release.status } : null };
  }

  async sheetOf(applicationId: string) {
    const [sheet] = await this.#db.select().from(sheets).where(and(eq(sheets.applicationId, applicationId), inArray(sheets.status, ACTIVE)));
    if (!sheet) throw new HttpError(404, 'not_found', 'No sheet for this candidate');
    const marks = await this.#db.select({ release: releases.number, kind: releases.kind, quarters: scores.quarters, voided: scores.voided }).from(scores)
      .innerJoin(releases, eq(releases.id, scores.releaseId)).where(eq(scores.sheetId, sheet.id)).orderBy(releases.number);
    return { sheetId: sheet.id, serial: sheet.serial, status: sheet.status, readBy: sheet.readBy, imageUrl: await this.#store.link(sheet.objectKey), marks };
  }

  async scoreCounts(examId: string) {
    return this.#db.select({ release: releases.number, kind: releases.kind, status: releases.status, scores: count(scores.sheetId) }).from(releases)
      .leftJoin(scores, and(eq(scores.releaseId, releases.id), eq(scores.voided, false))).where(eq(releases.examId, examId)).groupBy(releases.id).orderBy(releases.number);
  }
}
