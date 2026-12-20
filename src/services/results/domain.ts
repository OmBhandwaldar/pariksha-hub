import { createHash, randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import { HttpError } from '../../shared/auth.ts';
import { audit } from '../../shared/audit.ts';
import type { Db, Tx } from '../../shared/db.ts';
import { raiseAlert } from '../../shared/inbox.ts';
import { emit, enqueue } from '../../shared/outbox.ts';
import { currentTrace } from '../../shared/trace.ts';
import { applyParameters, measure, rank, select, type Parameters, type Scored } from './merit.ts';
import { completions, normalisations, people, posts, revisionRows, revisions, scoreLog, type ScoreData } from './schema.ts';

export const BUILD_QUEUE = 'results.build';
export type BuildJob = { revisionId: string; examId: string; releaseId: string; completion: number; reason: string; override?: Record<string, { mean: string; sd: string }> };
export type NewPost = { code: string; title: string; department: string; vacancies: number };
type Revision = typeof revisions.$inferSelect;
type MeritRow = { applicationId: string; number: number; rank: number; marks: string; post: string | null; score: ScoreData };
const CHUNK = 1000;
const ROWS_PER_EVENT = 250;

const sha = (lines: string[]) => createHash('sha256').update(lines.join(',')).digest('hex');
const byId = <T extends { applicationId: string }>(rows: T[]) => rows.toSorted((a, b) => (a.applicationId < b.applicationId ? -1 : 1));
export const rowsChecksum = (rows: Pick<MeritRow, 'applicationId' | 'marks' | 'rank' | 'post'>[]) =>
  sha(byId(rows).map((r) => `${r.applicationId}:${r.marks}:${r.rank}:${r.post ?? ''}`));

export class Results {
  #db: Db; #now: () => Date;
  constructor(db: Db, now: () => Date) { this.#db = db; this.#now = now; }
  #lock = (tx: Tx, examId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${examId}, 0))`);

  // --- What we learn from other services ---

  learnPerson = (tx: Tx, p: typeof people.$inferInsert) => tx.insert(people).values(p).onConflictDoNothing();

  async logScores(tx: Tx, releaseId: string, occurredAt: Date, list: (ScoreData & { applicationId: string })[]) {
    await tx.insert(scoreLog).values(list.map(({ applicationId, ...score }) => ({ releaseId, applicationId, occurredAt, score })));
  }
  logVoid = (tx: Tx, releaseId: string, applicationId: string, occurredAt: Date) =>
    tx.insert(scoreLog).values({ releaseId, applicationId, occurredAt, score: null });

  async scoringCompleted(tx: Tx, c: Omit<typeof completions.$inferInsert, 'valid'>) {
    await this.#lock(tx, c.examId);
    const saved = await tx.insert(completions).values({ ...c, valid: true }).onConflictDoUpdate({
      target: completions.releaseId, set: { ...c, valid: true }, setWhere: sql`${completions.completion} < ${c.completion}`,
    }).returning();
    // Only the final key can lead to a result.
    if (saved.length && c.kind === 'final') await this.#queueBuild(tx, { revisionId: randomUUID(), examId: c.examId, releaseId: c.releaseId, completion: c.completion, reason: c.keyReason });
  }

  /** Scoring changed under us. Anything built on it that is not yet public must not go public. */
  async scoringReopened(tx: Tx, r: { examId: string; releaseId: string; releaseNumber: number; completion: number }) {
    // Waits for a build in progress, so the draft it leaves behind is held too.
    await this.#lock(tx, r.examId);
    await tx.insert(completions).values({ ...r, kind: 'unknown', count: -1, checksum: '', keyReason: '', valid: false }).onConflictDoUpdate({
      target: completions.releaseId, set: { completion: r.completion, valid: false }, setWhere: sql`${completions.completion} <= ${r.completion}`,
    });
    const held = await tx.update(revisions).set({ status: 'held' })
      .where(and(eq(revisions.releaseId, r.releaseId), lte(revisions.completion, r.completion), inArray(revisions.status, ['draft', 'proposed', 'approved']))).returning();
    await this.#announceHeld(tx, held, 'Scoring was reopened');
  }

  async #announceHeld(tx: Tx, held: Revision[], why: string) {
    for (const r of held.filter((h) => h.approvedBy)) {
      await emit(tx, { type: 'RevisionHeld', aggregateId: r.id, occurredAt: this.#now(), data: { examId: r.examId, revisionId: r.id, reason: why } });
      await raiseAlert(tx, { kind: 'result-held', summary: `Result revision ${r.number} was held back: ${why}`, detail: { revisionId: r.id, examId: r.examId }, traceId: currentTrace().traceId });
    }
  }

  async revisionLoaded(tx: Tx, revisionId: string, count: number, checksum: string) {
    await tx.update(revisions).set({ loaded: true }).where(and(eq(revisions.id, revisionId), eq(revisions.candidates, count), eq(revisions.checksum, checksum)));
  }

  // --- Building ---

  async setPosts(examId: string, list: NewPost[], actor: string) {
    await this.#db.transaction(async (tx) => {
      await tx.insert(posts).values(list.map((p) => ({ examId, ...p }))).onConflictDoUpdate({ target: [posts.examId, posts.code], set: { title: sql`excluded.title`, department: sql`excluded.department`, vacancies: sql`excluded.vacancies` } });
      await audit(tx, this.#now(), { actor, action: 'posts.set', target: examId, detail: { posts: list.length } });
    });
  }

  #queueBuild = (tx: Tx, job: BuildJob) => enqueue(tx, BUILD_QUEUE, { type: 'BuildResult', aggregateId: job.revisionId, occurredAt: this.#now(), data: job });

  /** Prepares a corrected result. Nothing public changes until it is approved as a new revision. */
  async requestCorrection(examId: string, reason: string, override: BuildJob['override'], actor: string) {
    return this.#db.transaction(async (tx) => {
      const [latest] = await tx.select().from(completions).where(and(eq(completions.examId, examId), eq(completions.kind, 'final'), eq(completions.valid, true))).orderBy(desc(completions.releaseNumber)).limit(1);
      if (!latest) throw new HttpError(409, 'not_scored', 'Scoring against the final key is not complete');
      const job: BuildJob = { revisionId: randomUUID(), examId, releaseId: latest.releaseId, completion: latest.completion, reason, ...(override ? { override } : {}) };
      await this.#queueBuild(tx, job);
      await audit(tx, this.#now(), { actor, action: 'result.correct', target: examId, reason, detail: override });
      return { revisionId: job.revisionId };
    });
  }

  /** The newest entry for each candidate, by when it happened rather than when it reached us. */
  async #scores(tx: Tx, releaseId: string, upTo?: number) {
    const rows = await tx.selectDistinctOn([scoreLog.applicationId]).from(scoreLog)
      .where(and(eq(scoreLog.releaseId, releaseId), upTo === undefined ? undefined : lte(scoreLog.seq, upTo)))
      .orderBy(scoreLog.applicationId, desc(scoreLog.occurredAt), desc(scoreLog.seq));
    return rows.flatMap((r) => (r.score ? [{ applicationId: r.applicationId, score: r.score }] : []));
  }

  async #meritRows(tx: Tx, examId: string, scores: { applicationId: string; score: ScoreData }[], postsUsed: NewPost[], parameters: (scored: Scored[]) => Parameters) {
    const known = new Map((await tx.select().from(people).where(eq(people.examId, examId))).map((p) => [p.applicationId, p]));
    const scored: Scored[] = scores.map(({ applicationId, score }) => {
      const person = known.get(applicationId);
      if (!person) throw new Error(`candidate ${applicationId} has not arrived yet`);
      return { id: applicationId, shift: score.shift, quarters: score.quarters, wrong: score.wrong, dob: person.dob, number: person.number };
    });
    const used = parameters(scored);
    const order = rank(scored, applyParameters(scored, used));
    const chosen = select(order.map((r) => ({ id: r.id, posts: known.get(r.id)!.posts })), postsUsed);
    const scoreOf = new Map(scores.map((s) => [s.applicationId, s.score]));
    const rows: MeritRow[] = order.map((r) => ({ applicationId: r.id, number: r.number, rank: r.rank, marks: r.marks, post: chosen.get(r.id) ?? null, score: scoreOf.get(r.id)! }));
    return { rows, used };
  }

  async #saveRows(tx: Tx, revisionId: string, rows: MeritRow[]) {
    for (let i = 0; i < rows.length; i += CHUNK) await tx.insert(revisionRows).values(rows.slice(i, i + CHUNK).map((r) => ({ revisionId, ...r })));
  }

  async build(job: BuildJob) {
    await this.#db.transaction(async (tx) => {
      await this.#lock(tx, job.examId);
      const [done] = await tx.select({ id: revisions.id }).from(revisions).where(eq(revisions.id, job.revisionId));
      const [c] = await tx.select().from(completions).where(eq(completions.releaseId, job.releaseId));
      // Already built, or overtaken by newer scoring, which queues its own build.
      if (done || !c || !c.valid || c.completion !== job.completion) return;

      const scores = await this.#scores(tx, job.releaseId);
      const received = sha(byId(scores).map((s) => `${s.applicationId}:${s.score.shift}:${s.score.quarters}:${s.score.wrong}`));
      // Events are still on their way. The job is retried until our copy matches Scoring's checksum.
      if (scores.length !== c.count || received !== c.checksum) throw new Error(`not all scores have arrived: ${scores.length} of ${c.count}`);

      const postsUsed = (await tx.select().from(posts).where(eq(posts.examId, job.examId)).orderBy(asc(posts.code))).map(({ examId, ...p }) => p);
      const { rows, used } = await this.#meritRows(tx, job.examId, scores, postsUsed, (scored) => {
        const measured = measure(scored);
        for (const [shift, s] of Object.entries(job.override ?? {})) {
          if (!measured.shifts[Number(shift)]) throw new Error(`no shift ${shift}`);
          measured.shifts[Number(shift)] = { ...measured.shifts[Number(shift)]!, ...s };
        }
        return measured;
      });
      const [{ version }] = (await tx.execute<{ version: number }>(sql`select coalesce(max(version), 0)::int + 1 as version from normalisations where exam_id = ${job.examId}::uuid`)).rows as [{ version: number }];
      await tx.insert(normalisations).values({ examId: job.examId, version, releaseId: job.releaseId, parameters: used, reason: job.reason });
      const [{ top }] = (await tx.execute<{ top: number }>(sql`select coalesce(max(seq), 0)::bigint as top from score_log where release_id = ${job.releaseId}::uuid`)).rows as [{ top: number }];
      await tx.insert(revisions).values({
        id: job.revisionId, examId: job.examId, releaseId: job.releaseId, keyRelease: c.releaseNumber, completion: c.completion, normalisationVersion: version,
        reason: job.reason, candidates: rows.length, checksum: rowsChecksum(rows), logUpTo: top, postsUsed, createdAt: this.#now(),
      });
      await this.#saveRows(tx, job.revisionId, rows);
      await emit(tx, { type: 'RevisionPrepared', aggregateId: job.revisionId, occurredAt: this.#now(), data: { examId: job.examId, revisionId: job.revisionId, reason: job.reason, candidates: rows.length } });
    });
  }

  /** Makes a merit list again from the score log and saved parameters, and compares it with the original. */
  async rebuild(revisionId: string, deleteFirst: boolean, actor: string) {
    return this.#db.transaction(async (tx) => {
      const [r] = await tx.select().from(revisions).where(eq(revisions.id, revisionId));
      if (!r) throw new HttpError(404, 'not_found', 'No such revision');
      await this.#lock(tx, r.examId);
      if (deleteFirst) await tx.delete(revisionRows).where(eq(revisionRows.revisionId, revisionId));
      const [n] = await tx.select().from(normalisations).where(and(eq(normalisations.examId, r.examId), eq(normalisations.version, r.normalisationVersion)));
      const { rows } = await this.#meritRows(tx, r.examId, await this.#scores(tx, r.releaseId, r.logUpTo), r.postsUsed, () => n!.parameters);
      const matches = rowsChecksum(rows) === r.checksum;
      const [existing] = await tx.select({ id: revisionRows.applicationId }).from(revisionRows).where(eq(revisionRows.revisionId, revisionId)).limit(1);
      // A list that does not match is never saved as if it were the original.
      if (matches && !existing) await this.#saveRows(tx, revisionId, rows);
      if (!matches) throw new HttpError(500, 'rebuild_mismatch', 'The rebuilt list does not match. Nothing was changed');
      await audit(tx, this.#now(), { actor, action: 'result.rebuild', target: revisionId, detail: { rows: rows.length, deleteFirst } });
      return { matches, rows: rows.length, checksum: r.checksum };
    });
  }

  // --- Approval and publication ---

  async propose(revisionId: string, publishAt: Date, by: string) {
    return this.#db.transaction(async (tx) => {
      if (publishAt <= this.#now()) throw new HttpError(422, 'in_the_past', 'Choose a publication time in the future');
      const [r] = await tx.update(revisions).set({ status: 'proposed', publishAt, proposedBy: by }).where(and(eq(revisions.id, revisionId), inArray(revisions.status, ['draft', 'proposed']))).returning();
      if (!r) throw new HttpError(409, 'not_a_draft', 'Only a draft can be proposed');
      await audit(tx, this.#now(), { actor: by, action: 'result.propose', target: revisionId, reason: r.reason, detail: { publishAt } });
      return r;
    });
  }

  /** The second person approves one exact list. The checksum proves they saw what will be published. */
  async approve(revisionId: string, checksum: string, by: string) {
    return this.#db.transaction(async (tx) => {
      const [found] = await tx.select({ examId: revisions.examId }).from(revisions).where(eq(revisions.id, revisionId));
      if (!found) throw new HttpError(404, 'not_found', 'No such revision');
      await this.#lock(tx, found.examId);
      const [r] = await tx.select().from(revisions).where(eq(revisions.id, revisionId)).for('update');
      if (r!.status !== 'proposed') throw new HttpError(409, 'not_proposed', 'This revision is not waiting for approval');
      if (r!.proposedBy === by) throw new HttpError(409, 'same_person', 'A different person must approve');
      if (r!.checksum !== checksum) throw new HttpError(409, 'changed', 'This is not the list that was prepared. Review it again');
      if (r!.publishAt! <= this.#now()) throw new HttpError(409, 'too_late', 'The publication time has passed. Propose a new one');
      const [c] = await tx.select().from(completions).where(eq(completions.releaseId, r!.releaseId));
      if (!c?.valid || c.completion !== r!.completion) throw new HttpError(409, 'scoring_changed', 'Scoring has changed since this was prepared');

      const replaced = await tx.update(revisions).set({ status: 'held' }).where(and(eq(revisions.examId, r!.examId), eq(revisions.status, 'approved'))).returning();
      await this.#announceHeld(tx, replaced, 'A newer revision was approved');
      const [{ number }] = (await tx.execute<{ number: number }>(sql`select coalesce(max(number), 0)::int + 1 as number from revisions where exam_id = ${r!.examId}::uuid`)).rows as [{ number: number }];
      const [approved] = await tx.update(revisions).set({ status: 'approved', number, approvedBy: by }).where(eq(revisions.id, revisionId)).returning();
      await audit(tx, this.#now(), { actor: by, action: 'result.approve', target: revisionId, reason: r!.reason, detail: { number, checksum } });
      await this.#sendToLookup(tx, approved!);
      return approved!;
    });
  }

  /** Lookup gets the whole list early and keeps it locked until the minute. */
  async #sendToLookup(tx: Tx, r: Revision) {
    const base = { examId: r.examId, revisionId: r.id };
    const [n] = await tx.select().from(normalisations).where(and(eq(normalisations.examId, r.examId), eq(normalisations.version, r.normalisationVersion)));
    const titles = new Map(r.postsUsed.map((p) => [p.code, p]));
    await emit(tx, {
      type: 'RevisionApproved', aggregateId: r.id, aggregateVersion: r.number!, occurredAt: this.#now(),
      data: { ...base, number: r.number, publishAt: r.publishAt!.toISOString(), reason: r.reason, count: r.candidates, checksum: r.checksum, keyRelease: r.keyRelease, normalisationVersion: r.normalisationVersion, parameters: n!.parameters },
    });
    const rows = await tx.select().from(revisionRows).where(eq(revisionRows.revisionId, r.id)).orderBy(revisionRows.rank);
    const groups = Array.from({ length: Math.ceil(rows.length / ROWS_PER_EVENT) }, (_, i) => rows.slice(i * ROWS_PER_EVENT, (i + 1) * ROWS_PER_EVENT));
    await emit(tx, ...groups.map((g) => ({
      type: 'RevisionRows', aggregateId: r.id, occurredAt: this.#now(),
      data: { ...base, rows: g.map(({ revisionId, ...row }) => ({ ...row, postTitle: row.post ? titles.get(row.post)?.title : null, department: row.post ? titles.get(row.post)?.department : null })) },
    })));
  }

  /**
   * Announces results whose minute has come. Lookup opens by itself at that moment; this releases the
   * messages and department alerts, and only once Lookup has confirmed it holds the full list.
   */
  async tick() {
    await this.#db.transaction(async (tx) => {
      const due = await tx.select().from(revisions).where(and(eq(revisions.status, 'approved'), lte(revisions.publishAt, this.#now()))).for('update', { skipLocked: true });
      for (const r of due) {
        if (!r.loaded) {
          if (!r.lateAlerted) {
            await tx.update(revisions).set({ lateAlerted: true }).where(eq(revisions.id, r.id));
            await raiseAlert(tx, { kind: 'result-late', summary: `Revision ${r.number} is due but Lookup has not loaded it`, detail: { revisionId: r.id }, traceId: currentTrace().traceId });
          }
          continue;
        }
        const [previous] = await tx.select().from(revisions).where(and(eq(revisions.examId, r.examId), eq(revisions.status, 'published'))).orderBy(desc(revisions.number)).limit(1);
        await tx.update(revisions).set({ status: 'published' }).where(eq(revisions.id, r.id));
        await emit(tx, { type: 'ResultPublished', aggregateId: r.examId, aggregateVersion: r.number!, occurredAt: this.#now(), data: { examId: r.examId, revisionId: r.id, number: r.number, reason: r.reason, candidates: r.candidates } });
        if (previous) await this.#announceChanges(tx, r, previous);
        await this.#announceSelections(tx, r, previous ?? null);
      }
    });
  }

  /** After a correction, everyone whose marks, rank or post changed is told. */
  async #announceChanges(tx: Tx, r: Revision, previous: Revision) {
    const changed = (await tx.execute<{ id: string }>(sql`select coalesce(a.application_id, b.application_id) as id
      from (select * from revision_rows where revision_id = ${r.id}::uuid) a full join (select * from revision_rows where revision_id = ${previous.id}::uuid) b on b.application_id = a.application_id
      where (a.marks, a.rank, a.post) is distinct from (b.marks, b.rank, b.post) order by 1`)).rows.map((x) => x.id);
    const groups = Array.from({ length: Math.ceil(changed.length / CHUNK) }, (_, i) => changed.slice(i * CHUNK, (i + 1) * CHUNK));
    await emit(tx, ...groups.map((applicationIds) => ({
      type: 'ResultsChanged', aggregateId: r.examId, aggregateVersion: r.number!, occurredAt: this.#now(), data: { examId: r.examId, number: r.number, reason: r.reason, applicationIds },
    })));
  }

  /** Each department gets its full list and what changed. After a correction, only affected departments hear. */
  async #announceSelections(tx: Tx, r: Revision, previous: Revision | null) {
    const selected = async (revision: Revision | null) => {
      const list = new Map<string, Map<string, { applicationNo: string; post: string; marks: string; rank: number }>>();
      if (!revision) return list;
      const departmentOf = new Map(revision.postsUsed.map((p) => [p.code, p.department]));
      for (const row of await tx.select().from(revisionRows).where(and(eq(revisionRows.revisionId, revision.id), isNotNull(revisionRows.post))).orderBy(revisionRows.rank)) {
        const department = departmentOf.get(row.post!)!;
        if (!list.has(department)) list.set(department, new Map());
        list.get(department)!.set(row.applicationId, { applicationNo: `SRB${row.number}`, post: row.post!, marks: row.marks, rank: row.rank });
      }
      return list;
    };
    const [now, before] = [await selected(r), await selected(previous)];
    for (const department of [...new Set([...r.postsUsed, ...(previous?.postsUsed ?? [])].map((p) => p.department))].sort()) {
      const [a, b] = [now.get(department) ?? new Map(), before.get(department) ?? new Map()];
      const added = [...a].filter(([id, s]) => b.get(id)?.post !== s.post).map(([, s]) => s);
      const removed = [...b].filter(([id, s]) => a.get(id)?.post !== s.post).map(([, s]) => s);
      const changed = [...a].filter(([id, s]) => b.get(id)?.post === s.post && (b.get(id)!.rank !== s.rank || b.get(id)!.marks !== s.marks)).map(([, s]) => s);
      if (previous && added.length + removed.length + changed.length === 0) continue;
      await emit(tx, {
        type: 'SelectionAnnounced', aggregateId: `${r.examId}:${department}`, aggregateVersion: r.number!, occurredAt: this.#now(),
        data: { examId: r.examId, department, revision: r.number, reason: r.reason, selected: [...a.values()], added, removed, changed },
      });
    }
  }

  // --- Reading ---

  async list(examId: string) {
    return this.#db.select({ id: revisions.id, number: revisions.number, status: revisions.status, reason: revisions.reason, candidates: revisions.candidates, checksum: revisions.checksum, keyRelease: revisions.keyRelease, normalisationVersion: revisions.normalisationVersion, publishAt: revisions.publishAt, proposedBy: revisions.proposedBy, approvedBy: revisions.approvedBy, loaded: revisions.loaded, createdAt: revisions.createdAt })
      .from(revisions).where(eq(revisions.examId, examId)).orderBy(desc(revisions.createdAt));
  }
  rows = (revisionId: string, limit = 100_000) => this.#db.select().from(revisionRows).where(eq(revisionRows.revisionId, revisionId)).orderBy(revisionRows.rank).limit(limit);
  normalisation = (examId: string) => this.#db.select().from(normalisations).where(eq(normalisations.examId, examId)).orderBy(normalisations.version);

  async selectedFor(examId: string, department: string) {
    const [r] = await this.#db.select().from(revisions).where(and(eq(revisions.examId, examId), eq(revisions.status, 'published'))).orderBy(desc(revisions.number)).limit(1);
    if (!r) return { revision: null, selected: [] };
    const codes = r.postsUsed.filter((p) => p.department === department).map((p) => p.code);
    const rows = codes.length ? await this.#db.select().from(revisionRows).where(and(eq(revisionRows.revisionId, r.id), inArray(revisionRows.post, codes))).orderBy(revisionRows.rank) : [];
    return { revision: r.number, reason: r.reason, selected: rows.map((x) => ({ applicationNo: `SRB${x.number}`, post: x.post, marks: x.marks, rank: x.rank })) };
  }
}
