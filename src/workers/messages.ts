import { build } from '../services/notifications/build.ts';
import { queueFor, type Channel } from '../services/notifications/domain.ts';
import { deadLetterAlert } from '../shared/inbox.ts';
import { startWorker } from '../shared/service.ts';

/** CHANNEL=sms or whatsapp. Each vendor has its own worker, so a slow one cannot hold up the other. */
const channel: Channel = process.env.CHANNEL === 'whatsapp' ? 'whatsapp' : 'sms';
/**
 * Messages one copy may hold. After a stall, all of them can reach the vendor in the same second, so for SMS
 * the pace (90 a second) plus these 9 stays under the vendor's 100.
 */
const HELD = channel === 'sms' ? { urgent: 4, bulk: 5 } : { urgent: 20, bulk: 60 };
await startWorker('notifications', (ctx) => {
  const { notifications } = build(ctx);
  return Promise.all([true, false].map((urgent) => {
    const queue = queueFor(channel, urgent);
    const tellStaff = deadLetterAlert(ctx.db, queue);
    return ctx.broker.consume({
      // Short waits: after about a minute of refusals the other channel is quicker.
      queue, prefetch: urgent ? HELD.urgent : HELD.bulk, retryDelaysMs: [1000, 5000, 15_000, 30_000],
      handler: (e) => notifications.send(String(e.data.deliveryId)),
      onDead: async (e, error, attempts) => { if (e) await notifications.giveUp(String(e.data.deliveryId)); else await tellStaff(e, error, attempts); },
    });
  }));
});
