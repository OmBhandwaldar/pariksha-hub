import { randomUUID } from 'node:crypto';
import { and, count, eq, isNull, ne, sql } from 'drizzle-orm';
import { HttpError } from '../../shared/auth.ts';
import { audit } from '../../shared/audit.ts';
import type { Db, Tx } from '../../shared/db.ts';
import { emit } from '../../shared/outbox.ts';
import { objections, objectionWindows, releases, takers } from './schema.ts';

const FEE_PAISE = 10_000;
export type NewObjection = { question: number; claim: string };

export class Objections {
  #db: Db; #now: () => Date;
  constructor(db: Db, now: () => Date) { this.#db = db; this.#now = now; }

  /** Opens once the provisional key is out. Extending is allowed; closing early is not. */
  async openWindow(examId: string, closesAt: Date, by: string) {
    return this.#db.transaction(async (tx) => {
      if (closesAt <= this.#now()) throw new HttpError(422, 'in_the_past', 'The window must close in the future');
      const [provisional] = await tx.select({ id: releases.id }).from(releases).where(and(eq(releases.examId, examId), eq(releases.kind, 'provisional'))).limit(1);
      if (!provisional) throw new HttpError(409, 'no_provisional_key', 'Release the provisional key first');
      const [saved] = await tx.insert(objectionWindows).values({ examId, closesAt })
        .onConflictDoUpdate({ target: objectionWindows.examId, set: { closesAt }, setWhere: sql`${objectionWindows.closesAt} <= ${closesAt.toISOString()}::timestamptz` }).returning();
      if (!saved) throw new HttpError(409, 'cannot_shorten', 'The window cannot be shortened once announced');
      await audit(tx, this.#now(), { actor: by, action: 'objections.open', target: examId, detail: { closesAt } });
      return saved;
    });
  }

  /** Files objections for one candidate. Asking twice for a question returns the first one, so a double click costs nothing. */
  async file(examId: string, list: ({ applicationId: string } & NewObjection)[]) {
    return this.#db.transaction(async (tx) => {
      // Shared with decide(): nobody can file while a decision for the question is being made.
      const [window] = await tx.select().from(objectionWindows).where(eq(objectionWindows.examId, examId)).for('share');
      if (!window || window.closesAt <= this.#now()) throw new HttpError(409, 'window_closed', 'Objections are not open');
      const ids = [...new Set(list.map((o) => o.applicationId))];
      const known = new Map((await tx.select().from(takers).where(and(eq(takers.examId, examId), sql`${takers.applicationId} = any(${sql.param(ids)}::uuid[])`))).map((t) => [t.applicationId, t]));
      const rows = list.map((o) => {
        const shift = known.get(o.applicationId)?.shift;
        if (!shift) throw new HttpError(409, 'did_not_sit', 'Only candidates with a seat in this exam can object');
        return { id: randomUUID(), examId, applicationId: o.applicationId, shift, question: o.question, claim: o.claim, filedAt: this.#now() };
      });
      const saved = await tx.insert(objections).values(rows).onConflictDoNothing().returning();
      await emit(tx, ...saved.map((o) => ({
        type: 'ObjectionFiled', aggregateId: o.id, aggregateVersion: 1, occurredAt: this.#now(),
        data: { examId, objectionId: o.id, applicationId: o.applicationId, amountPaise: FEE_PAISE, payBy: window.closesAt.toISOString() },
      })));
      return saved;
    });
  }

  async mine(examId: string, applicationId: string) {
    return this.#db.select().from(objections).where(and(eq(objections.examId, examId), eq(objections.applicationId, applicationId))).orderBy(objections.question);
  }

  /**
   * One decision covers everyone who objected to that question. It waits for the window to close, so nobody is left out.
   * An objection whose payment is still unclear is decided too: Payments refunds it only once the money is proved to have arrived.
   */
  async decide(examId: string, d: { shift: number; question: number; outcome: 'upheld' | 'rejected'; reason: string }, by: string) {
    return this.#db.transaction(async (tx) => {
      const [window] = await tx.select().from(objectionWindows).where(eq(objectionWindows.examId, examId)).for('update');
      if (!window || window.closesAt > this.#now()) throw new HttpError(409, 'window_open', 'Decide after the objection window has closed');
      const about = and(eq(objections.examId, examId), eq(objections.shift, d.shift), eq(objections.question, d.question));
      const [other] = await tx.select({ decision: objections.decision }).from(objections).where(and(about, ne(objections.decision, d.outcome))).limit(1);
      if (other) throw new HttpError(409, 'already_decided', `This question was already ${other.decision}`);
      const decided = await tx.update(objections).set({ decision: d.outcome, decisionReason: d.reason }).where(and(about, isNull(objections.decision))).returning();
      if (d.outcome === 'upheld') await emit(tx, ...decided.map((o) => ({
        type: 'ObjectionUpheld', aggregateId: o.id, aggregateVersion: 2, occurredAt: this.#now(),
        data: { examId, objectionId: o.id, applicationId: o.applicationId, shift: o.shift, question: o.question },
      })));
      await audit(tx, this.#now(), { actor: by, action: `objection.${d.outcome}`, target: `${examId}/${d.shift}/${d.question}`, reason: d.reason, detail: { objections: decided.length } });
      return { decided: decided.length };
    });
  }

  async paid(tx: Tx, id: string) { await tx.update(objections).set({ payment: 'paid' }).where(eq(objections.id, id)); }
  async lapsed(tx: Tx, id: string) { await tx.update(objections).set({ payment: 'lapsed' }).where(and(eq(objections.id, id), eq(objections.payment, 'awaiting'))); }
  async refunded(tx: Tx, id: string) { await tx.update(objections).set({ refunded: true }).where(eq(objections.id, id)); }

  summary(examId: string) {
    return this.#db.select({
      shift: objections.shift, question: objections.question, filed: count(), decision: sql<string | null>`max(${objections.decision})`,
      paid: sql<number>`count(*) filter (where ${objections.payment} = 'paid')::int`, refunded: sql<number>`count(*) filter (where ${objections.refunded})::int`,
    }).from(objections).where(eq(objections.examId, examId)).groupBy(objections.shift, objections.question).orderBy(objections.shift, objections.question);
  }
}
