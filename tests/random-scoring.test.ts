import { createHash, randomUUID } from 'node:crypto';
import * as fc from 'fast-check';
import { asc, gt } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { Scoring } from '../src/services/scoring/domain.ts';
import { outbox } from '../src/shared/base-schema.ts';
import { drawSheet } from '../src/shared/sheet-image.ts';
import { testDatabase } from './helpers.ts';

/**
 * Invariant 4 under random sequences: sheets are uploaded again and again, some bad; attendance comes late and out of order;
 * keys are released at any moment; jobs run in any order, several at once, and more than once.
 */
let t: Awaited<ReturnType<typeof testDatabase>>;
let scoring!: Scoring;
beforeAll(async () => {
  t = await testDatabase('scoring');
  const files = new Map<string, Uint8Array>();
  scoring = new Scoring(t.db, { put: async (k, b) => { files.set(k, b); }, get: async (k) => files.get(k)!, link: async (k) => k }, () => new Date('2027-01-01T00:00:00Z'));
});
afterAll(() => t.drop());

const PEOPLE = 6;
const who = fc.nat(PEOPLE - 1);
const action = fc.oneof(
  { weight: 5, arbitrary: fc.record({ do: fc.constant('upload' as const), who: fc.array(who, { minLength: 1, maxLength: 4 }), look: fc.constantFrom('good' as const, 'good' as const, 'good' as const, 'changed' as const, 'corrupt' as const, 'faint' as const) }) },
  { weight: 4, arbitrary: fc.record({ do: fc.constant('attend' as const), who, present: fc.boolean(), minute: fc.nat(59) }) },
  { weight: 2, arbitrary: fc.record({ do: fc.constant('key' as const), final: fc.boolean(), accept: fc.constantFrom('A', 'B', 'AB') }) },
  { weight: 5, arbitrary: fc.record({ do: fc.constant('jobs' as const), pick: fc.array(fc.nat(1000), { minLength: 1, maxLength: 6 }) }) },
  { weight: 2, arbitrary: fc.record({ do: fc.constant('review' as const), pick: fc.nat(1000) }) },
);
let roll = 400_000;
const pictures = new Map<string, Uint8Array>();
function picture(number: number, shift: number, look: string) {
  const key = `${number}:${look}`;
  if (!pictures.has(key)) {
    const image = drawSheet({ roll: number, shift, answers: (look === 'changed' ? 'B' : 'A').repeat(150) }, { faint: look === 'faint' });
    pictures.set(key, look === 'corrupt' ? image.slice(0, 200) : image);
  }
  return pictures.get(key)!;
}

test('no sheet is lost or scored twice, whatever happens in whatever order', async () => {
  let seen = 0;
  await fc.assert(fc.asyncProperty(fc.array(action, { minLength: 5, maxLength: 22 }), async (actions) => {
    const examId = randomUUID();
    const people = Array.from({ length: PEOPLE }, (_, i) => ({ id: randomUUID(), number: ++roll, shift: (i % 3) + 1 }));
    await t.db.transaction(async (tx) => { for (const p of people) { await scoring.learnSeat(tx, examId, p.id, p.shift, 1); await scoring.learnNumber(tx, examId, p.id, `SRB${p.number}`); } });
    const jobs: { queue: string; data: Record<string, unknown> }[] = [];
    const collect = async () => {
      const rows = await t.db.select().from(outbox).where(gt(outbox.seq, seen)).orderBy(asc(outbox.seq));
      if (rows.length) seen = rows.at(-1)!.seq;
      jobs.push(...rows.filter((r) => r.kind === 'job').map((r) => ({ queue: r.destination, data: r.envelope.data })));
    };
    const run = (j: (typeof jobs)[number]) => scoring.runJob(j.queue, j.data);
    const taken = new Set<string>();

    for (const a of actions) {
      await collect();
      if (a.do === 'upload') {
        const list = [...new Set(a.who)].map((i) => ({ serial: `P${people[i]!.number}`, image: picture(people[i]!.number, people[i]!.shift, a.look) }));
        const { batchId, missing } = await scoring.startBatch(examId, 'H1', randomUUID(), list.map((s) => ({ serial: s.serial, sha256: createHash('sha256').update(s.image).digest('hex') })));
        // Every missing sheet is sent twice at the same moment, as a nervous client would.
        await Promise.all([...missing, ...missing].map((serial) => scoring.receiveSheet(batchId, serial, list.find((s) => s.serial === serial)!.image)));
        list.forEach((s) => taken.add(s.serial));
      } else if (a.do === 'attend') {
        const p = people[a.who]!;
        await scoring.recordAttendance(examId, [{ applicationNo: `SRB${p.number}`, shift: p.shift, present: a.present, recordedAt: new Date(Date.UTC(2027, 0, 1, 9, a.minute)) }]);
      } else if (a.do === 'key') {
        const key = Array.from({ length: 150 }, () => ({ accept: a.accept, dropped: false }));
        const release = scoring.releaseKey(examId, a.final ? 'final' : 'provisional', { 1: key, 2: key, 3: key }, 'random test', 'test');
        await Promise.all([release, ...jobs.slice(-3).map(run)]);
      } else if (a.do === 'jobs' && jobs.length) await Promise.all(a.pick.map((n) => run(jobs[n % jobs.length]!)));
      else if (a.do === 'review') {
        const open = await scoring.listReviews(examId);
        const r = open[a.pick % (open.length || 1)];
        if (r) await scoring.resolve(r.id, r.reason === 'different_image' && a.pick % 2 ? { action: 'use_new' } : { action: 'reject' }, 'reviewer');
      }

      const { rows: [bad] } = await t.pool.query(`select
        (select count(*)::int from (select serial from sheets where exam_id = $1 group by serial having count(*) > 1) x) as two_rows_for_one_paper,
        (select count(*)::int from (select c.application_id, c.release_id from scores c join sheets s on s.id = c.sheet_id where s.exam_id = $1 and not c.voided group by 1, 2 having count(*) > 1) x) as scored_twice,
        (select count(*)::int from scores c join sheets s on s.id = c.sheet_id where s.exam_id = $1 and not c.voided and s.status <> 'accepted') as scored_but_not_accepted,
        (select count(*)::int from sheets s join attendance a on a.application_id = s.application_id where s.exam_id = $1 and s.status = 'accepted' and not a.present) as accepted_but_absent`, [examId]);
      expect(bad).toEqual({ two_rows_for_one_paper: 0, scored_twice: 0, scored_but_not_accepted: 0, accepted_but_absent: 0 });
    }

    // Now let everything that is queued finish. Nothing may be left behind.
    for (let done = 0; ;) { await collect(); if (done === jobs.length) break; const part = jobs.slice(done); done = jobs.length; await Promise.all(part.map(run)); }
    const r = await scoring.readiness(examId);
    expect(r.unread).toBe(0);
    if (r.release) expect(r.scored).toBe(r.accepted);
    if (r.ready) expect(r.release!.status).toBe('complete');
    const { rows } = await t.pool.query<{ serial: string }>('select serial from sheets where exam_id = $1', [examId]);
    expect(new Set(rows.map((x) => x.serial.split('#')[0]))).toEqual(taken);
  }), { numRuns: 60, seed: Number(process.env.FC_SEED ?? 42) });
}, 60_000);
