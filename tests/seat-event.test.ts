import { expect, test } from 'vitest';
import { PermanentError, toEnvelope } from '../src/shared/events.ts';
import { readSeat, writeSeat } from '../src/shared/seat-event.ts';

const seat = { examId: '00000000-0000-4000-8000-000000000001', applicationId: '00000000-0000-4000-8000-000000000002', shift: 2, seatVersion: 3, venue: { code: 'C1', name: 'Centre 1', district: 'D01' } };
const envelope = (version: number, data: object) => toEnvelope({ type: 'SeatAssigned', version, aggregateId: 'x', occurredAt: new Date(), data: { ...data } });

test.each([[1, 1], [1, 2], [2, 1], [2, 2]])('a writer on version %i is understood by a reader on version %i', (writes, reads) => {
  const { version, data } = writeSeat({ ...seat, why: 'allocated', reason: null }, writes);
  expect(version).toBe(writes);
  expect(readSeat(envelope(version, data), reads)).toEqual(seat);
});

test('a version nobody can read goes straight to the dead-letter queue instead of being guessed at', () => {
  expect(() => readSeat(envelope(3, { place: 'C1' }), 2)).toThrow(PermanentError);
});
