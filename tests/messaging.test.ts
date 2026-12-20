import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, test } from 'vitest';
import amqp from 'amqplib';
import { signToken } from '../src/shared/auth.ts';
import { Broker } from '../src/shared/broker.ts';
import { config } from '../src/shared/config.ts';
import { staffAlerts } from '../src/shared/base-schema.ts';
import { PermanentError, toEnvelope, type Envelope } from '../src/shared/events.ts';
import { sendHistory } from '../src/shared/history.ts';
import { createApp, finishApp } from '../src/shared/http.ts';
import { deadLetterAlert, subscribe } from '../src/shared/inbox.ts';
import { emit, enqueue, relayOnce } from '../src/shared/outbox.ts';
import { operatorRoutes } from '../src/shared/service.ts';
import { currentTrace, runWithTrace } from '../src/shared/trace.ts';
import { eventually, testDatabase } from './helpers.ts';

let t: Awaited<ReturnType<typeof testDatabase>>;
const broker = new Broker();
const queues: string[] = [];
const newQueue = () => { const q = `test.${randomUUID()}`; queues.push(q); return q; };
const message = (type: string, data = {}) => ({ type, aggregateId: 'a1', occurredAt: new Date(), data });

beforeAll(async () => { t = await testDatabase('notifications'); });
afterAll(async () => {
  await broker.close();
  const c = await amqp.connect(config.rabbitUrl);
  const ch = await c.createChannel();
  for (const q of queues) for (const name of [q, `${q}.dlq`, `${q}.retry.50`]) await ch.deleteQueue(name);
  await c.close();
  await t.drop();
});

test('an event saved just before a crash is still published afterwards', async () => {
  const type = `Saved.${randomUUID()}`;
  const queue = newQueue();
  const received: unknown[] = [];
  await subscribe(t.db, broker, { queue, events: [type], handlers: { [type]: async (_tx, e) => { received.push(e.data); } } });
  await t.db.transaction((tx) => emit(tx, message(type, { n: 1 })));

  const unreachable = new Broker('amqp://localhost:1');
  await expect(relayOnce(t.db, unreachable)).rejects.toThrow();
  await relayOnce(t.db, broker);

  await eventually(() => expect(received).toEqual([{ n: 1 }]));
});

test('nothing is announced when the change itself is rolled back', async () => {
  await expect(t.db.transaction(async (tx) => {
    await emit(tx, message('NeverHappened'));
    throw new Error('change failed');
  })).rejects.toThrow('change failed');
  expect(await relayOnce(t.db, broker)).toBe(0);
});

test('the same message delivered five times has one effect', async () => {
  const queue = newQueue();
  let effects = 0;
  let deliveries = 0;
  const stop = await subscribe(t.db, broker, { queue, handlers: { Work: async () => { effects++; } } });
  const envelope = toEnvelope(message('Work'));
  await broker.publishAll(Array.from({ length: 5 }, () => ({ kind: 'job' as const, destination: queue, envelope })));
  const last = toEnvelope(message('Last'));
  const done = newQueue();
  await broker.consume({ queue: done, handler: async () => { deliveries++; } });
  await broker.publishAll([{ kind: 'job', destination: done, envelope: last }]);
  await eventually(() => expect(deliveries).toBe(1));
  await eventually(async () => expect(await broker.depth(queue)).toBe(0));
  await stop();
  expect(effects).toBe(1);
});

test('a failing message is retried and its failed attempts leave nothing behind', async () => {
  const queue = newQueue();
  const follow = `Follow.${randomUUID()}`;
  let attempts = 0;
  await subscribe(t.db, broker, {
    queue, retryDelaysMs: [50, 50, 50],
    handlers: { Flaky: async (tx) => { await emit(tx, message(follow)); if (++attempts < 3) throw new Error('vendor is down'); } },
  });
  const listener = newQueue();
  let announced = 0;
  await broker.consume({ queue: listener, events: [follow], handler: async () => { announced++; } });
  await broker.publishAll([{ kind: 'job', destination: queue, envelope: toEnvelope(message('Flaky')) }]);

  await eventually(() => expect(attempts).toBe(3));
  await eventually(async () => { await relayOnce(t.db, broker); expect(announced).toBe(1); });
});

test('a message that can never succeed is set aside, staff are told, and the queue moves on', async () => {
  const queue = newQueue();
  const handled: string[] = [];
  await broker.consume({
    queue, prefetch: 1, retryDelaysMs: [50], onDead: deadLetterAlert(t.db, queue),
    handler: async (e) => { if (e.aggregateId === 'bad') throw new PermanentError('image is corrupt'); handled.push(e.aggregateId); },
  });
  const job = (id: string) => ({ kind: 'job' as const, destination: queue, envelope: toEnvelope({ ...message('Scan'), aggregateId: id }) });
  await broker.publishAll([job('one'), job('bad'), job('two'), job('three')]);

  await eventually(() => expect(handled).toEqual(['one', 'two', 'three']));
  await eventually(async () => expect(await broker.depth(`${queue}.dlq`).catch(() => 0)).toBe(1));
  const alerts = await t.db.select().from(staffAlerts);
  expect(alerts.map((a) => a.summary)).toContain(`${queue}: image is corrupt`);
});

test('once the cause is fixed, staff can send set-aside messages through again', async () => {
  const type = `Fixed.${randomUUID()}`;
  const queue = newQueue();
  let fixed = false;
  const done: string[] = [];
  await subscribe(t.db, broker, { queue, events: [type], handlers: { [type]: async (_tx, e) => { if (!fixed) throw new PermanentError('not yet'); done.push(e.id); } } });
  await t.db.transaction((tx) => emit(tx, message(type)));
  await relayOnce(t.db, broker);
  await eventually(async () => expect(await broker.depth(`${queue}.dlq`)).toBe(1));

  const app = createApp();
  operatorRoutes(app, { db: t.db, broker, clock: { now: () => new Date() } });
  finishApp(app);
  const server = app.listen(0);
  await once(server, 'listening');
  const replay = (role: 'controller' | 'helpdesk') => fetch(`http://localhost:${(server.address() as AddressInfo).port}/ops/dead-letters/${queue}/replay`, { method: 'POST', headers: { authorization: `Bearer ${signToken({ subject: role, role })}` } });
  fixed = true;
  expect((await replay('helpdesk')).status).toBe(403);
  expect(await (await replay('controller')).json()).toEqual({ sentAgain: 1 });
  await eventually(() => expect(done).toHaveLength(1));
  expect(await broker.depth(`${queue}.dlq`)).toBe(0);
  server.close();
  server.closeAllConnections();
});

test('a service can send its stored events again to one queue, for one exam', async () => {
  const [wanted, unwanted] = [`Wanted.${randomUUID()}`, `Unwanted.${randomUUID()}`];
  await t.db.transaction((tx) => emit(tx, message(wanted, { examId: 'A', n: 1 }), message(wanted, { examId: 'B', n: 2 }), message(unwanted, { examId: 'A', n: 3 }), message(wanted, { examId: 'A', n: 4 })));
  while (await relayOnce(t.db, broker)) { /* until empty */ }
  const queue = newQueue();
  const received: Envelope[] = [];
  await broker.consume({ queue, handler: async (e) => { received.push(e); } });
  expect(await sendHistory(t.db, broker, { examId: 'A', queues: [{ queue, events: [wanted] }] })).toBe(2);
  await eventually(() => expect(received.map((e) => e.data.n)).toEqual([1, 4]));
  expect(received[0]!.type).toBe(wanted);
});

test('one trace ID follows a request through a job into the next event', async () => {
  const queue = newQueue();
  const seen: string[] = [];
  await broker.consume({ queue, handler: async () => { seen.push(currentTrace().traceId); } });
  await runWithTrace({ traceId: 'trace-42', causationId: null }, () =>
    t.db.transaction((tx) => enqueue(tx, queue, message('Job'))));
  await relayOnce(t.db, broker);
  await eventually(() => expect(seen).toEqual(['trace-42']));
});
