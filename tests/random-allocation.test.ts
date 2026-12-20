import { randomUUID } from 'node:crypto';
import * as fc from 'fast-check';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { Allocation } from '../src/services/allocation/domain.ts';
import { outbox } from '../src/shared/base-schema.ts';
import { testDatabase } from './helpers.ts';

/**
 * Invariants 2 and 3 under random sequences: people arrive, allocation runs (twice, and two at once),
 * centres lose seats or cancel. The rules are checked after every single step, on a real database.
 */
let t: Awaited<ReturnType<typeof testDatabase>>;
let allocation!: Allocation;
beforeAll(async () => {
  t = await testDatabase('allocation');
  const files = new Map<string, Uint8Array>();
  allocation = new Allocation(t.db, { put: async (k, b) => { files.set(k, b); }, get: async (k) => files.get(k)! }, () => new Date('2027-01-01T00:00:00Z'));
});
afterAll(() => t.drop());

const kinds = fc.record({ upper: fc.nat(4), ground: fc.nat(2), scribe: fc.nat(2) });
const action = fc.oneof(
  { weight: 4, arbitrary: fc.record({ do: fc.constant('arrive' as const), people: fc.array(fc.record({ need: fc.constantFrom('none' as const, 'none' as const, 'ground_floor' as const, 'scribe' as const), first: fc.nat(2) }), { minLength: 1, maxLength: 8 }) }) },
  { weight: 3, arbitrary: fc.record({ do: fc.constant('run' as const), seed: fc.nat(50) }) },
  { weight: 2, arbitrary: fc.record({ do: fc.constant('lose' as const), centre: fc.nat(3), shift: fc.constantFrom(1, 2), loss: kinds }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('cancel' as const), centre: fc.nat(3) }) },
);
let number = 100_000;
type Seat = { application_id: string; centre: string; shift: number; need: string; kind: string };

test('no centre is overfilled and nobody holds two seats, whatever happens in whatever order', async () => {
  await fc.assert(fc.asyncProperty(fc.array(action, { minLength: 3, maxLength: 14 }), fc.array(kinds, { minLength: 4, maxLength: 4 }), async (actions, sizes) => {
    const examId = randomUUID();
    await allocation.addCentres(examId, sizes.map((seats, i) => ({ code: `C${i}`, name: `Centre ${i}`, district: `D0${(i % 3) + 1}`, shifts: [1, 2], seats })));
    const seatsNow = async () => new Map((await t.pool.query<Seat>(`select s.application_id, s.centre, s.shift, s.kind, c.need from seats s join candidates c on c.application_id = s.application_id where s.exam_id = $1`, [examId])).rows.map((r) => [r.application_id, r]));
    let before = await seatsNow();

    for (const a of actions) {
      let mayMove: (s: Seat) => boolean = () => false;
      let mustNotExceed = Infinity;
      if (a.do === 'arrive') {
        await t.db.transaction(async (tx) => {
          for (const p of a.people) await allocation.addCandidate(tx, { applicationId: randomUUID(), examId, number: ++number, need: p.need, districts: [0, 1, 2].map((i) => `D0${((p.first + i) % 3) + 1}`), submittedAt: new Date(number * 1000) });
        });
      } else if (a.do === 'run') {
        const runs = await Promise.all([allocation.requestRun(examId, a.seed, 'test'), allocation.requestRun(examId, a.seed + 1, 'test')]);
        await Promise.all([...runs, ...runs].map((r) => allocation.run(r.id)));
        for (const r of runs) expect((await allocation.verifyRun(r.id)).identical).toBe(true);
      } else {
        const centre = `C${a.centre}`;
        mayMove = (s) => s.centre === centre && (a.do === 'cancel' || s.shift === a.shift);
        // Nobody moves unless there really is no seat left for them: at most one person per lost seat.
        if (a.do === 'lose') mustNotExceed = a.loss.upper + a.loss.ground + a.loss.scribe;
        await allocation.loseSeats(examId, centre, a.do === 'lose' ? a.shift : null, a.do === 'lose' ? a.loss : 'all', 'test', 'random test');
      }

      const { rows: [bad] } = await t.pool.query(`select
        (select count(*)::int from (select centre, shift from seats where exam_id = $1 group by 1, 2 having count(application_id) > count(*) filter (where not lost)) x) as overfull,
        (select count(*)::int from seats where exam_id = $1 and lost and application_id is not null) as on_lost_seat,
        (select count(*)::int from candidates c where exam_id = $1 and (status = 'seated') <> (select count(*) = 1 from seats s where s.application_id = c.application_id and s.centre = c.centre and s.shift = c.shift)) as not_exactly_one,
        (select count(*)::int from seats s join candidates c on c.application_id = s.application_id where s.exam_id = $1 and ((c.need = 'scribe' and s.kind <> 'scribe') or (c.need = 'ground_floor' and s.kind = 'upper'))) as need_not_met`, [examId]);
      expect(bad).toEqual({ overfull: 0, on_lost_seat: 0, not_exactly_one: 0, need_not_met: 0 });

      const after = await seatsNow();
      const moved = [...before.values()].filter((s) => { const n = after.get(s.application_id); return n?.centre !== s.centre || n?.shift !== s.shift; });
      expect(moved.every(mayMove)).toBe(true);
      expect(moved.length).toBeLessThanOrEqual(mustNotExceed);
      before = after;
    }
  }), { numRuns: 60, seed: Number(process.env.FC_SEED ?? 42) });
  await t.db.delete(outbox);
}, 60_000);
