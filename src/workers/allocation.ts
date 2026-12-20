import { build } from '../services/allocation/build.ts';
import { ALLOCATION_QUEUE } from '../services/allocation/domain.ts';
import { deadLetterAlert } from '../shared/inbox.ts';
import { startWorker } from '../shared/service.ts';

await startWorker('allocation', (ctx) => ctx.broker.consume({
  queue: ALLOCATION_QUEUE, prefetch: 1, onDead: deadLetterAlert(ctx.db, ALLOCATION_QUEUE),
  handler: (e) => build(ctx).run(String(e.data.runId)),
}));
