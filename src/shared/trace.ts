import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { config } from './config.ts';

/** The trace ID follows one request through HTTP calls, events, jobs and log lines. */
type TraceContext = { traceId: string; causationId: string | null };
const storage = new AsyncLocalStorage<TraceContext>();

export const runWithTrace = <T>(ctx: TraceContext, fn: () => T): T => storage.run(ctx, fn);
export const currentTrace = (): TraceContext => storage.getStore() ?? { traceId: randomUUID(), causationId: null };

export const log = pino({
  level: config.logLevel,
  base: { service: process.env.SERVICE_NAME ?? 'local' },
  mixin: () => ({ traceId: storage.getStore()?.traceId }),
});

/** fetch with the trace ID attached and a hard timeout, so a hung vendor cannot hang us. */
export function tracedFetch(url: string, init: RequestInit & { timeoutMs?: number } = {}) {
  const { timeoutMs = 5000, ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set('x-trace-id', currentTrace().traceId);
  return fetch(url, { ...rest, headers, signal: AbortSignal.timeout(timeoutMs) });
}
