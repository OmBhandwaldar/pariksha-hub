/**
 * Runs once before any service starts: creates each service's database and login, applies its
 * migrations, and creates the file buckets. Safe to run again.
 */
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { config, SERVICES, type ServiceName } from './shared/config.ts';
import { ensureBuckets } from './shared/storage.ts';

async function retry<T>(what: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await fn(); } catch (error) {
      if (attempt === 60) throw error;
      if (attempt % 10 === 0) console.log(`waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

const adminClient = (service: ServiceName, database: string) => new pg.Client({
  host: service === 'lookup' ? config.pgLookupHost : config.pgHost,
  port: service === 'lookup' ? config.pgLookupPort : config.pgPort,
  user: config.pgAdminUser, password: config.pgAdminPassword, database,
});

async function withClient<T>(service: ServiceName, database: string, fn: (c: pg.Client) => Promise<T>) {
  const client = adminClient(service, database);
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

async function prepare(service: ServiceName) {
  await withClient(service, 'postgres', async (c) => {
    const password = c.escapeLiteral(`${config.servicePassword}-${service}`);
    const role = await c.query('select 1 from pg_roles where rolname = $1', [service]);
    await c.query(`${role.rowCount ? 'alter' : 'create'} role ${service} login password ${password}`);
    const db = await c.query('select 1 from pg_database where datname = $1', [service]);
    if (!db.rowCount) await c.query(`create database ${service}`);
    // Only its own login may connect: no service can read another's data.
    await c.query(`revoke connect on database ${service} from public`);
    await c.query(`grant connect on database ${service} to ${service}`);
  });
  await withClient(service, service, async (c) => {
    await migrate(drizzle(c), { migrationsFolder: new URL(`./services/${service}/migrations`, import.meta.url).pathname });
    await c.query(`grant select, insert, update, delete on all tables in schema public to ${service}`);
    await c.query(`grant usage, select on all sequences in schema public to ${service}`);
    await c.query(`revoke update, delete on audit_log from ${service}`);
  });
  console.log(`ready: ${service}`);
}

await Promise.all([withRetryPostgres('applications'), withRetryPostgres('lookup')]);
for (const service of SERVICES) await prepare(service);
await retry('object storage', ensureBuckets);
console.log('migrations complete');

function withRetryPostgres(service: ServiceName) {
  return retry(`postgres for ${service}`, () => withClient(service, 'postgres', (c) => c.query('select 1')));
}
