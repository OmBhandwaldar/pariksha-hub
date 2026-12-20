import { build } from '../services/notifications/build.ts';
import { startWorker } from '../shared/service.ts';
import { log } from '../shared/trace.ts';

/** Tries last for days, so they are kept in the database on the system clock rather than in broker delay queues. */
await startWorker('notifications', async (ctx) => {
  const { departments } = build(ctx);
  const next = () => departments.sendDue().catch((e) => { log.warn({ err: String(e) }, 'could not send alerts'); return 0; }).then((sent) => setTimeout(next, sent > 0 ? 0 : 250));
  void next();
});
