import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { and, count, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { HttpError } from '../../shared/auth.ts';
import { audit } from '../../shared/audit.ts';
import type { Db, Tx } from '../../shared/db.ts';
import { raiseAlert } from '../../shared/inbox.ts';
import { emit, enqueue } from '../../shared/outbox.ts';
import { writeSeat } from '../../shared/seat-event.ts';
import { currentTrace } from '../../shared/trace.ts';
import { allocate, whoStays, type Applicant, type Placement, type SeatKind, type SeatPool } from './allocate.ts';
import { candidates, centres, runs, seats } from './schema.ts';

export const ALLOCATION_QUEUE = 'allocation.run';
export type SnapshotStore = { put(key: string, body: Uint8Array): Promise<unknown>; get(key: string): Promise<Uint8Array> };
export type NewCentre = { code: string; name: string; district: string; shifts: number[]; seats: Record<SeatKind, number> };
export type SeatLoss = Record<SeatKind, number> | 'all';
type Candidate = typeof candidates.$inferSelect;
type Snapshot = { applicants: Applicant[]; pools: SeatPool[]; seed: number };
const KINDS: SeatKind[] = ['upper', 'ground', 'scribe'];
const CHUNK = 5000;

const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const resultChecksum = (r: ReturnType<typeof allocate>) =>
  sha(JSON.stringify([r.placed.toSorted((a, b) => (a.id < b.id ? -1 : 1)), r.unplaced.toSorted()]));
const toApplicant = (c: Candidate): Applicant => ({
  id: c.applicationId, number: c.number, submittedAt: c.submittedAt.getTime(), need: c.need, districts: c.districts,
  ...(c.shift === null ? {} : { preferredShift: c.shift }),
});

export class Allocation {
  #db: Db; #store: SnapshotStore; #now: () => Date;
  constructor(db: Db, store: SnapshotStore, now: () => Date) { this.#db = db; this.#store = store; this.#now = now; }

  /** Every change to an exam's seats takes this lock, so two runs or a run and a cancellation cannot interleave. */
  #lock = (tx: Tx, examId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${examId}, 0))`);

  async addCentres(examId: string, list: NewCentre[]) {
    await this.#db.transaction(async (tx) => {
      await this.#lock(tx, examId);
      for (const c of list) {
        const [added] = await tx.insert(centres).values({ examId, code: c.code, name: c.name, district: c.district }).onConflictDoNothing().returning();
        if (!added) throw new HttpError(409, 'centre_exists', `Centre ${c.code} is already added`);
        // Seats are numbered from the ground floor up.
        await tx.execute(sql`insert into seats (exam_id, centre, shift, seat_no, kind)
          select ${examId}::uuid, ${c.code}, s.shift, n,
            case when n <= ${c.seats.scribe}::int then 'scribe' when n <= ${c.seats.scribe + c.seats.ground}::int then 'ground' else 'upper' end
          from unnest(${sql.param(c.shifts)}::int[]) as s(shift), generate_series(1, ${c.seats.scribe + c.seats.ground + c.seats.upper}::int) as n`);
      }
    });
  }

  async addCandidate(tx: Tx, c: Pick<Candidate, 'applicationId' | 'examId' | 'number' | 'need' | 'districts' | 'submittedAt'>) {
    await tx.insert(candidates).values(c).onConflictDoNothing();
  }

  async requestRun(examId: string, seed: number, actor: string) {
    return this.#db.transaction(async (tx) => {
      const [run] = await tx.insert(runs).values({ id: randomUUID(), examId, seed, createdAt: this.#now() }).returning();
      await enqueue(tx, ALLOCATION_QUEUE, { type: 'AllocationRequested', aggregateId: run!.id, occurredAt: this.#now(), data: { runId: run!.id } });
      await audit(tx, this.#now(), { actor, action: 'allocation.run', target: examId, detail: { seed, runId: run!.id } });
      return run!;
    });
  }

  /**
   * Gives a seat to everyone who does not have one. People already seated are not touched, so a later
   * run for late payments disturbs nobody. All or nothing: a crash leaves the exam as it was.
   */
  async run(runId: string) {
    await this.#db.transaction(async (tx) => {
      const [found] = await tx.select().from(runs).where(eq(runs.id, runId));
      if (!found) throw new Error(`no run ${runId}`);
      await this.#lock(tx, found.examId);
      const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
      if (run!.status === 'done') return;

      const waiting = await tx.select().from(candidates).where(and(eq(candidates.examId, run!.examId), inArray(candidates.status, ['waiting', 'needs_placement'])));
      const snapshot: Snapshot = {
        seed: run!.seed, pools: await this.#freeSeats(tx, run!.examId),
        applicants: waiting.map(toApplicant).sort((a, b) => a.number - b.number),
      };
      const input = JSON.stringify(snapshot);
      const inputKey = `allocation/${runId}.json.gz`;
      await this.#store.put(inputKey, await promisify(gzip)(input));

      const result = allocate(snapshot.applicants, snapshot.pools, snapshot.seed);
      await this.#save(tx, run!.examId, result, 'allocated');
      await tx.update(runs).set({
        status: 'done', inputKey, inputChecksum: sha(input), resultChecksum: resultChecksum(result),
        placed: result.placed.length, unplaced: result.unplaced.length, finishedAt: this.#now(),
      }).where(eq(runs.id, runId));
    });
  }

  /** Runs the allocation again on exactly the data it used, and compares. Changes nothing. */
  async verifyRun(runId: string) {
    const [run] = await this.#db.select().from(runs).where(eq(runs.id, runId));
    if (!run?.inputKey) throw new HttpError(404, 'not_found', 'No finished run with that ID');
    const input = (await promisify(gunzip)(await this.#store.get(run.inputKey))).toString();
    const snapshot = JSON.parse(input) as Snapshot;
    const again = resultChecksum(allocate(snapshot.applicants, snapshot.pools, snapshot.seed));
    return { identical: sha(input) === run.inputChecksum && again === run.resultChecksum, resultChecksum: again };
  }

  /**
   * A centre loses some or all of its seats. Only candidates who no longer fit are moved to another
   * centre. Cancelling a centre is the same operation with every seat lost.
   */
  async loseSeats(examId: string, centre: string, shift: number | null, loss: SeatLoss, actor: string, reason: string) {
    return this.#db.transaction(async (tx) => {
      await this.#lock(tx, examId);
      const rows = await tx.select().from(seats).where(and(eq(seats.examId, examId), eq(seats.centre, centre), eq(seats.lost, false), shift === null ? undefined : eq(seats.shift, shift)));
      const [known] = await tx.select().from(centres).where(and(eq(centres.examId, examId), eq(centres.code, centre)));
      if (!known) throw new HttpError(404, 'not_found', 'No such centre');

      const leaving: Candidate[] = [];
      for (const number of new Set(rows.map((r) => r.shift))) {
        const inShift = rows.filter((r) => r.shift === number);
        const lost = loss === 'all' ? [...inShift] : [];
        if (loss !== 'all') for (const kind of KINDS) {
          // Empty seats go first, then the highest-numbered ones.
          lost.push(...inShift.filter((s) => s.kind === kind).sort((a, b) => Number(a.applicationId !== null) - Number(b.applicationId !== null) || b.seatNo - a.seatNo).slice(0, loss[kind]));
        }
        leaving.push(...await this.#reseatShift(tx, examId, centre, number, inShift, new Set(lost.map((s) => s.seatNo))));
      }

      const applicants = leaving.map(toApplicant);
      const result = allocate(applicants, await this.#freeSeats(tx, examId, centre), 0);
      await this.#save(tx, examId, result, 'moved', reason);
      await audit(tx, this.#now(), { actor, action: loss === 'all' ? 'centre.cancel' : 'centre.lose_seats', target: `${examId}/${centre}`, reason, detail: { shift, loss, moved: result.placed.length, unplaced: result.unplaced.length } });
      return { moved: result.placed.length, needPlacement: result.unplaced.length };
    });
  }

  /** Marks seats lost and rearranges people inside the shift. Returns those who no longer fit. */
  async #reseatShift(tx: Tx, examId: string, centre: string, shift: number, all: (typeof seats.$inferSelect)[], lost: Set<number>) {
    const occupantIds = all.flatMap((s) => s.applicationId ?? []);
    const occupants = occupantIds.length ? await tx.select().from(candidates).where(inArray(candidates.applicationId, occupantIds)) : [];
    const left = all.filter((s) => !lost.has(s.seatNo));
    const here = and(eq(seats.examId, examId), eq(seats.centre, centre), eq(seats.shift, shift));
    const staying = whoStays(occupants.map(toApplicant), countKinds(left));

    await tx.update(seats).set({ applicationId: null }).where(and(here, isNotNull(seats.applicationId)));
    if (lost.size) await tx.update(seats).set({ lost: true }).where(and(here, inArray(seats.seatNo, [...lost])));
    // Moving between floors of the same centre needs no new admit card, so no version change here.
    const inside = allocate(staying.map((a) => ({ ...a, districts: ['here'], preferredShift: shift })),
      KINDS.map((kind) => ({ centre, district: 'here', shift, kind, seats: left.filter((s) => s.kind === kind).map((s) => s.seatNo) })), 0);
    if (inside.unplaced.length) throw new Error('reseating left someone without a seat');
    await this.#occupy(tx, examId, inside.placed);
    const kept = new Set(staying.map((a) => a.id));
    return occupants.filter((c) => !kept.has(c.applicationId));
  }

  async #freeSeats(tx: Tx, examId: string, except?: string): Promise<SeatPool[]> {
    const rows = await tx.select({ centre: seats.centre, district: centres.district, shift: seats.shift, kind: seats.kind, seats: sql<number[]>`array_agg(${seats.seatNo} order by ${seats.seatNo})` })
      .from(seats).innerJoin(centres, and(eq(centres.examId, seats.examId), eq(centres.code, seats.centre)))
      .where(and(eq(seats.examId, examId), eq(seats.lost, false), isNull(seats.applicationId), except === undefined ? undefined : sql`${seats.centre} <> ${except}`))
      .groupBy(seats.centre, centres.district, seats.shift, seats.kind).orderBy(seats.centre, seats.shift, seats.kind);
    return rows;
  }

  async #occupy(tx: Tx, examId: string, placed: Placement[]) {
    for (let i = 0; i < placed.length; i += CHUNK) {
      const part = placed.slice(i, i + CHUNK);
      const done = await tx.execute(sql`update seats s set application_id = p.id
        from unnest(${sql.param(part.map((p) => p.id))}::uuid[], ${sql.param(part.map((p) => p.centre))}::text[], ${sql.param(part.map((p) => p.shift))}::int[], ${sql.param(part.map((p) => p.seat))}::int[]) as p(id, centre, shift, seat)
        where s.exam_id = ${examId}::uuid and s.centre = p.centre and s.shift = p.shift and s.seat_no = p.seat and s.application_id is null and not s.lost`);
      // Every planned seat must still be free. Otherwise undo everything.
      if (done.rowCount !== part.length) throw new Error('a seat was taken while allocating');
    }
  }

  async #save(tx: Tx, examId: string, result: ReturnType<typeof allocate>, why: 'allocated' | 'moved', reason?: string) {
    await this.#occupy(tx, examId, result.placed);
    const names = new Map((await tx.select().from(centres).where(eq(centres.examId, examId))).map((c) => [c.code, c.name]));
    for (let i = 0; i < result.placed.length; i += CHUNK) {
      const part = result.placed.slice(i, i + CHUNK);
      const updated = await tx.execute<{ id: string; version: number }>(sql`update candidates c
        set status = 'seated', centre = p.centre, shift = p.shift, outside_preference = p.outside, seat_version = c.seat_version + 1
        from unnest(${sql.param(part.map((p) => p.id))}::uuid[], ${sql.param(part.map((p) => p.centre))}::text[], ${sql.param(part.map((p) => p.shift))}::int[], ${sql.param(part.map((p) => p.outsidePreference))}::bool[]) as p(id, centre, shift, outside)
        where c.application_id = p.id returning c.application_id as id, c.seat_version as version`);
      const versions = new Map(updated.rows.map((r) => [r.id, r.version]));
      await emit(tx, ...part.map((p) => ({
        type: 'SeatAssigned', aggregateId: p.id, aggregateVersion: versions.get(p.id)!, occurredAt: this.#now(),
        ...writeSeat({ examId, applicationId: p.id, venue: { code: p.centre, name: names.get(p.centre)!, district: p.district }, shift: p.shift, seatVersion: versions.get(p.id)!, why, reason: reason ?? null }),
      })));
    }
    for (let i = 0; i < result.unplaced.length; i += CHUNK) {
      const part = result.unplaced.slice(i, i + CHUNK);
      const changed = await tx.update(candidates).set({ status: 'needs_placement', centre: null, shift: null, seatVersion: sql`${candidates.seatVersion} + 1` })
        .where(inArray(candidates.applicationId, part)).returning();
      await emit(tx, ...changed.map((c) => ({
        type: 'SeatWithdrawn', aggregateId: c.applicationId, aggregateVersion: c.seatVersion, occurredAt: this.#now(),
        data: { examId, applicationId: c.applicationId, seatVersion: c.seatVersion, reason: reason ?? null },
      })));
    }
    if (result.unplaced.length) await raiseAlert(tx, { kind: 'needs-placement', summary: `${result.unplaced.length} candidates have no suitable seat anywhere`, detail: { examId }, traceId: currentTrace().traceId });
  }

  async summary(examId: string) {
    const [byStatus, rooms, [last]] = await Promise.all([
      this.#db.select({ status: candidates.status, candidates: count() }).from(candidates).where(eq(candidates.examId, examId)).groupBy(candidates.status),
      this.#db.select({ centre: seats.centre, shift: seats.shift, seats: sql<number>`count(*) filter (where not ${seats.lost})`, candidates: count(seats.applicationId) })
        .from(seats).where(eq(seats.examId, examId)).groupBy(seats.centre, seats.shift).orderBy(seats.centre, seats.shift),
      this.#db.select().from(runs).where(eq(runs.examId, examId)).orderBy(sql`${runs.createdAt} desc`).limit(1),
    ]);
    const [wrongSeat] = await this.#db.select({ n: count() }).from(seats).innerJoin(candidates, eq(candidates.applicationId, seats.applicationId))
      .where(and(eq(seats.examId, examId), sql`(${candidates.need} = 'scribe' and ${seats.kind} <> 'scribe') or (${candidates.need} = 'ground_floor' and ${seats.kind} = 'upper')`));
    return { candidates: Object.fromEntries(byStatus.map((s) => [s.status, s.candidates])), rooms, needsNotMet: wrongSeat!.n, lastRun: last ?? null };
  }

  /** Which shapes of SeatAssigned went out for an exam, to watch an upgrade in progress. */
  async seatEventVersions(examId: string) {
    const { rows } = await this.#db.execute<{ version: string; n: number }>(sql`select envelope->>'version' as version, count(*)::int as n from outbox where destination = 'SeatAssigned' and envelope->'data'->>'examId' = ${examId} group by 1`);
    return Object.fromEntries(rows.map((r) => [r.version, r.n]));
  }

  async seatOf(applicationId: string) {
    const [c] = await this.#db.select().from(candidates).where(eq(candidates.applicationId, applicationId));
    if (!c) throw new HttpError(404, 'not_found', 'Not found');
    return { status: c.status, centre: c.centre, shift: c.shift, seatVersion: c.seatVersion, outsidePreference: c.outsidePreference };
  }

  /** Who sits where, in pages, for attendance sheets and scanning. */
  seated(examId: string, after: number, limit: number) {
    return this.#db.select({ applicationId: candidates.applicationId, number: candidates.number, centre: candidates.centre, shift: candidates.shift }).from(candidates)
      .where(and(eq(candidates.examId, examId), eq(candidates.status, 'seated'), sql`${candidates.number} > ${after}`)).orderBy(candidates.number).limit(limit);
  }

  seatsOfCentre(examId: string, centre: string) {
    return this.#db.select({ applicationId: candidates.applicationId, shift: candidates.shift, need: candidates.need, seatVersion: candidates.seatVersion })
      .from(candidates).where(and(eq(candidates.examId, examId), eq(candidates.centre, centre))).orderBy(candidates.number);
  }
}

const countKinds = (list: { kind: SeatKind }[]) =>
  Object.fromEntries(KINDS.map((kind) => [kind, list.filter((s) => s.kind === kind).length])) as Record<SeatKind, number>;
