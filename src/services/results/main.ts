import { subscribe } from '../../shared/inbox.ts';
import { startService } from '../../shared/service.ts';
import { log } from '../../shared/trace.ts';
import { routes } from './api.ts';
import { handlers } from './consumers.ts';
import { Results } from './domain.ts';

await startService('results', {
  routes: (app, ctx) => {
    const results = new Results(ctx.db, ctx.clock.now);
    routes(app, results);
    const tick = () => results.tick().catch((e) => log.warn({ err: String(e) }, 'publication check failed')).finally(() => setTimeout(tick, 250));
    void tick();
  },
  consumers: (ctx) => {
    const table = handlers(new Results(ctx.db, ctx.clock.now));
    return subscribe(ctx.db, ctx.broker, { queue: 'results.events', events: Object.keys(table), handlers: table, prefetch: 20 });
  },
});
