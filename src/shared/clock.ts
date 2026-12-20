import { Redis } from 'ioredis';
import { config } from './config.ts';

/**
 * Time the system can be told. The offset lives in Redis, is never negative and only grows, so
 * virtual time is never behind real time. If Redis is down we keep the last known offset:
 * the worst case is opening late, never early.
 */
const KEY = 'clock:offset-ms';
const ADVANCE = `
  local current = tonumber(redis.call('GET', KEYS[1]) or '0')
  local wanted = tonumber(ARGV[1])
  if wanted > current then redis.call('SET', KEYS[1], ARGV[1]) return ARGV[1] end
  return tostring(current)`;

export class Clock {
  #redis: Redis;
  #offset = 0;
  #timer: NodeJS.Timeout | null = null;

  constructor(redis: Redis) { this.#redis = redis; }

  now = (): Date => new Date(Date.now() + this.#offset);

  async refresh() {
    try { this.#offset = Math.max(this.#offset, Number(await this.#redis.get(KEY) ?? 0)); } catch { /* keep the last value */ }
  }

  async start(everyMs = 200) {
    await this.refresh();
    this.#timer = setInterval(() => void this.refresh(), everyMs);
    this.#timer.unref();
    return this;
  }

  /** Moves time forward to the target. A target in the past is refused. */
  async advanceTo(target: Date): Promise<Date> {
    const offset = target.getTime() - Date.now();
    if (target < this.now()) throw new RangeError('the clock cannot move backwards');
    this.#offset = Math.max(this.#offset, Number(await this.#redis.eval(ADVANCE, 1, KEY, String(Math.ceil(offset)))));
    return this.now();
  }

  stop() { if (this.#timer) clearInterval(this.#timer); }
}

export function connectRedis() {
  const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: true, commandTimeout: 1000, retryStrategy: () => 500 });
  redis.on('error', () => {});
  return redis;
}
