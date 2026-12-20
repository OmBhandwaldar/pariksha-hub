import { randomUUID } from 'node:crypto';
import { and, asc, count, desc, eq, gt, inArray, lte, sql } from 'drizzle-orm';
import { HttpError } from '../../shared/auth.ts';
import { audit } from '../../shared/audit.ts';
import { config } from '../../shared/config.ts';
import type { Db, Tx } from '../../shared/db.ts';
import { raiseAlert } from '../../shared/inbox.ts';
import { enqueue } from '../../shared/outbox.ts';
import { currentTrace, log } from '../../shared/trace.ts';
import { broadcasts, contacts, deliveries, notifications } from './schema.ts';

export type Channel = 'sms' | 'whatsapp';
/** accepted or refused are certain. Any exception means we cannot know whether the message went. */
export type Vendor = (channel: Channel, message: { key: string; to: string; text: string }) => Promise<'accepted' | 'refused'>;
/** Waits for this channel's turn under the vendor's rate limit, shared by every worker. */
export type Pace = (channel: Channel) => Promise<void>;

export const BROADCAST_QUEUE = 'notify.broadcast';
/** Single messages have their own queue, so a moved seat never waits behind nine lakh results. */
export const queueFor = (channel: Channel, urgent: boolean) => `notify.${channel}${urgent ? '.urgent' : ''}`;
const other = (c: Channel): Channel => (c === 'sms' ? 'whatsapp' : 'sms');

/** About 20 minutes at 100 a second. WhatsApp takes the rest, which leaves ten minutes for anyone not reached. */
const SMS_SHARE = 0.14;
const SMS_LIMIT = 120_000;
/** Without a receipt in this time, the other channel is used. WhatsApp receipts are known to be slow. */
const RECEIPT_WAIT_MS: Record<Channel, number> = { sms: 3 * 60_000, whatsapp: 6 * 60_000 };
const REAL_WAIT_MS = 3000;
const CHUNK = 1000;

export type News = { examId: string; applicationId: string; kind: (typeof notifications.$inferInsert)['kind']; key: string; text: string };
const resultKey = (examId: string, applicationId: string) => `result:${examId}:1:${applicationId}`;

export class Notifications {
  #db: Db; #vendor: Vendor; #pace: Pace; #now: () => Date; #realWait: number;
  constructor(db: Db, vendor: Vendor, pace: Pace, now: () => Date, realWaitMs = REAL_WAIT_MS) { this.#db = db; this.#vendor = vendor; this.#pace = pace; this.#now = now; this.#realWait = realWaitMs; }

  async learnContact(tx: Tx, c: typeof contacts.$inferInsert) {
    await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended(${c.examId}, 0))`);
    const [added] = await tx.insert(contacts).values(c).onConflictDoNothing().returning();
    const [running] = await tx.select().from(broadcasts).where(eq(broadcasts.examId, c.examId));
    // Someone who becomes known after results went out is told on their own.
    if (added && running) await this.tell(tx, [{ examId: c.examId, applicationId: c.applicationId, kind: 'result', key: resultKey(c.examId, c.applicationId), text: running.text }], () => 'sms', true);
  }

  /** Records what must be said and queues the first try, in the same transaction as the news itself. */
  async tell(tx: Tx, news: News[], first: (index: number) => Channel, urgent: boolean) {
    const saved = await tx.insert(notifications).values(news.map((n) => ({ id: randomUUID(), ...n, createdAt: this.#now() }))).onConflictDoNothing().returning({ id: notifications.id });
    const rows = saved.map((n, i) => ({ id: randomUUID(), notificationId: n.id, channel: first(i) }));
    if (rows.length) await tx.insert(deliveries).values(rows);
    for (const channel of ['sms', 'whatsapp'] as const) await this.#queue(tx, channel, urgent, rows.filter((r) => r.channel === channel).map((r) => r.id));
  }
  #queue = (tx: Tx, channel: Channel, urgent: boolean, ids: string[]) =>
    enqueue(tx, queueFor(channel, urgent), ...ids.map((deliveryId) => ({ type: 'SendMessage', aggregateId: deliveryId, occurredAt: this.#now(), data: { deliveryId } })));

  // --- Telling everyone about a result ---

  async startBroadcast(tx: Tx, examId: string, text: string) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${examId}, 0))`);
    const [{ total }] = await tx.select({ total: count() }).from(contacts).where(eq(contacts.examId, examId)) as [{ total: number }];
    const [started] = await tx.insert(broadcasts).values({ examId, text, total }).onConflictDoNothing().returning();
    if (started) await this.#queueBroadcast(tx, examId, 0);
  }
  #queueBroadcast = (tx: Tx, examId: string, done: number) =>
    enqueue(tx, BROADCAST_QUEUE, { type: 'ContinueBroadcast', aggregateId: examId, occurredAt: this.#now(), data: { examId, done } });

  /** One chunk and its progress are saved together, then the next chunk is queued. A repeated job finds the progress moved on. */
  async continueBroadcast(examId: string, done: number) {
    await this.#db.transaction(async (tx) => {
      const [b] = await tx.select().from(broadcasts).where(eq(broadcasts.examId, examId)).for('update');
      if (!b || b.done !== done) return;
      const people = await tx.select().from(contacts).where(and(eq(contacts.examId, examId), b.cursor ? gt(contacts.applicationId, b.cursor) : undefined)).orderBy(contacts.applicationId).limit(CHUNK);
      if (people.length === 0) return;
      const bySms = Math.min(SMS_LIMIT, Math.ceil(b.total * SMS_SHARE));
      await this.tell(tx, people.map((p) => ({ examId, applicationId: p.applicationId, kind: 'result' as const, key: resultKey(examId, p.applicationId), text: b.text })), (i) => (done + i < bySms ? 'sms' : 'whatsapp'), false);
      await tx.update(broadcasts).set({ done: done + people.length, cursor: people.at(-1)!.applicationId }).where(eq(broadcasts.examId, examId));
      await this.#queueBroadcast(tx, examId, done + people.length);
    });
  }

  // --- Sending ---

  async send(deliveryId: string) {
    const [d] = await this.#db.select({ channel: deliveries.channel, status: deliveries.status, told: notifications.status, text: notifications.text, to: contacts.phone }).from(deliveries)
      .innerJoin(notifications, eq(notifications.id, deliveries.notificationId)).leftJoin(contacts, eq(contacts.applicationId, notifications.applicationId)).where(eq(deliveries.id, deliveryId));
    if (!d || d.status !== 'queued') return;
    if (d.told === 'delivered') { await this.#move(deliveryId, 'queued', { status: 'not_needed' }); return; }
    if (!d.to) throw new Error('contact details have not arrived yet');
    await this.#pace(d.channel);
    // From here on, this delivery is never sent again unless the vendor clearly refused it.
    if (!await this.#move(deliveryId, 'queued', { status: 'sending', sentAt: this.#now(), sentRealAt: new Date() })) return;
    let answer: 'accepted' | 'refused';
    try { answer = await this.#vendor(d.channel, { key: deliveryId, to: d.to, text: d.text }); } catch (error) {
      log.warn({ deliveryId, err: String(error) }, 'unsure whether the message went; waiting for a receipt');
      return;
    }
    if (answer === 'accepted') { await this.#move(deliveryId, 'sending', { status: 'sent' }); return; }
    await this.#move(deliveryId, 'sending', { status: 'queued', sentAt: null, sentRealAt: null });
    throw new Error(`${d.channel} vendor refused the message`);
  }

  async #move(id: string, from: (typeof deliveries.$inferSelect)['status'], set: Partial<typeof deliveries.$inferInsert>) {
    const changed = await this.#db.update(deliveries).set(set).where(and(eq(deliveries.id, id), eq(deliveries.status, from))).returning({ id: deliveries.id });
    return changed.length > 0;
  }

  /** The vendor kept refusing. Try the other channel. */
  async giveUp(deliveryId: string) {
    await this.#db.transaction(async (tx) => {
      const gone = await tx.update(deliveries).set({ status: 'refused' }).where(and(eq(deliveries.id, deliveryId), eq(deliveries.status, 'queued'))).returning();
      await this.#useOtherChannel(tx, gone);
    });
  }

  async receipt(deliveryId: string) {
    await this.#db.transaction(async (tx) => {
      const [d] = await tx.update(deliveries).set({ status: 'delivered' }).where(eq(deliveries.id, deliveryId)).returning();
      if (d) await tx.update(notifications).set({ status: 'delivered', deliveredAt: this.#now() }).where(and(eq(notifications.id, d.notificationId), inArray(notifications.status, ['pending', 'helpdesk'])));
    });
  }

  /** Finds messages that vanished without an error. Silence is the only sign a dropped SMS gives. */
  async findLost(limit = 1000) {
    const now = this.#now().getTime();
    return this.#db.transaction(async (tx) => {
      let found = 0;
      for (const channel of ['sms', 'whatsapp'] as const) {
        const late = await tx.select({ id: deliveries.id }).from(deliveries).where(and(
          inArray(deliveries.status, ['sending', 'sent']), eq(deliveries.channel, channel),
          lte(deliveries.sentAt, new Date(now - RECEIPT_WAIT_MS[channel])), lte(deliveries.sentRealAt, new Date(Date.now() - this.#realWait)),
        )).orderBy(asc(deliveries.sentAt)).limit(limit).for('update', { skipLocked: true });
        if (late.length === 0) continue;
        const gone = await tx.update(deliveries).set({ status: 'no_receipt' }).where(inArray(deliveries.id, late.map((l) => l.id))).returning();
        await this.#useOtherChannel(tx, gone);
        found += gone.length;
      }
      return found;
    });
  }

  async #useOtherChannel(tx: Tx, failed: (typeof deliveries.$inferSelect)[]) {
    if (failed.length === 0) return;
    const ids = [...new Set(failed.map((f) => f.notificationId))].sort();
    const open = new Set((await tx.select({ id: notifications.id }).from(notifications).where(and(inArray(notifications.id, ids), eq(notifications.status, 'pending'))).orderBy(notifications.id).for('update')).map((n) => n.id));
    const next = failed.filter((f) => open.has(f.notificationId)).map((f) => ({ id: randomUUID(), notificationId: f.notificationId, channel: other(f.channel) }));
    if (next.length === 0) return;
    const added = await tx.insert(deliveries).values(next).onConflictDoNothing().returning();
    for (const channel of ['sms', 'whatsapp'] as const) await this.#queue(tx, channel, true, added.filter((a) => a.channel === channel).map((a) => a.id));

    // The other channel was already used. If it failed too, a person has to call them.
    const retried = new Set(added.map((a) => a.notificationId));
    const both = next.filter((n) => !retried.has(n.notificationId)).map((n) => n.notificationId);
    if (both.length === 0) return;
    const moved = await tx.update(notifications).set({ status: 'helpdesk' }).where(and(inArray(notifications.id, both),
      sql`not exists (select 1 from deliveries d where d.notification_id = ${notifications.id} and d.status in ('queued', 'sending', 'sent'))`)).returning();
    if (moved.length) await raiseAlert(tx, { kind: 'not-reached', summary: `${moved.length} candidates could not be reached by SMS or WhatsApp`, detail: { examId: moved[0]!.examId }, traceId: currentTrace().traceId });
  }

  // --- Reading ---

  mine = (applicationId: string) => this.#db.select({ kind: notifications.kind, text: notifications.text, status: notifications.status, createdAt: notifications.createdAt })
    .from(notifications).where(eq(notifications.applicationId, applicationId)).orderBy(desc(notifications.createdAt)).limit(50);

  helpdesk = (examId: string) => this.#db.select({ id: notifications.id, applicationNo: contacts.applicationNo, phone: contacts.phone, kind: notifications.kind, text: notifications.text }).from(notifications)
    .leftJoin(contacts, eq(contacts.applicationId, notifications.applicationId)).where(and(eq(notifications.examId, examId), eq(notifications.status, 'helpdesk'))).limit(1000);

  async toldByHelpdesk(id: string, by: string) {
    await this.#db.transaction(async (tx) => {
      const [done] = await tx.update(notifications).set({ status: 'told_by_helpdesk', deliveredAt: this.#now() }).where(and(eq(notifications.id, id), eq(notifications.status, 'helpdesk'))).returning();
      if (!done) throw new HttpError(409, 'not_on_list', 'This candidate is not on the helpdesk list');
      await audit(tx, this.#now(), { actor: by, action: 'notification.told', target: id });
    });
  }

  async progress(examId: string) {
    const told = await this.#db.select({ kind: notifications.kind, status: notifications.status, people: count() }).from(notifications).where(eq(notifications.examId, examId)).groupBy(notifications.kind, notifications.status);
    const tries = await this.#db.select({ kind: notifications.kind, channel: deliveries.channel, status: deliveries.status, messages: count() }).from(deliveries)
      .innerJoin(notifications, eq(notifications.id, deliveries.notificationId)).where(eq(notifications.examId, examId)).groupBy(notifications.kind, deliveries.channel, deliveries.status);
    const [broadcast] = await this.#db.select({ total: broadcasts.total, done: broadcasts.done }).from(broadcasts).where(eq(broadcasts.examId, examId));
    return { told, tries, broadcast: broadcast ?? null };
  }
}

export const texts = {
  result: (number: number, reason: string) => number === 1
    ? `SRB: the result of your exam is published. See it with your application number and date of birth at ${config.publicUrl}/result`
    : `SRB: your published result has been corrected (revision ${number}: ${reason}). See what changed at ${config.publicUrl}/result`,
  seat: (d: { centreName?: string | null; centre?: string | null; shift?: number | null }) => d.centre
    ? `SRB: your exam centre has changed to ${d.centreName ?? d.centre}, shift ${d.shift}. Your old admit card is no longer valid. Download the new one at ${config.publicUrl}`
    : `SRB: your exam seat has been withdrawn and your admit card is no longer valid. We will send your new centre soon.`,
  refund: (paise: number) => `SRB: Rs ${paise / 100} has been refunded to you.`,
};
