import { startService } from '../../shared/service.ts';
import { log } from '../../shared/trace.ts';
import { routes } from './api.ts';
import { consumers } from './consumers.ts';
import { Payments } from './domain.ts';
import { httpGateway } from './gateway.ts';

await startService('payments', {
  routes: (app, ctx) => {
    const payments = new Payments(ctx.db, httpGateway, ctx.clock.now);
    routes(app, ctx.db, payments);
    const repeat = (everyMs: number, what: string, job: () => Promise<void>) => {
      const run = () => job().catch((e) => log.warn({ err: String(e) }, what)).finally(() => setTimeout(run, everyMs));
      void run();
    };
    repeat(1000, 'status checks', () => payments.checkOpenOrders());
    repeat(1000, 'fee expiry', () => payments.expireOverdue());
  },
  consumers: (ctx) => consumers(ctx.db, ctx.broker, new Payments(ctx.db, httpGateway, ctx.clock.now)),
});
