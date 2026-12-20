/**
 * Seat allocation as a pure function: no clock, no database, no randomness beyond the seed.
 * The same input always gives the same output, whatever order the rows arrive in.
 */
export type Need = 'none' | 'ground_floor' | 'scribe';
export type SeatKind = 'upper' | 'ground' | 'scribe';
export type Applicant = {
  id: string; number: number; submittedAt: number; need: Need; districts: string[];
  /** Keep this shift if possible, when moving someone who already has one. */
  preferredShift?: number;
};
/** Free seats of one kind in one centre and shift. A scribe seat is on the ground floor, with room for a scribe. */
export type SeatPool = { centre: string; district: string; shift: number; kind: SeatKind; seats: number[] };
export type Placement = { id: string; centre: string; district: string; shift: number; kind: SeatKind; seat: number; outsidePreference: boolean };

/** Seats each need can use, least special first, so scarce seats are kept for those who need them. */
const USABLE: Record<Need, SeatKind[]> = { none: ['upper', 'ground', 'scribe'], ground_floor: ['ground', 'scribe'], scribe: ['scribe'] };
const NEED_ORDER: Need[] = ['scribe', 'ground_floor', 'none'];

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byApplicationTime = (a: Applicant, b: Applicant) => a.submittedAt - b.submittedAt || a.number - b.number;

/** FNV-1a: a fixed, well-spread number from the seed and application number. */
function hash(text: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h ^ (h >>> 15)) >>> 0;
}

type Room = { centre: string; district: string; shift: number; free: Record<SeatKind, number[]>; total: Record<SeatKind, number> };

export function allocate(applicants: Applicant[], pools: SeatPool[], seed: number): { placed: Placement[]; unplaced: string[] } {
  // district -> shift -> rooms, all in a fixed order.
  const districts = new Map<string, Map<number, Room[]>>();
  const rooms = new Map<string, Room>();
  const ordered = pools.toSorted((a, b) => compareText(a.centre, b.centre) || a.shift - b.shift || compareText(a.kind, b.kind));
  for (const pool of ordered) {
    const key = `${pool.centre}|${pool.shift}`;
    let room = rooms.get(key);
    if (!room) {
      room = { centre: pool.centre, district: pool.district, shift: pool.shift, free: { upper: [], ground: [], scribe: [] }, total: { upper: 0, ground: 0, scribe: 0 } };
      rooms.set(key, room);
      const shifts = districts.get(pool.district) ?? new Map<number, Room[]>();
      districts.set(pool.district, shifts);
      shifts.set(pool.shift, [...(shifts.get(pool.shift) ?? []), room]);
    }
    // Highest first, so pop() hands out the lowest seat number.
    room.free[pool.kind] = pool.seats.toSorted((a, b) => b - a);
    room.total[pool.kind] = pool.seats.length;
  }
  const shiftNumbers = [...new Set(pools.map((p) => p.shift))].sort((a, b) => a - b);
  const districtCodes = [...districts.keys()].sort(compareText);

  const placed: Placement[] = [];
  function tryDistrict(a: Applicant, code: string, outsidePreference: boolean): boolean {
    const shifts = districts.get(code);
    if (!shifts) return false;
    const start = a.preferredShift !== undefined && shiftNumbers.includes(a.preferredShift)
      ? shiftNumbers.indexOf(a.preferredShift) : hash(`${seed}:${a.number}`) % shiftNumbers.length;
    for (let i = 0; i < shiftNumbers.length; i++) {
      const shift = shiftNumbers[(start + i) % shiftNumbers.length]!;
      for (const kind of USABLE[a.need]) {
        // The emptiest centre by share of seats, so centres fill evenly. Ties go to the lowest centre code.
        let best: Room | null = null;
        let bestShare = 0;
        for (const room of shifts.get(shift) ?? []) {
          const share = room.free[kind].length / (room.total[kind] || 1);
          if (share > bestShare) { best = room; bestShare = share; }
        }
        if (best) {
          placed.push({ id: a.id, centre: best.centre, district: code, shift, kind, seat: best.free[kind].pop()!, outsidePreference });
          return true;
        }
      }
    }
    return false;
  }

  const unplaced: string[] = [];
  for (const need of NEED_ORDER) {
    let waiting = applicants.filter((a) => a.need === need).sort(byApplicationTime);
    // Everyone's first preference, then second, then third.
    for (let choice = 0; choice < 3; choice++) {
      waiting = waiting.filter((a) => !(a.districts[choice] && tryDistrict(a, a.districts[choice]!, false)));
    }
    for (const a of waiting) {
      if (!districtCodes.some((code) => !a.districts.includes(code) && tryDistrict(a, code, true))) unplaced.push(a.id);
    }
  }
  return { placed, unplaced };
}

/**
 * Who keeps their place when a centre is left with these seats in one shift. Needs come first, then
 * application time. Because each kind of seat can stand in for a less special one, taking people in
 * this order while they still fit keeps as many as possible, so only the true excess leaves.
 */
export function whoStays(occupants: Applicant[], left: Record<SeatKind, number>): Applicant[] {
  const order = occupants.toSorted((a, b) => NEED_ORDER.indexOf(a.need) - NEED_ORDER.indexOf(b.need) || byApplicationTime(a, b));
  let scribes = 0, needs = 0, all = 0;
  return order.filter((a) => {
    const s = scribes + (a.need === 'scribe' ? 1 : 0);
    const n = needs + (a.need === 'none' ? 0 : 1);
    if (s > left.scribe || n > left.scribe + left.ground || all + 1 > left.scribe + left.ground + left.upper) return false;
    scribes = s; needs = n; all++;
    return true;
  });
}
