import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../shared/auth.ts';
import { config } from '../shared/config.ts';
import { callbackSender, startSimulator } from './common.ts';

/** SMS and WhatsApp vendors. VENDOR picks the channel; only the defaults differ. */
const channel = process.env.VENDOR === 'whatsapp' ? 'whatsapp' as const : 'sms' as const;
const sms = channel === 'sms';
const faults = z.object({
  ratePerSecond: z.number().positive().default(sms ? 100 : 1000),
  /** Share of accepted messages that are lost without any error. */
  dropRate: z.number().min(0).max(1).default(sms ? 0.02 : 0),
  receiptDelayMs: z.number().nonnegative().default(sms ? 200 : 2000),
  down: z.boolean().default(false),
});

const message = z.object({ key: z.string(), to: z.string(), text: z.string(), receiptUrl: z.url() });
type Sent = { key: string; to: string; text: string; delivered: boolean };
const sent = new Map<string, Sent>();
/** Every request that was accepted, including repeats: this is how duplicates are caught. */
const accepted: string[] = [];
let windowStart = 0;
let inWindow = 0;
let rejected = 0;

/** Same message, same fate: drops are random but repeatable. */
const chance = (key: string) => createHash('sha256').update(key).digest().readUInt32BE(0) / 2 ** 32;

await startSimulator(channel, faults, (app, get, clock) => {
  const receipts = callbackSender(clock);
  app.post('/messages', (req, res) => {
    if (get().down) throw new HttpError(503, 'unavailable', 'Vendor is down');
    const now = Date.now();
    if (now - windowStart >= 1000) { windowStart = now; inWindow = 0; }
    if (++inWindow > get().ratePerSecond) { rejected++; throw new HttpError(429, 'too_fast', 'Slow down'); }
    const body = message.parse(req.body);
    accepted.push(body.key);
    if (!sent.has(body.key)) {
      const delivered = chance(body.key) >= get().dropRate;
      sent.set(body.key, { key: body.key, to: body.to, text: body.text, delivered });
      // A dropped message gets no receipt and no error: silence is the only sign.
      if (delivered) receipts.send(body.receiptUrl, { channel, key: body.key, status: 'delivered' }, config.vendorSecret, get().receiptDelayMs, req.header('x-trace-id'));
    }
    res.status(202).json({ vendorId: randomUUID() });
  });
  app.get('/ledger', (req, res) => {
    const prefix = String(req.query.keyPrefix ?? '');
    const matching = [...sent.values()].filter((s) => s.key.startsWith(prefix));
    res.json({ messages: matching, requests: accepted.filter((k) => k.startsWith(prefix)).length, rejected });
  });
});
