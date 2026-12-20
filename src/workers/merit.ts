import { BUILD_QUEUE, Results, type BuildJob } from '../services/results/domain.ts';
import { deadLetterAlert } from '../shared/inbox.ts';
import { startWorker } from '../shared/service.ts';

await startWorker('results', (ctx) => {
  const results = new Results(ctx.db, ctx.clock.now);
  return ctx.broker.consume({
    // Short first waits: usually the last few scores are only a moment behind.
    queue: BUILD_QUEUE, prefetch: 1, retryDelaysMs: [500, 1000, 2000, 5000, 15_000, 60_000, 300_000], onDead: deadLetterAlert(ctx.db, BUILD_QUEUE),
    handler: (e) => results.build(e.data as BuildJob),
  });
});
