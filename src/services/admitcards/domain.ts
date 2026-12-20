import { and, count, eq, gt, isNotNull, notExists, sql } from 'drizzle-orm';
import { audit } from '../../shared/audit.ts';
import { newCardToken } from '../../shared/card-token.ts';
import type { Db, Tx } from '../../shared/db.ts';
import { emit, enqueue } from '../../shared/outbox.ts';
import { cardExams, cards, holders } from './schema.ts';

export const BULK_QUEUE = 'cards.bulk';
export const URGENT_QUEUE = 'cards.urgent';
const CARDS_PER_JOB = 25;
type Holder = typeof holders.$inferSelect;
export type CardRef = { applicationId: string; version: number };
export type CardContent = { applicationNo: string; name: string; centre: string; centreName: string; district: string; shift: number; photoKey: string | null; token: string };
export type Output = { render(card: CardContent): Promise<Uint8Array>; store(key: string, pdf: Uint8Array): Promise<unknown> };

export class AdmitCards {
  #db: Db; #out: Output; #now: () => Date;
  constructor(db: Db, out: Output, now: () => Date) { this.#db = db; this.#out = out; this.#now = now; }

  /**
   * Applies news about a candidate. Each field group only moves to a newer version, so late or
   * repeated events change nothing. If cards have been started, a change queues an urgent new one.
   */
  async update(tx: Tx, examId: string, applicationId: string, news: {
    person?: { applicationNo: string; name: string };
    photo?: { photoKey: string | null; photoVersion: number };
    seat?: { centre: string | null; centreName: string | null; district: string | null; shift: number | null; seatVersion: number };
  }) {
    await tx.insert(cardExams).values({ examId }).onConflictDoNothing();
    // Shared with startExam's exclusive lock: a change is either seen by the bulk run or queued here, never missed.
    const [exam] = await tx.select().from(cardExams).where(eq(cardExams.examId, examId)).for('share');
    await tx.insert(holders).values({ applicationId, examId }).onConflictDoNothing();
    const [before] = await tx.select().from(holders).where(eq(holders.applicationId, applicationId)).for('update');
    const change: Partial<Holder> = {
      ...(news.person && !before!.name ? news.person : {}),
      ...(news.photo && news.photo.photoVersion > before!.photoVersion ? news.photo : {}),
      ...(news.seat && news.seat.seatVersion > before!.seatVersion ? news.seat : {}),
    };
    if (Object.keys(change).length === 0) return;
    const [holder] = await tx.update(holders).set(change).where(eq(holders.applicationId, applicationId)).returning();
    if (!exam!.started) return;
    if (holder!.name && holder!.centre) await this.#queue(tx, examId, [holder!], URGENT_QUEUE);
    // No seat any more: there is no card to make until a new seat is found.
    if (!holder!.centre) await tx.update(cards).set({ status: 'dropped' }).where(and(eq(cards.applicationId, applicationId), eq(cards.status, 'queued')));
  }

  /** Starts the bulk run. Starting it again only picks up candidates who have no card yet. */
  async startExam(examId: string, actor: string) {
    return this.#db.transaction(async (tx) => {
      await tx.insert(cardExams).values({ examId }).onConflictDoNothing();
      await tx.select().from(cardExams).where(eq(cardExams.examId, examId)).for('update');
      await tx.update(cardExams).set({ started: true }).where(eq(cardExams.examId, examId));
      const without = await tx.select().from(holders).where(and(
        eq(holders.examId, examId), isNotNull(holders.centre), isNotNull(holders.name), eq(holders.lastCardVersion, 0),
      )).orderBy(holders.applicationNo);
      for (let i = 0; i < without.length; i += 5000) await this.#queue(tx, examId, without.slice(i, i + 5000), BULK_QUEUE);
      await audit(tx, this.#now(), { actor, action: 'cards.start', target: examId, detail: { queued: without.length } });
      return { queued: without.length };
    });
  }

  async #queue(tx: Tx, examId: string, list: Holder[], queue: string) {
    const now = this.#now();
    const ids = sql.param(list.map((h) => h.applicationId));
    await tx.update(cards).set({ status: 'dropped' }).where(and(sql`${cards.applicationId} = any(${ids}::uuid[])`, eq(cards.status, 'queued')));
    await tx.update(holders).set({ lastCardVersion: sql`${holders.lastCardVersion} + 1` }).where(sql`${holders.applicationId} = any(${ids}::uuid[])`);
    const rows = list.map((h) => ({ applicationId: h.applicationId, version: h.lastCardVersion + 1, examId, seatVersion: h.seatVersion, photoVersion: h.photoVersion, status: 'queued' as const, queuedAt: now }));
    await tx.insert(cards).values(rows);
    const groups = Array.from({ length: Math.ceil(rows.length / CARDS_PER_JOB) }, (_, i) => rows.slice(i * CARDS_PER_JOB, (i + 1) * CARDS_PER_JOB));
    await enqueue(tx, queue, ...groups.map((g) => ({
      type: 'MakeCards', aggregateId: examId, occurredAt: now, data: { examId, cards: g.map(({ applicationId, version }) => ({ applicationId, version })) },
    })));
    await emit(tx, ...groups.map((g) => ({
      type: 'CardsQueued', aggregateId: examId, occurredAt: now,
      data: { examId, cards: g.map((c) => ({ applicationId: c.applicationId, cardVersion: c.version, seatVersion: c.seatVersion })) },
    })));
  }

  /** The worker's job. Finished cards are skipped, so a killed job can simply run again. */
  async make(refs: CardRef[]) {
    const queue = [...refs];
    await Promise.all(Array.from({ length: 5 }, async () => {
      for (let ref = queue.shift(); ref; ref = queue.shift()) await this.#makeOne(ref);
    }));
  }

  async #makeOne(ref: CardRef) {
    const here = and(eq(cards.applicationId, ref.applicationId), eq(cards.version, ref.version));
    const [found] = await this.#db.select().from(cards).innerJoin(holders, eq(holders.applicationId, cards.applicationId)).where(here);
    if (!found || found.cards.status !== 'queued') return;
    const { cards: card, holders: holder } = found;
    if (card.seatVersion !== holder.seatVersion || card.photoVersion !== holder.photoVersion) return;

    const token = newCardToken();
    const objectKey = `${ref.applicationId}/${ref.version}-${token.slice(0, 8)}.pdf`;
    const pdf = await this.#out.render({
      applicationNo: holder.applicationNo!, name: holder.name!, centre: holder.centre!, centreName: holder.centreName!,
      district: holder.district!, shift: holder.shift!, photoKey: holder.photoKey, token,
    });
    // Stored before it is recorded: a crash here leaves an unused file, never a card without a file.
    await this.#out.store(objectKey, pdf);

    await this.#db.transaction(async (tx) => {
      const [now] = await tx.select().from(holders).where(eq(holders.applicationId, ref.applicationId)).for('update');
      // The seat or photo changed while we were drawing: a newer card is already queued, so discard this one.
      if (now!.seatVersion !== card.seatVersion || now!.photoVersion !== card.photoVersion) return;
      const [current] = await tx.select().from(cards).where(here);
      if (current!.status !== 'queued') return;
      await tx.update(cards).set({ status: 'replaced' }).where(and(eq(cards.applicationId, ref.applicationId), eq(cards.status, 'ready')));
      await tx.update(cards).set({ status: 'ready', token, objectKey, readyAt: this.#now() }).where(here);
      await emit(tx, {
        type: 'CardIssued', aggregateId: ref.applicationId, aggregateVersion: ref.version, occurredAt: this.#now(),
        data: { examId: card.examId, applicationId: ref.applicationId, cardVersion: ref.version, seatVersion: card.seatVersion, photoVersion: card.photoVersion, token, objectKey },
      });
    });
  }

  /** Every card ever made, with what its QR code points to. Staff use it to see why a card was replaced. */
  history(examId: string, limit: number) {
    return this.#db.select({ applicationId: cards.applicationId, version: cards.version, status: cards.status, seatVersion: cards.seatVersion, photoVersion: cards.photoVersion, token: cards.token })
      .from(cards).where(and(eq(cards.examId, examId), isNotNull(cards.token))).orderBy(cards.applicationId, cards.version).limit(limit);
  }

  async progress(examId: string) {
    const rows = await this.#db.select({ status: cards.status, n: count() }).from(cards).where(eq(cards.examId, examId)).groupBy(cards.status);
    const by = Object.fromEntries(rows.map((r) => [r.status, r.n]));
    const [seated] = await this.#db.select({ n: count() }).from(holders).where(and(eq(holders.examId, examId), isNotNull(holders.centre)));
    const [outdated] = await this.#db.select({ n: count() }).from(cards).innerJoin(holders, eq(holders.applicationId, cards.applicationId))
      .where(and(eq(cards.examId, examId), eq(cards.status, 'ready'), isNotNull(holders.centre), sql`(${cards.photoVersion} <> ${holders.photoVersion} or ${cards.seatVersion} <> ${holders.seatVersion})`));
    const [gaps] = await this.#db.select({ n: count() }).from(holders).where(and(
      eq(holders.examId, examId), isNotNull(holders.centre), gt(holders.lastCardVersion, 0),
      notExists(this.#db.select({ one: sql`1` }).from(cards).where(and(eq(cards.applicationId, holders.applicationId), sql`${cards.status} in ('ready', 'queued')`))),
    ));
    return { seated: seated!.n, ready: by.ready ?? 0, queued: by.queued ?? 0, replaced: by.replaced ?? 0, outdated: outdated!.n, withoutCard: gaps!.n };
  }
}
