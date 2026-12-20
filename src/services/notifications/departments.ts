import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm';
import { config } from '../../shared/config.ts';
import type { Db, Tx } from '../../shared/db.ts';
import { raiseAlert } from '../../shared/inbox.ts';
import { sign } from '../../shared/signature.ts';
import { log, runWithTrace } from '../../shared/trace.ts';
import { departmentAlerts } from './schema.ts';

const MINUTE = 60_000;
/** Waits after each failed try. The last one repeats for as long as it takes: an alert is never dropped. */
const BACKOFF_MS = [MINUTE, 5 * MINUTE, 15 * MINUTE, 60 * MINUTE];
export type Post = (department: string, body: string, headers: Record<string, string>) => Promise<{ ok: boolean; status: number }>;
export const departmentSecret = (department: string) => `${config.departmentSecret}-${department}`;

export class DepartmentAlerts {
  #db: Db; #post: Post; #now: () => Date;
  constructor(db: Db, post: Post, now: () => Date) { this.#db = db; this.#post = post; this.#now = now; }

  async add(tx: Tx, a: { id: string; examId: string; department: string; revision: number; body: Record<string, unknown> }) {
    await tx.insert(departmentAlerts).values({ ...a, body: { id: a.id, type: 'selection.announced', ...a.body }, nextAttemptAt: this.#now(), createdAt: this.#now() }).onConflictDoNothing();
  }

  /**
   * Sends whatever is due. The next try is saved before sending, so two workers never take the same alert,
   * and a crash only means it goes again later with the same ID.
   */
  async sendDue(limit = 20) {
    const taken = await this.#db.transaction(async (tx) => {
      const due = await tx.select({ id: departmentAlerts.id }).from(departmentAlerts).where(and(eq(departmentAlerts.status, 'waiting'), lte(departmentAlerts.nextAttemptAt, this.#now())))
        .orderBy(asc(departmentAlerts.revision)).limit(limit).for('update', { skipLocked: true });
      if (due.length === 0) return [];
      const steps = sql.raw(`(array[${BACKOFF_MS.join(',')}]::bigint[])`);
      return tx.update(departmentAlerts).set({
        attempts: sql`${departmentAlerts.attempts} + 1`,
        nextAttemptAt: sql`${this.#now().toISOString()}::timestamptz + ${steps}[least(${departmentAlerts.attempts} + 1, ${BACKOFF_MS.length})] * interval '1 millisecond'`,
      }).where(inArray(departmentAlerts.id, due.map((d) => d.id))).returning();
    });
    await Promise.all(taken.map((a) => runWithTrace({ traceId: a.id, causationId: null }, () => this.#send(a))));
    return taken.length;
  }

  async #send(a: typeof departmentAlerts.$inferSelect) {
    const body = JSON.stringify(a.body);
    const timestamp = String(Math.floor(this.#now().getTime() / 1000));
    let problem: string;
    try {
      const answer = await this.#post(a.department, body, { 'content-type': 'application/json', 'x-timestamp': timestamp, 'x-signature': sign(departmentSecret(a.department), timestamp, body) });
      if (answer.ok) {
        await this.#db.update(departmentAlerts).set({ status: 'delivered', deliveredAt: this.#now(), lastError: null }).where(eq(departmentAlerts.id, a.id));
        return;
      }
      problem = `answered ${answer.status}`;
    } catch (error) { problem = String(error); }
    log.warn({ department: a.department, attempts: a.attempts, problem }, 'department alert will be sent again');
    await this.#db.update(departmentAlerts).set({ lastError: problem }).where(eq(departmentAlerts.id, a.id));
    if (a.attempts === BACKOFF_MS.length) await raiseAlert(this.#db, { kind: 'department-down', summary: `Department ${a.department} has not accepted revision ${a.revision} after ${a.attempts} tries. We keep trying every hour`, detail: { alertId: a.id }, attempts: a.attempts, traceId: a.id });
  }

  list = (filter: { department?: string; examId?: string }) => this.#db.select().from(departmentAlerts)
    .where(and(filter.department ? eq(departmentAlerts.department, filter.department) : undefined, filter.examId ? eq(departmentAlerts.examId, filter.examId) : undefined)).orderBy(asc(departmentAlerts.revision)).limit(500);
}
