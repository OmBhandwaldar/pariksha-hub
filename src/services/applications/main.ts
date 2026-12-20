import { subscribe } from '../../shared/inbox.ts';
import { redisLimiter } from '../../shared/limiter.ts';
import { type Context, startService } from '../../shared/service.ts';
import { downloadLink, putObject } from '../../shared/storage.ts';
import { routes } from './api.ts';
import { handlers } from './consumers.ts';
import { Applications } from './domain.ts';

const photos = { put: (key: string, body: Uint8Array, type: string) => putObject('photos', key, body, type), link: (key: string) => downloadLink('photos', key) };
const build = (ctx: Context) => new Applications(ctx.db, photos, ctx.clock.now);

await startService('applications', {
  routes: (app, ctx) => routes(app, ctx.db, build(ctx), redisLimiter(ctx.redis)),
  consumers: (ctx) => {
    const table = handlers(build(ctx));
    return subscribe(ctx.db, ctx.broker, { queue: 'applications.events', events: Object.keys(table), handlers: table, prefetch: 20 });
  },
});
