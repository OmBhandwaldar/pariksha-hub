import { build } from '../services/notifications/build.ts';
import { queueFor, type Channel } from '../services/notifications/domain.ts';
import { deadLetterAlert } from '../shared/inbox.ts';
import { startWorker } from '../shared/service.ts';

/** CHANNEL=sms or whatsapp. Each vendor has its own worker, so a slow one cannot hold up the other. */
const channel: Channel = process.env.CHANNEL === 'whatsapp' ? 'whatsapp' : 'sms';
await startWorker('notifications', (ctx) => {
  const { notifications } = build(ctx);
  return Promise.all([true, false].map((urgent) => {
    const queue = queueFor(channel, urgent);
    const tellStaff = deadLetterAlert(ctx.db, queue);
    return ctx.broker.consume({
      // Short waits: after about a minute of refusals the other channel is quicker.
      queue, prefetch: urgent ? 20 : 60, retryDelaysMs: [1000, 5000, 15_000, 30_000],
      handler: (e) => notifications.send(String(e.data.deliveryId)),
      onDead: async (e, error, attempts) => { if (e) await notifications.giveUp(String(e.data.deliveryId)); else await tellStaff(e, error, attempts); },
    });
  }));
});
