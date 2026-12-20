import * as fc from 'fast-check';
import { expect, test } from 'vitest';
import { allocate, whoStays, type Applicant, type SeatPool } from '../src/services/allocation/allocate.ts';

const need = fc.constantFrom('none' as const, 'none' as const, 'ground_floor' as const, 'scribe' as const);
const applicants = fc.array(fc.record({
  submittedAt: fc.integer({ min: 0, max: 20 }), need,
  districts: fc.uniqueArray(fc.constantFrom('D1', 'D2', 'D3', 'D4', 'D5'), { minLength: 3, maxLength: 3 }),
}), { maxLength: 80 }).map((list) => list.map((a, i): Applicant => ({ ...a, id: `a${i}`, number: i })));
const pools = fc.array(fc.tuple(fc.nat(6), fc.nat(12), fc.nat(4), fc.nat(3)), { minLength: 1, maxLength: 12 }).map((rows) => {
  const out = new Map<string, SeatPool>();
  rows.forEach(([c, upper, ground, scribe], i) => {
    const shift = (i % 3) + 1;
    for (const [kind, n] of [['upper', upper], ['ground', ground], ['scribe', scribe]] as const)
      out.set(`${c}|${shift}|${kind}`, { centre: `C${c}`, district: `D${(c % 5) + 1}`, shift, kind, seats: Array.from({ length: n }, (_, s) => s + 1) });
  });
  return [...out.values()];
});
const suits = { none: ['upper', 'ground', 'scribe'], ground_floor: ['ground', 'scribe'], scribe: ['scribe'] };

test('for any applicants and centres: no overfill, one seat each, needs met, repeatable, and nobody left out while a suitable seat is free', () => {
  fc.assert(fc.property(applicants, pools, fc.nat(), (people, seats, seed) => {
    const r = allocate(people, seats, seed);
    expect(new Set(r.placed.map((p) => `${p.centre}|${p.shift}|${p.kind}|${p.seat}`)).size).toBe(r.placed.length);
    for (const s of seats) expect(r.placed.filter((p) => p.centre === s.centre && p.shift === s.shift && p.kind === s.kind).length).toBeLessThanOrEqual(s.seats.length);
    expect([...r.placed.map((p) => p.id), ...r.unplaced].sort()).toEqual(people.map((a) => a.id).sort());
    const needOf = new Map(people.map((a) => [a.id, a.need]));
    for (const p of r.placed) expect(suits[needOf.get(p.id)!]).toContain(p.kind);
    const free = (kind: string) => seats.filter((s) => s.kind === kind).reduce((n, s) => n + s.seats.length, 0) - r.placed.filter((p) => p.kind === kind).length;
    for (const id of r.unplaced) for (const kind of suits[needOf.get(id)!]) expect(free(kind)).toBe(0);
    expect(allocate(people.toReversed(), seats.toReversed(), seed)).toEqual(r);
  }), { numRuns: 1500 });
});

test('for any seat loss: those who leave are exactly the number who no longer fit', () => {
  fc.assert(fc.property(applicants, fc.nat(40), fc.nat(10), fc.nat(6), (people, upper, ground, scribe) => {
    const kept = whoStays(people, { upper, ground, scribe });
    // The most that can fit, worked out by seating the most demanding needs first.
    const count = (n: string) => people.filter((p) => p.need === n).length;
    const s = Math.min(count('scribe'), scribe);
    const g = Math.min(count('ground_floor'), ground + scribe - s);
    const n = Math.min(count('none'), upper + ground + scribe - s - g);
    expect(kept.length).toBe(s + g + n);
  }), { numRuns: 1500 });
});
