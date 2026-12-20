import type { Redis } from 'ioredis';

/** Slows down guessing. Only failures count, so a busy result day is unaffected. */
export type FailureLimiter = { blocked(key: string): Promise<boolean>; failed(key: string): Promise<void> };

export const redisLimiter = (redis: Redis, allowed = 5, windowSeconds = 60): FailureLimiter => ({
  // If Redis is down we let people in: staying available matters more than slowing a guesser.
  blocked: async (key) => Number(await redis.get(`fail:${key}`).catch(() => 0)) >= allowed,
  failed: async (key) => {
    await redis.multi().incr(`fail:${key}`).expire(`fail:${key}`, windowSeconds).exec().catch(() => {});
  },
});
