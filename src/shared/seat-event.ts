import { z } from 'zod';
import { PermanentError, type Envelope } from './events.ts';

/**
 * SeatAssigned has two shapes. Version 1 has centre, centreName and district side by side. Version 2 groups them in "venue".
 * A version 2 event still carries the version 1 fields, so services that have not been upgraded keep working.
 * The old fields can go once every reader understands version 2.
 */
const int = z.number().int();
const common = { examId: z.uuid(), applicationId: z.uuid(), shift: int, seatVersion: int };
const v1 = z.object({ ...common, centre: z.string(), centreName: z.string(), district: z.string() });
const v2 = z.object({ ...common, venue: z.object({ code: z.string(), name: z.string(), district: z.string() }) });
export type Seat = z.infer<typeof v2>;

export const writeSeat = (seat: Seat & { why: string; reason: string | null }, version = Number(process.env.SEAT_EVENT_WRITES ?? 2)) => {
  const { venue, ...rest } = seat;
  const old = { ...rest, centre: venue.code, centreName: venue.name, district: venue.district };
  return version === 1 ? { version: 1, data: old } : { version: 2, data: { ...old, venue } };
};

export function readSeat(e: Envelope, understands = Number(process.env.SEAT_EVENT_READS ?? 2)): Seat {
  // An un-upgraded service knows nothing of version 2 and simply reads the fields it always has.
  if (understands === 1 || e.version === 1) {
    const { centre, centreName, district, ...rest } = v1.parse(e.data);
    return { ...rest, venue: { code: centre, name: centreName, district } };
  }
  const parsed = v2.safeParse(e.data);
  if (!parsed.success) throw new PermanentError(`cannot read SeatAssigned version ${e.version}`);
  return parsed.data;
}
