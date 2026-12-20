import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { allocate, type Applicant, type SeatPool } from '../src/services/allocation/allocate.ts';
import { normalise, rank, select, type Scored } from '../src/services/results/merit.ts';
import { seededRandom } from '../src/shared/random.ts';

/** The two large calculations at the real size of the exam. The scenarios run the whole system with fewer people. */
const PEOPLE = 900_000;
const timed = <T>(what: string, work: () => T) => { const t = performance.now(); const result = work(); console.log(`${what}: ${Math.round(performance.now() - t)} ms`); return result; };
const district = (n: number) => `D${String(n + 1).padStart(2, '0')}`;

test('9 lakh applicants, 450 centres: nobody overfilled, every need met, the same result again', () => {
  const r = seededRandom(1);
  const pools: SeatPool[] = [];
  for (let c = 0; c < 450; c++) {
    const size = 500 + Math.floor(r() * 500);
    for (let shift = 1; shift <= 3; shift++) {
      const [ground, scribe] = [Math.floor(size * 0.12), Math.floor(size * 0.04)];
      let seat = 0;
      const seats = (n: number) => Array.from({ length: n }, () => ++seat);
      for (const [kind, n] of [['upper', size - ground - scribe], ['ground', ground], ['scribe', scribe]] as const) pools.push({ centre: `C${String(c).padStart(3, '0')}`, district: district(c % 30), shift, kind, seats: seats(n) });
    }
  }
  const people: Applicant[] = Array.from({ length: PEOPLE }, (_, i) => {
    const districts = new Set<string>();
    while (districts.size < 3) districts.add(district(Math.floor(r() * 30)));
    const x = r();
    return { id: `a${i}`, number: i, submittedAt: i, need: x < 0.01 ? 'scribe' : x < 0.04 ? 'ground_floor' : 'none', districts: [...districts] };
  });

  const first = timed('allocation of 9 lakh', () => allocate(people, pools, 7));
  expect(first.unplaced).toEqual([]);
  const free = new Map<string, string>(pools.flatMap((p) => p.seats.map((s) => [`${p.centre}|${p.shift}|${s}`, p.kind] as const)));
  const need = new Map(people.map((p) => [p.id, p.need]));
  let wrong = 0;
  for (const p of first.placed) {
    const key = `${p.centre}|${p.shift}|${p.seat}`;
    const kind = free.get(key);
    // Each seat exists, is taken once, and suits the person.
    if (!free.delete(key) || (need.get(p.id) === 'scribe' && kind !== 'scribe') || (need.get(p.id) === 'ground_floor' && kind === 'upper')) wrong++;
  }
  expect(wrong).toBe(0);
  expect(new Set(first.placed.map((p) => p.id)).size).toBe(PEOPLE);

  const checksum = (list: typeof first.placed) => { const h = createHash('sha256'); for (const p of list) h.update(`${p.id}|${p.centre}|${p.shift}|${p.seat};`); return h.digest('hex'); };
  // Even when the same data arrives in another order.
  expect(checksum(allocate(people.toReversed(), pools.toReversed(), 7).placed)).toBe(checksum(first.placed));
}, 60_000);

test('9 lakh marks are normalised, ranked and matched to 3,200 posts', () => {
  const r = seededRandom(2);
  const scored: Scored[] = Array.from({ length: PEOPLE }, (_, i) => ({ id: `a${i}`, shift: 1 + (i % 3), quarters: Math.floor(r() * 750) - 150, wrong: Math.floor(r() * 150), dob: `19${80 + Math.floor(r() * 20)}-01-01`, number: i }));
  const posts = Array.from({ length: 40 }, (_, i) => ({ code: `P${i}`, vacancies: 80 }));
  const { ranked, chosen } = timed('merit list of 9 lakh', () => {
    const list = rank(scored, normalise(scored).marks);
    return { ranked: list, chosen: select(list.map((s) => ({ id: s.id, posts: [`P${s.number % 40}`, `P${(s.number + 1) % 40}`] })), posts) };
  });
  expect(ranked).toHaveLength(PEOPLE);
  expect(ranked.every((s, i) => s.rank === i + 1 && (i === 0 || Number(ranked[i - 1]!.marks) >= Number(s.marks)))).toBe(true);
  expect(chosen.size).toBe(3200);
}, 60_000);
