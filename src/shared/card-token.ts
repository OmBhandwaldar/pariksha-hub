import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from './config.ts';

/** A random code with a short signature. It says nothing about the candidate; its status is looked up live. */
const signature = (code: string) => createHmac('sha256', config.cardSecret).update(code).digest('base64url').slice(0, 16);

export function newCardToken() {
  const code = randomBytes(12).toString('base64url');
  return `${code}.${signature(code)}`;
}

/** The same name always gives the same code, so a rebuilt read model shows the codes people already have. It cannot be guessed without the secret. */
export function tokenFor(name: string) {
  const code = createHmac('sha256', config.cardSecret).update(`code:${name}`).digest('base64url').slice(0, 16);
  return `${code}.${signature(code)}`;
}

export function isGenuine(token: string) {
  const [code, given, extra] = token.split('.');
  if (!code || !given || extra !== undefined) return false;
  const a = Buffer.from(signature(code));
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}
