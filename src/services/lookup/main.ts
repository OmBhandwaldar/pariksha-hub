import { z } from 'zod';
import { allow, userOf } from '../../shared/auth.ts';
import { subscribe } from '../../shared/inbox.ts';
import { redisLimiter } from '../../shared/limiter.ts';
import type { Tx } from '../../shared/db.ts';
import type { Envelope } from '../../shared/events.ts';
import { startService } from '../../shared/service.ts';
import { downloadLink } from '../../shared/storage.ts';
import { routes } from './api.ts';
import { cardRoutes } from './cards-api.ts';
import { cardHandlers } from './cards.ts';
import { rebuildLookup } from './rebuild.ts';
import { ResultReader, resultRoutes } from './results-api.ts';
import { resultHandlers } from './results.ts';

await startService('lookup', {
  routes: (app, ctx) => {
    routes(app, ctx);
    cardRoutes(app, ctx.db, (key) => downloadLink('cards', key));
    app.post('/rebuild', allow('controller'), async (req, res) => {
      const options = z.object({ examId: z.uuid().optional(), deleteFirst: z.boolean().default(false) }).parse(req.body ?? {});
      await rebuildLookup(ctx.db, ctx.clock.now(), userOf(req).subject, options);
      res.status(202).json({ started: true });
    });
    resultRoutes(app, new ResultReader(ctx.db, ctx.redis, ctx.clock.now), redisLimiter(ctx.redis), (key) => downloadLink('sheets', key));
  },
  // Separate queues, so a large result load never delays news about admit cards.
  consumers: async (ctx) => {
    const start = (queue: string, handlers: Record<string, (tx: Tx, e: Envelope) => Promise<void>>) =>
      subscribe(ctx.db, ctx.broker, { queue, events: Object.keys(handlers), handlers, prefetch: 20 });
    await start('lookup.cards', cardHandlers());
    await start('lookup.results', resultHandlers(ctx.clock.now));
  },
});
