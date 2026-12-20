import type { z } from 'zod';
import { Clock, connectRedis } from '../shared/clock.ts';
import { config } from '../shared/config.ts';
import { createApp, finishApp, listen } from '../shared/http.ts';
import { sign } from '../shared/signature.ts';
import { log } from '../shared/trace.ts';

/** Every simulator has GET/PUT /faults to inject failures. PUT replaces all switches; {} resets them. */
export async function startSimulator<S extends z.ZodType<object>>(name: string, faultSchema: S,
  setup: (app: ReturnType<typeof createApp>, faults: () => z.infer<S>, clock: Clock) => void) {
  const clock = await new Clock(connectRedis()).start();
  let faults = faultSchema.parse({});
  const app = createApp();
  app.get('/faults', (_req, res) => { res.json(faults); });
  app.put('/faults', (req, res) => { faults = faultSchema.parse(req.body); res.json(faults); });
  setup(app, () => faults, clock);
  finishApp(app);
  listen(app, config.port, () => log.info(`${name} simulator listening`));
}

type Pending = { dueAt: number; url: string; body: string; secret: string; traceId?: string };

/** Sends signed callbacks at their due time on the system clock, so "an hour late" needs no real waiting. */
export function callbackSender(clock: Clock) {
  const pending: Pending[] = [];
  setInterval(() => {
    const now = clock.now().getTime();
    for (let i = pending.length - 1; i >= 0; i--) {
      if (pending[i]!.dueAt <= now) void deliver(pending.splice(i, 1)[0]!);
    }
  }, 50).unref();

  async function deliver(p: Pending, attempt = 0): Promise<void> {
    const timestamp = String(Math.floor(clock.now().getTime() / 1000));
    try {
      const response = await fetch(p.url, {
        method: 'POST', body: p.body, signal: AbortSignal.timeout(5000),
        headers: { 'content-type': 'application/json', 'x-timestamp': timestamp, 'x-signature': sign(p.secret, timestamp, p.body),
          ...(p.traceId ? { 'x-trace-id': p.traceId } : {}) },
      });
      if (response.status < 500) return;
    } catch { /* retried below */ }
    if (attempt < 30) setTimeout(() => void deliver(p, attempt + 1), 1000);
  }
  return {
    send: (url: string, body: unknown, secret: string, delayMs = 0, traceId?: string) =>
      pending.push({ dueAt: clock.now().getTime() + delayMs, url, body: JSON.stringify(body), secret, traceId }),
    waiting: () => pending.length,
  };
}

export const hang = () => new Promise<never>(() => {});
