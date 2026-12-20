import { expect, test } from 'vitest';
import { scoreSheet, whatChanged, type KeyItem } from '../src/services/scoring/marks.ts';
import { drawSheet, readSheet, UnreadableSheet } from '../src/shared/sheet-image.ts';

const key = (text: string): KeyItem[] => text.split(' ').map((k) => (k === 'x' ? { accept: '', dropped: true } : { accept: k, dropped: false }));

// Marks are in quarters: +1 is 4, −0.25 is −1.
test('correct +1, wrong −0.25, blank 0', () => {
  // Two right, one wrong, one blank: 2 − 0.25 = 1.75
  expect(scoreSheet('AB.C', key('A B C D'))).toEqual({ quarters: 7, correct: 2, wrong: 1, blank: 1, dropped: 0 });
});

test('a dropped question gives everyone +1, whether right, wrong or blank, and is never a wrong answer', () => {
  for (const answer of ['A', 'D', '.', '*']) expect(scoreSheet(answer, key('x'))).toEqual({ quarters: 4, correct: 0, wrong: 0, blank: 0, dropped: 1 });
});

test('a question with two correct answers accepts either', () => {
  expect(scoreSheet('A', key('AC')).quarters).toBe(4);
  expect(scoreSheet('C', key('AC')).quarters).toBe(4);
  expect(scoreSheet('B', key('AC')).quarters).toBe(-1);
});

test('marking two options counts as wrong, even if both are accepted', () => {
  expect(scoreSheet('*', key('AC'))).toMatchObject({ quarters: -1, wrong: 1 });
});

test('each change of mark is explained by question', () => {
  // Q1 A→B, Q2 unchanged, Q3 dropped, Q4 now accepts C as well.
  expect(whatChanged('ABDC', key('A B C A'), key('B B x AC'))).toEqual([
    { question: 1, answer: 'A', before: 4, after: -1, reason: 'The correct answer changed from A to B' },
    { question: 3, answer: 'D', before: -1, after: 4, reason: 'The question was dropped, so everyone gets the mark' },
    { question: 4, answer: 'C', before: -1, after: 4, reason: 'The correct answer changed from A to A or C' },
  ]);
});

const answers = Array.from({ length: 150 }, (_, i) => 'ABCD.*'[i % 6]).join('');
test('a drawn sheet reads back exactly', () => {
  expect(readSheet(drawSheet({ roll: 100123, shift: 2, answers }))).toEqual({ roll: 100123, shift: 2, answers });
});

test('a faint sheet is reported as unreadable, never guessed', () => {
  expect(() => readSheet(drawSheet({ roll: 100123, shift: 2, answers }, { faint: true }))).toThrow(UnreadableSheet);
});

test('a damaged file is reported as corrupt', () => {
  const image = drawSheet({ roll: 1, shift: 1, answers });
  expect(() => readSheet(image.slice(0, image.length / 2))).toThrow(/corrupt/);
  expect(() => readSheet(new Uint8Array([1, 2, 3]))).toThrow(/corrupt/);
});
