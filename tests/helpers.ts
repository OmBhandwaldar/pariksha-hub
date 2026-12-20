import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { config, type ServiceName } from '../src/shared/config.ts';
import type { Db } from '../src/shared/db.ts';

const admin = (database: string) => ({
  host: config.pgHost, port: config.pgPort, user: config.pgAdminUser, password: config.pgAdminPassword, database,
});

/** A throwaway database with one service's real migrations, so tests never touch demo data. */
export async function testDatabase(service: ServiceName) {
  const name = `test_${randomUUID().replaceAll('-', '')}`;
  const root = new pg.Client(admin('postgres'));
  await root.connect();
  await root.query(`create database ${name}`);
  const pool = new pg.Pool({ ...admin(name), max: 10 });
  let dropping = false;
  // Dropping the database cuts idle connections. Any other connection error is a real problem.
  pool.on('connect', (c) => c.on('error', (e) => { if (!dropping) throw e; }));
  pool.on('error', (e) => { if (!dropping) throw e; });
  const db = drizzle(pool) as unknown as Db;
  await migrate(drizzle(pool), { migrationsFolder: `src/services/${service}/migrations` });
  const drop = async () => {
    dropping = true;
    await pool.end();
    await root.query(`drop database ${name} with (force)`);
    await root.end();
  };
  return { db, pool, drop };
}

export async function eventually(check: () => Promise<void> | void, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try { return await check(); } catch (error) {
      if (Date.now() > end) throw error;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}
