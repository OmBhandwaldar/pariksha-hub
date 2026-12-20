import { createHmac, timingSafeEqual } from 'node:crypto';

/** HMAC-SHA256 over "timestamp.body". Used for gateway callbacks, vendor receipts and department alerts. */
export const sign = (secret: string, timestamp: string, body: string | Buffer) =>
  createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex');

export function verify(secret: string, timestamp: string, body: string | Buffer, signature: string) {
  const expected = Buffer.from(sign(secret, timestamp, body));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
