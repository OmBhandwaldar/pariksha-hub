import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { newCardToken } from '../../src/shared/card-token.ts';
import { cardRoutes } from '../../src/services/lookup/cards-api.ts';
import { cardHandlers } from '../../src/services/lookup/cards.ts';
import { startHarness } from './harness.ts';

let h: Awaited<ReturnType<typeof startHarness>>;
beforeAll(async () => { h = await startHarness('lookup', (db) => ({ routes: (app) => cardRoutes(app, db, async (key) => `link:${key}`), handlers: cardHandlers() })); });
afterAll(() => h.close());

const me = (id: string) => ({ subject: id, role: 'candidate' as const });
const seat = (applicationId: string, seatVersion: number, examId = 'e') => h.deliver('SeatAssigned', { examId, applicationId, centre: 'C1', centreName: 'Centre C1', shift: 1, seatVersion });
const card = (applicationId: string, cardVersion: number, seatVersion: number, token: string) =>
  h.deliver('CardIssued', { examId: 'e', applicationId, cardVersion, seatVersion, photoVersion: 1, token, objectKey: `k${cardVersion}` });
const check = async (token: string) => (await h.request('GET', `/verify/${token}`)).body;

test('a QR code shows valid, then replaced once a newer card exists', async () => {
  const id = randomUUID();
  const [one, two] = [newCardToken(), newCardToken()];
  await seat(id, 1);
  await card(id, 1, 1, one);
  expect((await check(one)).status).toBe('valid');
  await card(id, 2, 1, two);
  expect((await check(one)).status).toBe('replaced');
  expect((await check(two)).status).toBe('valid');
});

test('a move makes the old card invalid at once, before the new card exists, in whatever order news arrives', async () => {
  const id = randomUUID();
  const [one, two] = [newCardToken(), newCardToken()];
  await seat(id, 2);
  await card(id, 1, 1, one);
  await seat(id, 1);
  expect((await check(one)).status).toBe('withdrawn');
  expect((await h.request('GET', `/cards/${id}/download`, { as: me(id) })).status).toBe(409);
  await card(id, 2, 2, two);
  expect((await check(two)).status).toBe('valid');
});

test('a made-up code is not genuine, and a check reveals nothing about the person', async () => {
  expect((await check('made-up-code')).status).toBe('not_genuine');
  const id = randomUUID();
  const token = newCardToken();
  await seat(id, 1);
  await card(id, 1, 1, token);
  expect(Object.keys(await check(token)).sort()).toEqual(['message', 'status']);
});

test('a candidate sees where their card is and downloads only their own', async () => {
  const id = randomUUID();
  const status = async () => (await h.request('GET', `/cards/${id}`, { as: me(id) })).body.status;
  expect(await status()).toBe('no_seat_yet');
  await seat(id, 1);
  expect(await status()).toBe('waiting');
  await h.deliver('CardsQueued', { examId: 'e', cards: [{ applicationId: id, cardVersion: 1, seatVersion: 1 }] });
  expect(await status()).toBe('being_made');
  await card(id, 1, 1, newCardToken());
  expect(await status()).toBe('ready');
  expect((await h.request('GET', `/cards/${id}/download`, { as: me(id) })).body.url).toBe('link:k1');
  expect((await h.request('GET', `/cards/${id}/download`, { as: me(randomUUID()) })).status).toBe(404);
});
