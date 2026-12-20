import { subscribe } from '../../shared/inbox.ts';
import { startService } from '../../shared/service.ts';
import { routes } from './api.ts';
import { build } from './build.ts';
import { handlers } from './consumers.ts';

await startService('scoring', {
  routes: (app, ctx) => routes(app, ctx.db, build(ctx)),
  consumers: (ctx) => {
    const table = handlers(build(ctx));
    return subscribe(ctx.db, ctx.broker, { queue: 'scoring.events', events: Object.keys(table), handlers: table, prefetch: 20 });
  },
});
