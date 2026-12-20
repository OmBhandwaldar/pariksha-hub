import type { Redis } from 'ioredis';
import { config } from '../../shared/config.ts';
import { tracedFetch } from '../../shared/trace.ts';
import type { Post } from './departments.ts';
import type { Channel, Pace, Vendor } from './domain.ts';

export const httpVendor: Vendor = async (channel, message) => {
  const response = await tracedFetch(`${config.vendorUrl(channel)}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...message, receiptUrl: config.receiptUrl }),
  });
  if (response.ok) return 'accepted';
  // "Too fast" and "down" mean it was not taken. Anything else is unclear.
  if (response.status === 429 || response.status === 503) return 'refused';
  throw new Error(`${channel} vendor answered ${response.status}`);
};

export const httpDepartment: Post = (department, body, headers) => tracedFetch(`${config.departmentUrl}/departments/${department}/alerts`, { method: 'POST', body, headers });

/** Hands out evenly spaced turns. The next free turn is kept in Redis, so any number of workers share one limit. */
const TAKE_TURN = `
  local t = redis.call('TIME')
  local now = t[1] * 1000 + t[2] / 1000
  local turn = math.max(now, tonumber(redis.call('GET', KEYS[1]) or '0'))
  redis.call('SET', KEYS[1], string.format('%.3f', turn + tonumber(ARGV[1])), 'PX', 60000)
  return tostring(math.ceil(turn - now))`;

export function redisPace(redis: Redis, perSecond: Record<Channel, number>): Pace {
  return async (channel) => {
    for (;;) {
      try {
        const wait = Number(await redis.eval(TAKE_TURN, 1, `turn:${channel}`, String(1000 / perSecond[channel])));
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        return;
        // Without Redis we cannot share the limit, so sending waits rather than flooding the vendor.
      } catch { await new Promise((r) => setTimeout(r, 1000)); }
    }
  };
}
