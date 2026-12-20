import { expect, test } from 'vitest';
import { normalise, rank, select } from '../src/services/results/merit.ts';

const s = (id: string, shift: number, marks: number, over = {}) => ({ id, shift, quarters: marks * 4, wrong: 0, dob: '1998-01-01', number: Number(id.slice(1)), ...over });

test('normalised marks follow the formula', () => {
  // Shift 1: mean 15, SD 5. Shift 2: mean 40, SD 10. Overall: mean 27.5, SD √218.75 = 14.790199…
  // Everyone is exactly one SD from their shift mean: 27.5 ± 14.790199… = 42.29 and 12.71.
  const r = normalise([s('a1', 1, 10), s('a2', 1, 20), s('a3', 2, 30), s('a4', 2, 50)]);
  expect(r.marks).toEqual(new Map([['a1', '12.71'], ['a2', '42.29'], ['a3', '12.71'], ['a4', '42.29']]));
  expect(r.parameters.shifts[1]).toMatchObject({ count: 2, mean: '15', sd: '5' });
});

test('halves round up, and negative marks are handled', () => {
  // One shift: normalised equals raw. Mean and SD cancel out.
  const r = normalise([s('a1', 1, -0.25), s('a2', 1, 1.75), s('a3', 1, 3)]);
  expect([...r.marks.values()]).toEqual(['-0.25', '1.75', '3.00']);
});

test('a shift where everyone scored the same does not divide by zero', () => {
  // Overall mean of 5, 5, 10, 20 is 10.
  const r = normalise([s('a1', 1, 5), s('a2', 1, 5), s('a3', 2, 10), s('a4', 2, 20)]);
  expect(r.marks.get('a1')).toBe('10.00');
});

test('ties go to fewer wrong answers, then the older candidate, then the lower application number', () => {
  const people = [
    s('a4', 1, 0, { wrong: 2, dob: '1990-01-01' }), s('a3', 1, 0, { wrong: 1, dob: '1999-01-01' }),
    s('a2', 1, 0, { wrong: 1, dob: '1995-01-01' }), s('a1', 1, 0, { wrong: 1, dob: '1999-01-01' }), s('a5', 1, 0, { wrong: 9 }),
  ];
  const marks = new Map([['a1', '50.00'], ['a2', '50.00'], ['a3', '50.00'], ['a4', '50.00'], ['a5', '100.00']]);
  expect(rank(people, marks).map((p) => [p.id, p.rank])).toEqual([['a5', 1], ['a2', 2], ['a1', 3], ['a3', 4], ['a4', 5]]);
});

test('posts are filled in merit order by each candidate\'s own preferences', () => {
  const posts = [{ code: 'P1', vacancies: 1 }, { code: 'P2', vacancies: 1 }];
  expect(select([{ id: 'a1', posts: ['P1', 'P2'] }, { id: 'a2', posts: ['P1'] }, { id: 'a3', posts: ['P1', 'P2'] }, { id: 'a4', posts: ['P2'] }], posts))
    .toEqual(new Map([['a1', 'P1'], ['a3', 'P2']]));
});
