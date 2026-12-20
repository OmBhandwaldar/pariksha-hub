import { asc, count, desc, eq, isNull } from 'drizzle-orm';
import type { Express } from 'express';
import type { Redis } from 'ioredis';
import { audit } from './audit.ts';
import { allow, HttpError, userOf } from './auth.ts';
import { auditLog, inbox, outbox, staffAlerts } from './base-schema.ts';
import { Broker } from './broker.ts';
import { Clock, connectRedis } from './clock.ts';
import { config, type ServiceName } from './config.ts';
import { databaseFor, type Db } from './db.ts';
import { answerHistoryRequests } from './history.ts';
import { createApp, finishApp, listen } from './http.ts';
import { startRelay } from './outbox.ts';
import { log } from './trace.ts';

export type Context = { db: Db; broker: Broker; clock: Clock; redis: Redis };

/** Runs the cleanup on docker stop. A kill skips it, which is safe: unfinished messages are redelivered. */
export function onShutdown(cleanup: () => Promise<void>) {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      setTimeout(() => process.exit(1), 8000).unref();
      void cleanup().finally(() => process.exit(0));
    });
  }
}

export async function openContext(name: ServiceName, poolSize = 10): Promise<Context> {
  const { db } = databaseFor(name, poolSize);
  const redis = connectRedis();
  return { db, broker: new Broker(), redis, clock: await new Clock(redis).start() };
}

/** Starts a service: HTTP API, outbox relay and event consumers. */
export async function startService(name: ServiceName, setup: {
  routes: (app: Express, ctx: Context) => void;
  consumers?: (ctx: Context) => Promise<unknown>;
}) {
  const ctx = await openContext(name);
  const app = createApp();
  setup.routes(app, ctx);
  operatorRoutes(app, ctx);
  finishApp(app);
  const server = listen(app, config.port, () => log.info({ port: config.port }, `${name} listening`));
  const stopRelay = startRelay(ctx.db, ctx.broker);
  // Consumers attach in the background, so the API works while the broker is down.
  void setup.consumers?.(ctx);
  void answerHistoryRequests(name, ctx);
  onShutdown(async () => { server.close(); await stopRelay(); await ctx.broker.close(); });
}

/** Starts a worker: a process that only takes jobs. */
export async function startWorker(name: ServiceName, consume: (ctx: Context) => Promise<unknown>) {
  const ctx = await openContext(name, 5);
  await consume(ctx);
  log.info('worker ready');
  onShutdown(async () => { await ctx.broker.close(); });
}

/** The same operator view on every service: trace, alerts, audit, outbox backlog and dead letters. */
export function operatorRoutes(app: Express, { db, broker, clock }: Pick<Context, 'db' | 'broker'> & { clock: Pick<Clock, 'now'> }) {
  const staff = allow('controller', 'approver', 'helpdesk');
  app.get('/ops/trace/:id', staff, async (req, res) => {
    const id = String(req.params.id);
    const [sent, handled, audited] = await Promise.all([
      db.select({ at: outbox.createdAt, kind: outbox.kind, name: outbox.destination, publishedAt: outbox.publishedAt })
        .from(outbox).where(eq(outbox.traceId, id)).orderBy(asc(outbox.seq)).limit(500),
      db.select({ at: inbox.handledAt, consumer: inbox.consumer, name: inbox.type })
        .from(inbox).where(eq(inbox.traceId, id)).limit(500),
      db.select({ at: auditLog.at, actor: auditLog.actor, name: auditLog.action, target: auditLog.target })
        .from(auditLog).where(eq(auditLog.traceId, id)).limit(500),
    ]);
    res.json({ sent, handled, audited });
  });
  app.get('/ops/alerts', staff, async (_req, res) => {
    res.json(await db.select().from(staffAlerts).orderBy(desc(staffAlerts.createdAt)).limit(200));
  });
  app.get('/ops/audit', staff, async (_req, res) => {
    res.json(await db.select().from(auditLog).orderBy(desc(auditLog.seq)).limit(200));
  });
  app.get('/ops/backlog', staff, async (_req, res) => {
    const [row] = await db.select({ waiting: count() }).from(outbox).where(isNull(outbox.publishedAt));
    res.json({ outboxWaiting: row!.waiting });
  });
  /** After the cause is fixed. A message that did take effect before is recognised and skipped. */
  app.post('/ops/dead-letters/:queue/replay', allow('controller'), async (req, res) => {
    const queue = String(req.params.queue);
    if (!/^[\w.-]{1,80}$/.test(queue)) throw new HttpError(400, 'bad_queue', 'Unknown queue');
    const sentAgain = await broker.replayDead(queue);
    await db.transaction((tx) => audit(tx, clock.now(), { actor: userOf(req).subject, action: 'dead-letters.replay', target: queue, reason: 'sent again', detail: { sentAgain } }));
    res.json({ sentAgain });
  });
}
