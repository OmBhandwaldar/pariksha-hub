import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { config, type ServiceName } from './config.ts';

export type Db = NodePgDatabase<Record<string, never>>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

// Counts and sums fit safely in a JS number at our scale.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

/** The database a service owns. Lookup has a separate Postgres so it outlives the main one. */
export function databaseFor(service: ServiceName, max = 10) {
  const lookup = service === 'lookup';
  const pool = new pg.Pool({
    host: lookup ? config.pgLookupHost : config.pgHost,
    port: lookup ? config.pgLookupPort : config.pgPort,
    user: service,
    password: `${config.servicePassword}-${service}`,
    database: service,
    max,
    connectionTimeoutMillis: 5000,
  });
  // Without a listener, a Postgres restart would crash the process.
  pool.on('error', () => {});
  return { pool, db: drizzle(pool) as unknown as Db };
}
