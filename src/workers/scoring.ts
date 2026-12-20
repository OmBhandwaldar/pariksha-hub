import { build } from '../services/scoring/build.ts';
import { CHECK_QUEUE, SCAN_QUEUE, SCORE_QUEUE } from '../services/scoring/domain.ts';
import { deadLetterAlert } from '../shared/inbox.ts';
import { startWorker } from '../shared/service.ts';

/** JOB=scan reads uploaded images. JOB=score marks them and checks whether a release is complete. */
const queues = process.env.JOB === 'scan' ? [SCAN_QUEUE] : [SCORE_QUEUE, CHECK_QUEUE];
await startWorker('scoring', (ctx) => {
  const scoring = build(ctx);
  return Promise.all(queues.map((queue) => ctx.broker.consume({
    queue, prefetch: queue === SCAN_QUEUE ? 10 : 2, onDead: deadLetterAlert(ctx.db, queue), handler: (e) => scoring.runJob(queue, e.data),
  })));
});
