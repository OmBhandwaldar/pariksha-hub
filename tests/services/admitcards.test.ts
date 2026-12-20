import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { AdmitCards } from '../../src/services/admitcards/domain.ts';
import { handlers } from '../../src/services/admitcards/consumers.ts';
import { startHarness } from './harness.ts';

let h: Awaited<ReturnType<typeof startHarness>>;
let cards!: AdmitCards;
/** Pauses rendering, to change data while a card is being made. */
let whileRendering: (() => Promise<void>) | null = null;
const rendered: { name: string; centreName: string; photoKey: string | null }[] = [];

beforeAll(async () => {
  h = await startHarness('admitcards', (db, now) => {
    cards = new AdmitCards(db, {
      render: async (card) => { const hook = whileRendering; whileRendering = null; await hook?.(); rendered.push(card); return new Uint8Array([1]); },
      store: async () => {},
    }, now);
    return { routes: () => {}, handlers: handlers(cards) };
  });
});
afterAll(() => h.close());

const confirmed = (examId: string, applicationId: string) => h.deliver('ApplicationConfirmed', {
  examId, applicationId, applicationNo: 'SRB1', name: 'Asha Demo', photoKey: 'p0', photoVersion: 1 });
const seated = (examId: string, applicationId: string, seatVersion = 1, centre = 'C1') => h.deliver('SeatAssigned', {
  examId, applicationId, centre, centreName: `Centre ${centre}`, district: 'D01', shift: 1, seatVersion, why: seatVersion > 1 ? 'moved' : 'allocated', reason: null });
const photo = (examId: string, applicationId: string, photoVersion: number) => h.deliver('PhotoUpdated', { examId, applicationId, photoKey: `p${photoVersion}`, photoVersion });
async function exam(n: number) {
  const examId = randomUUID();
  const people = Array.from({ length: n }, () => randomUUID());
  for (const p of people) { await confirmed(examId, p); await seated(examId, p); }
  return { examId, people };
}
async function work(queue: 'cards.bulk' | 'cards.urgent', examId: string) {
  for (const job of (await h.published(queue)).filter((j) => j.data.examId === examId)) await cards.make(job.data.cards as never);
}
const issued = async (id: string) => (await h.published('CardIssued')).filter((e) => e.aggregateId === id);

test('one card each, although jobs are delivered twice and the run is started twice', async () => {
  const { examId, people } = await exam(5);
  await Promise.all([cards.startExam(examId, 'controller'), cards.startExam(examId, 'controller')]);
  await Promise.all([work('cards.bulk', examId), work('cards.bulk', examId)]);
  await work('cards.bulk', examId);
  for (const p of people) expect(await issued(p)).toHaveLength(1);
  expect(await cards.progress(examId)).toMatchObject({ seated: 5, ready: 5, queued: 0 });
});

test('a seat known before the application details still gives a complete card', async () => {
  const examId = randomUUID();
  const id = randomUUID();
  await cards.startExam(examId, 'controller');
  await seated(examId, id);
  expect((await h.published('cards.urgent')).filter((j) => j.data.examId === examId)).toHaveLength(0);
  await confirmed(examId, id);
  await work('cards.urgent', examId);
  expect(await issued(id)).toHaveLength(1);
  expect(rendered.at(-1)).toMatchObject({ name: 'Asha Demo', centreName: 'Centre C1' });
});

test('a new photo makes one urgent card for that person only', async () => {
  const { examId, people } = await exam(3);
  await cards.startExam(examId, 'controller');
  await work('cards.bulk', examId);
  await photo(examId, people[0]!, 2);
  await work('cards.urgent', examId);
  expect((await issued(people[0]!)).map((e) => e.data.cardVersion)).toEqual([1, 2]);
  expect(await issued(people[1]!)).toHaveLength(1);
  expect(rendered.at(-1)!.photoKey).toBe('p2');
});

test('a photo changed while the card is being made never ends up on the issued card as the old one', async () => {
  const { examId, people } = await exam(1);
  const id = people[0]!;
  await cards.startExam(examId, 'controller');
  whileRendering = async () => { await photo(examId, id, 2); };
  await work('cards.bulk', examId);
  expect(await issued(id)).toHaveLength(0);
  await work('cards.urgent', examId);
  expect((await issued(id)).map((e) => e.data.photoVersion)).toEqual([2]);
});

test('late news about an old seat or photo changes nothing', async () => {
  const { examId, people } = await exam(1);
  const id = people[0]!;
  await cards.startExam(examId, 'controller');
  await seated(examId, id, 3, 'C9');
  await seated(examId, id, 2, 'C5');
  await photo(examId, id, 5);
  await photo(examId, id, 4);
  await work('cards.bulk', examId);
  await work('cards.urgent', examId);
  const all = await issued(id);
  expect(all).toHaveLength(1);
  expect(all[0]!.data).toMatchObject({ seatVersion: 3, photoVersion: 5 });
});
