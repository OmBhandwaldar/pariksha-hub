import { build } from '../services/admitcards/build.ts';
import { BULK_QUEUE, URGENT_QUEUE, type CardRef } from '../services/admitcards/domain.ts';
import { deadLetterAlert } from '../shared/inbox.ts';
import { startWorker } from '../shared/service.ts';

/** LANE=urgent or bulk. Separate workers, so one reissued card never waits behind a bulk run. */
const queue = process.env.LANE === 'urgent' ? URGENT_QUEUE : BULK_QUEUE;
await startWorker('admitcards', (ctx) => {
  const cards = build(ctx);
  return ctx.broker.consume({ queue, prefetch: 2, onDead: deadLetterAlert(ctx.db, queue), handler: (e) => cards.make(e.data.cards as CardRef[]) });
});
