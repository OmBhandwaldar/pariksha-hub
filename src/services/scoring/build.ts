import type { Context } from '../../shared/service.ts';
import { downloadLink, getObject, putObject } from '../../shared/storage.ts';
import { Scoring } from './domain.ts';

const store = { put: (key: string, image: Uint8Array) => putObject('sheets', key, image, 'image/png'), get: (key: string) => getObject('sheets', key), link: (key: string) => downloadLink('sheets', key) };
export const build = (ctx: Context) => new Scoring(ctx.db, store, ctx.clock.now);
