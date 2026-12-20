import { z } from 'zod';
import type { Tx } from '../../shared/db.ts';
import type { Envelope } from '../../shared/events.ts';
import type { Scoring } from './domain.ts';

const base = { examId: z.uuid(), applicationId: z.uuid() };
const confirmed = z.object({ ...base, applicationNo: z.string() });
const seat = z.object({ ...base, shift: z.number().int(), seatVersion: z.number().int() });
const withdrawn = z.object({ ...base, seatVersion: z.number().int() });

export const handlers = (scoring: Scoring): Record<string, (tx: Tx, e: Envelope) => Promise<void>> => ({
  ApplicationConfirmed: (tx, e) => { const d = confirmed.parse(e.data); return scoring.learnNumber(tx, d.examId, d.applicationId, d.applicationNo); },
  SeatAssigned: (tx, e) => { const d = seat.parse(e.data); return scoring.learnSeat(tx, d.examId, d.applicationId, d.shift, d.seatVersion); },
  SeatWithdrawn: (tx, e) => { const d = withdrawn.parse(e.data); return scoring.learnSeat(tx, d.examId, d.applicationId, null, d.seatVersion); },
});
