import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { tokenFor } from '../../shared/card-token.ts';
import type { Tx } from '../../shared/db.ts';
import type { Envelope } from '../../shared/events.ts';
import { raiseAlert } from '../../shared/inbox.ts';
import { emit } from '../../shared/outbox.ts';
import { resultPeople, resultRevisions, resultRows } from './schema.ts';

const n = z.number().int();
const person = z.object({ examId: z.string(), applicationId: z.string(), applicationNo: z.string(), dob: z.string() });
const header = z.object({ examId: z.string(), revisionId: z.string(), number: n, publishAt: z.coerce.date(), reason: z.string(), count: n, checksum: z.string(), keyRelease: n, normalisationVersion: n, parameters: z.unknown() });
const rows = z.object({ examId: z.string(), revisionId: z.string(), rows: z.array(z.object({
  applicationId: z.string(), rank: n, marks: z.string(), post: z.string().nullable(), postTitle: z.string().nullish(), department: z.string().nullish(),
  score: z.object({ sheetKey: z.string(), shift: n, quarters: n, correct: n, wrong: n, blank: n, dropped: n, previousQuarters: n.nullable(), changes: z.array(z.unknown()) }) })) });
const held = z.object({ examId: z.string(), revisionId: z.string() });

export const resultHandlers = (now: () => Date): Record<string, (tx: Tx, e: Envelope) => Promise<void>> => ({
  ApplicationConfirmed: async (tx, e) => {
    const { applicationNo, ...p } = person.parse(e.data);
    await tx.insert(resultPeople).values({ ...p, number: Number(applicationNo.replace(/\D/g, '')) }).onConflictDoNothing();
  },
  RevisionApproved: async (tx, e) => {
    const h = header.parse(e.data);
    await lockRevision(tx, h.revisionId);
    // Keeps the state, so a hold that arrived first still stands.
    await tx.insert(resultRevisions).values(h).onConflictDoUpdate({ target: resultRevisions.revisionId, set: h });
    await finishLoading(tx, h.revisionId, e.traceId, now());
  },
  RevisionRows: async (tx, e) => {
    const { examId, revisionId, rows: list } = rows.parse(e.data);
    await lockRevision(tx, revisionId);
    await tx.insert(resultRevisions).values({ revisionId, examId }).onConflictDoNothing();
    await tx.insert(resultRows).values(list.map((r) => ({ ...r, revisionId, selectionCode: r.post ? tokenFor(`${revisionId}:${r.applicationId}`) : null }))).onConflictDoNothing();
    await finishLoading(tx, revisionId, e.traceId, now());
  },
  RevisionHeld: async (tx, e) => {
    const { examId, revisionId } = held.parse(e.data);
    await lockRevision(tx, revisionId);
    await tx.insert(resultRevisions).values({ revisionId, examId, state: 'held' }).onConflictDoUpdate({ target: resultRevisions.revisionId, set: { state: 'held' } });
  },
});

const lockRevision = (tx: Tx, revisionId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${revisionId}, 0))`);

/** A list counts as loaded only when it is complete and its checksum matches the one that was approved. */
async function finishLoading(tx: Tx, revisionId: string, traceId: string, at: Date) {
  const [r] = await tx.select().from(resultRevisions).where(eq(resultRevisions.revisionId, revisionId));
  if (!r || r.state !== 'loading' || r.count === null) return;
  const [have] = await tx.select({ n: sql<number>`count(*)::int` }).from(resultRows).where(eq(resultRows.revisionId, revisionId));
  if (have!.n !== r.count) return;
  const [sum] = (await tx.execute<{ checksum: string }>(sql`select encode(sha256(convert_to(coalesce(string_agg(application_id || ':' || marks || ':' || rank || ':' || coalesce(post, ''), ',' order by application_id collate "C"), ''), 'UTF8')), 'hex') as checksum
    from result_rows where revision_id = ${revisionId}`)).rows;
  if (sum!.checksum !== r.checksum) {
    await raiseAlert(tx, { kind: 'result-checksum', summary: `Result revision ${r.number} does not match what was approved. It stays closed`, detail: { revisionId }, traceId });
    return;
  }
  await tx.update(resultRevisions).set({ state: 'loaded' }).where(eq(resultRevisions.revisionId, revisionId));
  await emit(tx, { type: 'RevisionLoaded', aggregateId: revisionId, occurredAt: at, data: { examId: r.examId, revisionId, count: r.count, checksum: r.checksum } });
}
