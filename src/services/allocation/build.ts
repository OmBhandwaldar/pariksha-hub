import type { Context } from '../../shared/service.ts';
import { getObject, putObject } from '../../shared/storage.ts';
import { Allocation } from './domain.ts';

const store = { put: (key: string, body: Uint8Array) => putObject('snapshots', key, body, 'application/gzip'), get: (key: string) => getObject('snapshots', key) };
export const build = (ctx: Context) => new Allocation(ctx.db, store, ctx.clock.now);
