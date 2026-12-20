import { and, eq, inArray } from 'drizzle-orm';
import type { Express } from 'express';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { allow, HttpError, userOf } from '../../shared/auth.ts';
import { isGenuine } from '../../shared/card-token.ts';
import type { Db } from '../../shared/db.ts';
import type { FailureLimiter } from '../../shared/limiter.ts';
import { resultPeople, resultRevisions, resultRows } from './schema.ts';

type Revision = typeof resultRevisions.$inferSelect;
type Cached = { dob: string; body: Record<string, unknown> } | null;
const CACHE_SECONDS = 3600;
const toMarks = (quarters: number | null) => (quarters === null ? null : (quarters / 4).toFixed(2));

/** Serves results from Lookup's own data: Redis first, then its own Postgres. No other service is involved. */
export class ResultReader {
  #db: Db; #redis: Redis | null; #now: () => Date; #refreshMs: number;
  #revisions = new Map<string, { at: number; list: Promise<Revision[]> }>();
  constructor(db: Db, redis: Redis | null, now: () => Date, refreshMs = 500) { this.#db = db; this.#redis = redis; this.#now = now; this.#refreshMs = refreshMs; }

  /** Published revisions, oldest first. The clock is checked on every request, so all results open at the same moment. */
  async published(examId: string): Promise<Revision[]> {
    let entry = this.#revisions.get(examId);
    if (!entry || Date.now() - entry.at >= this.#refreshMs) {
      const list = this.#db.select().from(resultRevisions).where(and(eq(resultRevisions.examId, examId), eq(resultRevisions.state, 'loaded'))).orderBy(resultRevisions.number)
        // If the database is down, keep answering from what we last knew.
        .catch((error) => { if (entry) return entry.list; this.#revisions.delete(examId); throw error; });
      entry = { at: Date.now(), list };
      if (this.#revisions.size > 1000) this.#revisions.clear();
      this.#revisions.set(examId, entry);
    }
    const now = this.#now();
    return (await entry.list).filter((r) => r.publishAt! <= now);
  }

  async find(examId: string, number: number, revisions: Revision[]): Promise<Cached> {
    const key = `result:${revisions.at(-1)!.revisionId}:${number}`;
    const hit = await this.#redis?.get(key).catch(() => null);
    if (hit) return JSON.parse(hit) as Cached;
    const value = await this.#read(examId, number, revisions);
    // Keyed by revision, so a correction never has to clear old entries.
    void this.#redis?.set(key, JSON.stringify(value), 'EX', CACHE_SECONDS).catch(() => {});
    return value;
  }

  async #read(examId: string, number: number, revisions: Revision[]): Promise<Cached> {
    const [person] = await this.#db.select().from(resultPeople).where(and(eq(resultPeople.examId, examId), eq(resultPeople.number, number)));
    if (!person) return null;
    const rows = await this.#db.select().from(resultRows).where(and(eq(resultRows.applicationId, person.applicationId), inArray(resultRows.revisionId, revisions.map((r) => r.revisionId))));
    const rowOf = new Map(rows.map((r) => [r.revisionId, r]));
    const latest = revisions.at(-1)!;
    const row = rowOf.get(latest.revisionId);
    const history = revisions.map((r) => {
      const x = rowOf.get(r.revisionId);
      return { revision: r.number, publishedAt: r.publishAt, reason: r.reason, marks: x?.marks ?? null, rank: x?.rank ?? null, post: x?.post ?? null };
    });
    const common = { applicationNo: `SRB${number}`, revision: latest.number, reason: latest.reason, publishedAt: latest.publishAt, history };
    if (!row) return { dob: person.dob, body: { status: 'no_result', message: 'No marked answer sheet is on record for you. Contact the helpdesk if you sat the exam', ...common } };
    return { dob: person.dob, body: {
      status: 'published', ...common, marks: row.marks, rank: row.rank, candidates: latest.count, shift: row.score.shift,
      rawMarks: toMarks(row.score.quarters), correct: row.score.correct, wrong: row.score.wrong, blank: row.score.blank, dropped: row.score.dropped,
      provisionalRawMarks: toMarks(row.score.previousQuarters), changes: (row.score.changes as { before: number; after: number }[]).map((c) => ({ ...c, before: toMarks(c.before), after: toMarks(c.after) })),
      post: row.post, postTitle: row.postTitle, department: row.department, selectionCode: row.selectionCode,
      madeFrom: { keyRelease: latest.keyRelease, normalisationVersion: latest.normalisationVersion, normalisation: latest.parameters },
    } };
  }

  async sheetKey(examId: string, applicationId: string) {
    const latest = (await this.published(examId)).at(-1);
    if (!latest) return null;
    const [row] = await this.#db.select().from(resultRows).where(and(eq(resultRows.revisionId, latest.revisionId), eq(resultRows.applicationId, applicationId)));
    return row?.score.sheetKey ?? null;
  }

  /** A selection is valid only if the latest published revision still gives that person that post. */
  async checkSelection(code: string): Promise<'valid' | 'withdrawn' | 'not_genuine'> {
    if (!isGenuine(code)) return 'not_genuine';
    const [found] = await this.#db.select().from(resultRows).innerJoin(resultRevisions, eq(resultRevisions.revisionId, resultRows.revisionId)).where(eq(resultRows.selectionCode, code));
    if (!found) return 'not_genuine';
    const published = await this.published(found.result_revisions.examId);
    if (!published.some((r) => r.revisionId === found.result_rows.revisionId)) return 'not_genuine';
    const [now] = await this.#db.select().from(resultRows).where(and(eq(resultRows.revisionId, published.at(-1)!.revisionId), eq(resultRows.applicationId, found.result_rows.applicationId)));
    return now?.post === found.result_rows.post ? 'valid' : 'withdrawn';
  }
}

const query = z.object({ examId: z.uuid(), applicationNo: z.string().regex(/^SRB\d{6,9}$/i), dob: z.iso.date() });

export function resultRoutes(app: Express, reader: ResultReader, limiter: FailureLimiter, link: (key: string) => Promise<string>) {
  app.post('/results/lookup', async (req, res) => {
    const { examId, applicationNo, dob } = query.parse(req.body);
    res.setHeader('cache-control', 'no-store');
    const published = await reader.published(examId);
    // Decided before looking anyone up, so early requests cannot learn anything, not even who exists.
    if (published.length === 0) { res.json({ status: 'not_published' }); return; }
    const number = Number(applicationNo.slice(3));
    const key = `result:${examId}:${number}`;
    if (await limiter.blocked(key)) throw new HttpError(429, 'slow_down', 'Too many wrong attempts. Wait a minute and try again');
    const found = await reader.find(examId, number, published);
    if (!found || found.dob !== dob) {
      await limiter.failed(key);
      throw new HttpError(404, 'no_match', 'Application number and date of birth do not match');
    }
    res.json(found.body);
  });

  app.get('/results/:examId/my-sheet', allow('candidate'), async (req, res) => {
    const key = await reader.sheetKey(z.uuid().parse(req.params.examId), userOf(req).subject);
    if (!key) throw new HttpError(404, 'not_found', 'Your answer sheet is not available');
    res.json({ url: await link(key) });
  });

  app.get('/verify-selection/:code', async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.json({ status: await reader.checkSelection(String(req.params.code)) });
  });
}
