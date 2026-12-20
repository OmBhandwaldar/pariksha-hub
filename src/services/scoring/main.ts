import { subscribe } from '../../shared/inbox.ts';
import { startService } from '../../shared/service.ts';
import { routes } from './api.ts';
import { build } from './build.ts';
import { handlers } from './consumers.ts';
import { Objections } from './objections.ts';

await startService('scoring', {
  routes: (app, ctx) => routes(app, build(ctx), new Objections(ctx.db, ctx.clock.now)),
  consumers: (ctx) => {
    const table = handlers(build(ctx), new Objections(ctx.db, ctx.clock.now));
    return subscribe(ctx.db, ctx.broker, { queue: 'scoring.events', events: Object.keys(table), handlers: table, prefetch: 20 });
  },
});
