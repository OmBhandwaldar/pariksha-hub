import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import { signToken, type User } from '../../src/shared/auth.ts';
import type { Broker, Outgoing } from '../../src/shared/broker.ts';
import type { ServiceName } from '../../src/shared/config.ts';
import type { Db, Tx } from '../../src/shared/db.ts';
import { toEnvelope, type Envelope } from '../../src/shared/events.ts';
import { createApp, finishApp } from '../../src/shared/http.ts';
import { handleOnce } from '../../src/shared/inbox.ts';
import { relayOnce } from '../../src/shared/outbox.ts';
import { testDatabase } from '../helpers.ts';

type Handlers = Record<string, (tx: Tx, e: Envelope) => Promise<void>>;

/** A service on real Postgres and real HTTP. Events go in and out the same way the broker would carry them. */
export async function startHarness(service: ServiceName, setup: (db: Db, now: () => Date) => { routes: (app: Express) => void; handlers: Handlers }) {
  const database = await testDatabase(service);
  let time = new Date('2027-01-10T10:00:00Z');
  const { routes, handlers } = setup(database.db, () => time);
  const app = createApp();
  routes(app);
  finishApp(app);
  const server = app.listen(0);
  await once(server, 'listening');
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const published: Outgoing[] = [];
  const recorder = { publishAll: async (m: Outgoing[]) => { published.push(...m); } } as unknown as Broker;
  const drain = async () => { while (await relayOnce(database.db, recorder)) { /* until empty */ } };

  return {
    db: database.db,
    now: () => time,
    advance: (ms: number) => { time = new Date(time.getTime() + ms); },
    async request(method: string, path: string, { body, as, headers }: { body?: unknown; as?: User; headers?: Record<string, string> } = {}) {
      const response = await fetch(base + path, {
        method, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
        headers: { 'content-type': 'application/json', ...(as ? { authorization: `Bearer ${signToken(as)}` } : {}), ...headers },
      });
      const text = await response.text();
      let parsed: any = text;
      try { parsed = JSON.parse(text); } catch { /* plain text */ }
      return { status: response.status, body: parsed };
    },
    /** Delivers an event, optionally the very same one several times. */
    async deliver(type: string, data: Record<string, unknown>, { times = 1, version = 1, aggregateId = 'test', aggregateVersion = 0 } = {}) {
      const envelope = toEnvelope({ type, version, aggregateId, aggregateVersion, occurredAt: time, data });
      for (let i = 0; i < times; i++) await handleOnce(database.db, `${service}.events`, envelope, (tx) => handlers[type]!(tx, envelope));
    },
    async published(destination: string) {
      await drain();
      return published.filter((m) => m.destination === destination).map((m) => m.envelope);
    },
    async close() { server.close(); server.closeAllConnections(); await database.drop(); },
  };
}
