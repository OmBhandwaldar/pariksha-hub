import { deadLetterAlert, subscribe } from '../../shared/inbox.ts';
import { startService } from '../../shared/service.ts';
import { log } from '../../shared/trace.ts';
import { routes } from './api.ts';
import { build } from './build.ts';
import { handlers } from './consumers.ts';
import { BROADCAST_QUEUE } from './domain.ts';

await startService('notifications', {
  routes: (app, ctx) => {
    const { notifications, departments } = build(ctx);
    routes(app, notifications, departments);
    const sweep = () => notifications.findLost().catch((e) => log.warn({ err: String(e) }, 'receipt check failed')).finally(() => setTimeout(sweep, 500));
    void sweep();
  },
  consumers: async (ctx) => {
    const { notifications, departments } = build(ctx);
    const table = handlers(notifications, departments);
    await subscribe(ctx.db, ctx.broker, { queue: 'notifications.events', events: Object.keys(table), handlers: table, prefetch: 20 });
    await ctx.broker.consume({
      queue: BROADCAST_QUEUE, prefetch: 1, onDead: deadLetterAlert(ctx.db, BROADCAST_QUEUE),
      handler: (e) => notifications.continueBroadcast(String(e.data.examId), Number(e.data.done)),
    });
  },
});
