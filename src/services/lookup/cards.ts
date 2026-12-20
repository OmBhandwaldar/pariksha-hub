import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../shared/db.ts';
import type { Envelope } from '../../shared/events.ts';
import { cardStatus, issuedCards } from './schema.ts';

const seat = z.object({ examId: z.string(), applicationId: z.string(), seatVersion: z.number().int() });
const queued = z.object({ examId: z.string(), cards: z.array(z.object({ applicationId: z.string(), cardVersion: z.number().int() })) });
const issued = z.object({ examId: z.string(), applicationId: z.string(), cardVersion: z.number().int(), seatVersion: z.number().int(), token: z.string(), objectKey: z.string() });
type Versions = { applicationId: string; examId: string; seatVersion?: number; queuedVersion?: number; readyVersion?: number };

async function raise(tx: Tx, rows: Versions[]) {
  // A fixed order stops two batches from locking the same rows the other way round.
  const ordered = rows.toSorted((a, b) => (a.applicationId < b.applicationId ? -1 : 1));
  await tx.insert(cardStatus).values(ordered).onConflictDoUpdate({
    target: cardStatus.applicationId,
    set: {
      seatVersion: sql`greatest(${cardStatus.seatVersion}, excluded.seat_version)`,
      queuedVersion: sql`greatest(${cardStatus.queuedVersion}, excluded.queued_version)`,
      readyVersion: sql`greatest(${cardStatus.readyVersion}, excluded.ready_version)`,
      updatedAt: sql`now()`,
    },
  });
}

/** Seat news comes straight from Allocation, so an old card stops being valid even if Admit Cards is down. */
export const cardHandlers = (): Record<string, (tx: Tx, e: Envelope) => Promise<void>> => ({
  SeatAssigned: (tx, e) => raise(tx, [seat.parse(e.data)]),
  SeatWithdrawn: (tx, e) => raise(tx, [seat.parse(e.data)]),
  CardsQueued: (tx, e) => {
    const { examId, cards } = queued.parse(e.data);
    return raise(tx, cards.map((c) => ({ examId, applicationId: c.applicationId, queuedVersion: c.cardVersion })));
  },
  CardIssued: async (tx, e) => {
    const c = issued.parse(e.data);
    await tx.insert(issuedCards).values({ token: c.token, applicationId: c.applicationId, version: c.cardVersion, seatVersion: c.seatVersion, objectKey: c.objectKey }).onConflictDoNothing();
    await raise(tx, [{ examId: c.examId, applicationId: c.applicationId, readyVersion: c.cardVersion }]);
  },
});
