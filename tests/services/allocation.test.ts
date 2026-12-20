import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { routes } from '../../src/services/allocation/api.ts';
import { handlers } from '../../src/services/allocation/consumers.ts';
import { Allocation } from '../../src/services/allocation/domain.ts';
import { startHarness } from './harness.ts';

const files = new Map<string, Uint8Array>();
const store = { put: async (k: string, b: Uint8Array) => { files.set(k, b); }, get: async (k: string) => files.get(k)! };
let h: Awaited<ReturnType<typeof startHarness>>;
let allocation!: Allocation;
const as = { subject: 'controller', role: 'controller' as const };
let no = 100000;

beforeAll(async () => {
  h = await startHarness('allocation', (db, now) => {
    allocation = new Allocation(db, store, now);
    return { routes: (app) => routes(app, allocation), handlers: handlers(allocation) };
  });
});
afterAll(() => h.close());

const centre = (code: string, district: string, upper: number, ground = 0, scribe = 0, shifts = [1]) => ({ code, name: `Centre ${code}`, district, shifts, seats: { upper, ground, scribe } });
async function exam(centres: ReturnType<typeof centre>[], needs: ('none' | 'ground_floor' | 'scribe')[]) {
  const examId = randomUUID();
  await h.request('POST', `/exams/${examId}/centres`, { as, body: centres });
  const people: string[] = [];
  for (const [i, need] of needs.entries()) {
    const applicationId = randomUUID();
    people.push(applicationId);
    await h.deliver('ApplicationConfirmed', { examId, applicationId, applicationNo: `SRB${++no}`, need, districts: ['D01', 'D02', 'D03'], submittedAt: new Date(1.8e12 + i * 1000).toISOString() }, { times: 2 });
  }
  return { examId, people };
}
async function run(examId: string) {
  const { body } = await h.request('POST', `/exams/${examId}/runs`, { as, body: { seed: 7 } });
  await allocation.run(body.id);
  return body.id as string;
}
const seat = async (id: string) => (await h.request('GET', `/applications/${id}/seat`, { as })).body;
const summary = async (examId: string) => (await h.request('GET', `/exams/${examId}/summary`, { as })).body;
const none = (n: number) => Array.from({ length: n }, () => 'none' as const);

test('everyone gets one seat, the job can repeat, and a rerun on the same data is identical', async () => {
  const { examId, people } = await exam([centre('C1', 'D01', 3, 1, 1), centre('C2', 'D02', 5)], [...none(6), 'ground_floor', 'scribe']);
  const runId = await run(examId);
  await Promise.all([allocation.run(runId), allocation.run(runId)]);
  const s = await summary(examId);
  expect(s.candidates).toEqual({ seated: 8 });
  expect(s.needsNotMet).toBe(0);
  expect((await h.request('POST', `/runs/${runId}/verify`, { as })).body.identical).toBe(true);
  expect((await h.published('SeatAssigned')).filter((e) => people.includes(e.aggregateId))).toHaveLength(8);
});

test('two runs at the same moment never double-book a seat', async () => {
  const { examId } = await exam([centre('C1', 'D01', 10)], none(10));
  const ids = await Promise.all([1, 2, 3].map(async () => (await h.request('POST', `/exams/${examId}/runs`, { as, body: {} })).body.id));
  await Promise.all(ids.map((id) => allocation.run(id)));
  const s = await summary(examId);
  expect(s.candidates).toEqual({ seated: 10 });
  expect(s.rooms[0].candidates).toBe(10);
});

test('a later run seats newcomers without moving anyone', async () => {
  const { examId, people } = await exam([centre('C1', 'D01', 5)], none(3));
  await run(examId);
  const before = await Promise.all(people.map(seat));
  await h.deliver('ApplicationConfirmed', { examId, applicationId: randomUUID(), applicationNo: `SRB${++no}`, need: 'none', districts: ['D01', 'D02', 'D03'], submittedAt: new Date(0).toISOString() });
  await run(examId);
  expect(await Promise.all(people.map(seat))).toEqual(before);
  expect((await summary(examId)).candidates).toEqual({ seated: 4 });
});

test('a cancelled centre is emptied and nobody elsewhere is disturbed', async () => {
  const { examId, people } = await exam([centre('C1', 'D01', 4), centre('C2', 'D02', 10)], none(8));
  await run(examId);
  const before = await Promise.all(people.map(seat));
  const answer = await h.request('POST', `/exams/${examId}/centres/C1/cancel`, { as, body: { reason: 'Building is flooded' } });
  expect(answer.body).toEqual({ moved: 4, needPlacement: 0 });
  const after = await Promise.all(people.map(seat));
  before.forEach((b, i) => {
    if (b.centre === 'C1') expect(after[i]).toMatchObject({ centre: 'C2', seatVersion: 2 });
    else expect(after[i]).toEqual(b);
  });
  expect((await h.request('POST', `/exams/${examId}/centres/C1/cancel`, { as, body: { reason: 'Asked again' } })).body.moved).toBe(0);
});

test('losing some seats moves only the latest applicants who no longer fit', async () => {
  const { examId, people } = await exam([centre('C1', 'D01', 10), centre('C2', 'D02', 10)], none(9));
  await run(examId);
  const answer = await h.request('POST', `/exams/${examId}/centres/C1/lose-seats`, { as, body: { shift: 1, lost: { upper: 3, ground: 0, scribe: 0 }, reason: 'Two rooms are unusable' } });
  expect(answer.body.moved).toBe(2);
  const after = await Promise.all(people.map(seat));
  expect(after.map((s) => s.centre)).toEqual([...Array(7).fill('C1'), 'C2', 'C2']);
  expect(after.slice(0, 7).every((s) => s.seatVersion === 1)).toBe(true);
});

test('when no suitable seat exists the person is flagged, never squeezed in', async () => {
  const { examId, people } = await exam([centre('C1', 'D01', 2), centre('C2', 'D02', 1)], none(3));
  await run(examId);
  expect((await h.request('POST', `/exams/${examId}/centres/C1/cancel`, { as, body: { reason: 'Building is flooded' } })).body).toEqual({ moved: 0, needPlacement: 2 });
  expect((await seat(people[0]!)).status).toBe('needs_placement');
  expect((await summary(examId)).rooms.find((r: any) => r.centre === 'C2').candidates).toBe(1);
});
