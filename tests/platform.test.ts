import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, describe, expect, test } from 'vitest';
import { Clock } from '../src/shared/clock.ts';
import { config, SERVICES } from '../src/shared/config.ts';
import { databaseFor } from '../src/shared/db.ts';
import pg from 'pg';

describe('clock', () => {
  // Its own Redis database, so the demo clock is untouched.
  const redis = new Redis(config.redisUrl, { db: 9 });
  afterAll(async () => { await redis.flushdb(); await redis.quit(); });

  test('moves forward for every process and refuses to go back', async () => {
    const a = new Clock(redis);
    const b = new Clock(redis);
    const tomorrow = new Date(Date.now() + 86_400_000);
    await a.advanceTo(tomorrow);
    await b.refresh();
    expect(Math.abs(b.now().getTime() - tomorrow.getTime())).toBeLessThan(1000);
    await expect(b.advanceTo(new Date())).rejects.toThrow('cannot move backwards');
  });

  test('keeps its last known time when Redis is unreachable', async () => {
    const down = new Redis('redis://localhost:1', { maxRetriesPerRequest: 0, retryStrategy: () => null, lazyConnect: true });
    down.on('error', () => {});
    const clock = new Clock(down);
    await clock.refresh();
    expect(Math.abs(clock.now().getTime() - Date.now())).toBeLessThan(1000);
  });
});

describe('service isolation', () => {
  test('a service cannot log in to another service database', async () => {
    const client = new pg.Client({
      host: config.pgHost, port: config.pgPort, user: 'payments',
      password: `${config.servicePassword}-payments`, database: 'scoring',
    });
    await expect(client.connect()).rejects.toThrow(/permission denied/);
  });

  test('a service cannot rewrite its own audit log', async () => {
    const { pool } = databaseFor('payments', 1);
    await pool.query(`insert into audit_log (at, actor, action, target, trace_id) values (now(), 'test', 'test', $1, 'test')`, [randomUUID()]);
    await expect(pool.query(`update audit_log set actor = 'someone else'`)).rejects.toThrow(/permission denied/);
    await expect(pool.query('delete from audit_log')).rejects.toThrow(/permission denied/);
    await pool.end();
  });

  test('no service imports code from another service', () => {
    for (const service of SERVICES) {
      const dir = `src/services/${service}`;
      for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'))) {
        const imports = [...readFileSync(`${dir}/${file}`, 'utf8').matchAll(/from '([^']+)'/g)].map((m) => m[1]!);
        const foreign = imports.filter((i) => SERVICES.some((s) => s !== service && i.includes(`/${s}/`)));
        expect(foreign, `${dir}/${file}`).toEqual([]);
      }
    }
  });
});
