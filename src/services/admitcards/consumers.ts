import { z } from 'zod';
import type { Tx } from '../../shared/db.ts';
import type { Envelope } from '../../shared/events.ts';
import type { AdmitCards } from './domain.ts';

const base = { examId: z.uuid(), applicationId: z.uuid() };
const confirmed = z.object({ ...base, applicationNo: z.string(), name: z.string(), photoKey: z.string().nullable(), photoVersion: z.number().int() });
const photo = z.object({ ...base, photoKey: z.string(), photoVersion: z.number().int() });
const seat = z.object({ ...base, centre: z.string(), centreName: z.string(), district: z.string(), shift: z.number().int(), seatVersion: z.number().int() });
const withdrawn = z.object({ ...base, seatVersion: z.number().int() });

export const handlers = (cards: AdmitCards): Record<string, (tx: Tx, e: Envelope) => Promise<void>> => ({
  ApplicationConfirmed: async (tx, e) => {
    const { examId, applicationId, applicationNo, name, photoKey, photoVersion } = confirmed.parse(e.data);
    await cards.update(tx, examId, applicationId, { person: { applicationNo, name }, photo: { photoKey, photoVersion } });
  },
  PhotoUpdated: async (tx, e) => {
    const { examId, applicationId, ...news } = photo.parse(e.data);
    await cards.update(tx, examId, applicationId, { photo: news });
  },
  SeatAssigned: async (tx, e) => {
    const { examId, applicationId, ...news } = seat.parse(e.data);
    await cards.update(tx, examId, applicationId, { seat: news });
  },
  SeatWithdrawn: async (tx, e) => {
    const { examId, applicationId, seatVersion } = withdrawn.parse(e.data);
    await cards.update(tx, examId, applicationId, { seat: { centre: null, centreName: null, district: null, shift: null, seatVersion } });
  },
});
