import { subscribe } from '../../shared/inbox.ts';
import { startService } from '../../shared/service.ts';
import { downloadLink } from '../../shared/storage.ts';
import { routes } from './api.ts';
import { cardRoutes } from './cards-api.ts';
import { cardHandlers } from './cards.ts';

await startService('lookup', {
  routes: (app, ctx) => {
    routes(app, ctx);
    cardRoutes(app, ctx.db, (key) => downloadLink('cards', key));
  },
  consumers: (ctx) => {
    const table = cardHandlers();
    return subscribe(ctx.db, ctx.broker, { queue: 'lookup.events', events: Object.keys(table), handlers: table, prefetch: 20 });
  },
});
