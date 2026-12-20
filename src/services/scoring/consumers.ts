import { z } from 'zod';
import type { Tx } from '../../shared/db.ts';
import type { Envelope } from '../../shared/events.ts';
import type { Scoring } from './domain.ts';
import type { Objections } from './objections.ts';

const base = { examId: z.uuid(), applicationId: z.uuid() };
const confirmed = z.object({ ...base, applicationNo: z.string() });
const seat = z.object({ ...base, shift: z.number().int(), seatVersion: z.number().int() });
const withdrawn = z.object({ ...base, seatVersion: z.number().int() });
const fee = z.object({ purpose: z.string(), referenceId: z.uuid(), reason: z.string().optional() });

export const handlers = (scoring: Scoring, objections: Objections): Record<string, (tx: Tx, e: Envelope) => Promise<void>> => ({
  ApplicationConfirmed: (tx, e) => { const d = confirmed.parse(e.data); return scoring.learnNumber(tx, d.examId, d.applicationId, d.applicationNo); },
  SeatAssigned: (tx, e) => { const d = seat.parse(e.data); return scoring.learnSeat(tx, d.examId, d.applicationId, d.shift, d.seatVersion); },
  SeatWithdrawn: (tx, e) => { const d = withdrawn.parse(e.data); return scoring.learnSeat(tx, d.examId, d.applicationId, null, d.seatVersion); },
  PaymentConfirmed: async (tx, e) => { const d = fee.parse(e.data); if (d.purpose === 'objection') await objections.paid(tx, d.referenceId); },
  FeeExpired: async (tx, e) => { const d = fee.parse(e.data); if (d.purpose === 'objection') await objections.lapsed(tx, d.referenceId); },
  RefundCompleted: async (tx, e) => { const d = fee.parse(e.data); if (d.purpose === 'objection' && d.reason === 'objection_upheld') await objections.refunded(tx, d.referenceId); },
});
