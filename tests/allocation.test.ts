import { expect, test } from 'vitest';
import { allocate, whoStays, type Applicant, type SeatPool } from '../src/services/allocation/allocate.ts';

const person = (no: number, over: Partial<Applicant> = {}): Applicant => ({
  id: `a${no}`, number: no, submittedAt: no * 1000, need: 'none', districts: ['D01', 'D02', 'D03'], ...over,
});
const pool = (centre: string, district: string, shift: number, kind: SeatPool['kind'], count: number): SeatPool =>
  ({ centre, district, shift, kind, seats: Array.from({ length: count }, (_, i) => i + 1) });
const where = (r: ReturnType<typeof allocate>, id: string) => r.placed.find((p) => p.id === id)?.centre ?? null;

test('earlier applicants get their first preference; later ones get the next', () => {
  const r = allocate([person(3), person(1), person(2)], [pool('C1', 'D01', 1, 'upper', 2), pool('C2', 'D02', 1, 'upper', 5)], 7);
  expect([where(r, 'a1'), where(r, 'a2'), where(r, 'a3')]).toEqual(['C1', 'C1', 'C2']);
});

test('a first preference beats an earlier application that only has this district second', () => {
  // a1 applied first but prefers D01, which is full for them; a2 wants D02 first.
  const people = [person(0, { districts: ['D01', 'D03', 'D04'] }), person(1), person(2, { districts: ['D02', 'D01', 'D03'] })];
  const r = allocate(people, [pool('C1', 'D01', 1, 'upper', 1), pool('C2', 'D02', 1, 'upper', 1), pool('C3', 'D03', 1, 'upper', 5)], 7);
  expect([where(r, 'a0'), where(r, 'a1'), where(r, 'a2')]).toEqual(['C1', 'C3', 'C2']);
});

test('ground-floor and scribe seats go to those who need them, even when they applied last', () => {
  const people = [person(1), person(2), person(3, { need: 'ground_floor' }), person(4, { need: 'scribe' })];
  const r = allocate(people, [pool('C1', 'D01', 1, 'upper', 1), pool('C1', 'D01', 1, 'ground', 1), pool('C1', 'D01', 1, 'scribe', 1), pool('C2', 'D02', 1, 'upper', 5)], 7);
  expect(r.placed.find((p) => p.id === 'a3')).toMatchObject({ centre: 'C1', kind: 'ground' });
  expect(r.placed.find((p) => p.id === 'a4')).toMatchObject({ centre: 'C1', kind: 'scribe' });
  expect(where(r, 'a2')).toBe('C2');
});

test('someone who needs a scribe is never given a seat without one', () => {
  const r = allocate([person(1, { need: 'scribe' })], [pool('C1', 'D01', 1, 'upper', 9), pool('C1', 'D01', 1, 'ground', 9)], 7);
  expect(r.placed).toEqual([]);
  expect(r.unplaced).toEqual(['a1']);
});

test('when all three districts are full another district is used and flagged; when the state is full nobody is squeezed in', () => {
  const r = allocate([person(1), person(2), person(3)], [pool('C1', 'D01', 1, 'upper', 1), pool('C9', 'D09', 1, 'upper', 1)], 7);
  expect(r.placed.find((p) => p.id === 'a1')!.outsidePreference).toBe(false);
  expect(r.placed.find((p) => p.id === 'a2')).toMatchObject({ centre: 'C9', outsidePreference: true });
  expect(r.unplaced).toEqual(['a3']);
});

test('the order the data arrives in makes no difference', () => {
  const people = Array.from({ length: 300 }, (_, i) => person(i, { need: i % 17 === 0 ? 'ground_floor' : 'none', submittedAt: Math.floor(i / 5) }));
  const pools = [1, 2, 3].flatMap((s) => ['C1', 'C2', 'C3'].flatMap((c, i) => [pool(c, `D0${i + 1}`, s, 'upper', 30), pool(c, `D0${i + 1}`, s, 'ground', 5)]));
  expect(allocate(people.toReversed(), pools.toReversed(), 7)).toEqual(allocate(people, pools, 7));
});

test('candidates are spread over shifts rather than filling the first', () => {
  const r = allocate(Array.from({ length: 900 }, (_, i) => person(i)), [1, 2, 3].map((s) => pool('C1', 'D01', s, 'upper', 900)), 7);
  for (const shift of [1, 2, 3]) expect(r.placed.filter((p) => p.shift === shift).length).toBeGreaterThan(240);
});

test('a centre that loses seats keeps the earliest applicants, and only the excess leave', () => {
  const people = [1, 2, 3, 4, 5].map((n) => person(n));
  expect(whoStays(people, { upper: 3, ground: 0, scribe: 0 }).map((p) => p.id)).toEqual(['a1', 'a2', 'a3']);
});

test('losing ground-floor seats does not push out someone who needs one while others can go upstairs', () => {
  const people = [person(1), person(2), person(3, { need: 'ground_floor' })];
  expect(whoStays(people, { upper: 2, ground: 1, scribe: 0 })).toHaveLength(3);
  expect(whoStays(people, { upper: 1, ground: 1, scribe: 0 }).map((p) => p.id).sort()).toEqual(['a1', 'a3']);
});
