import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { routes } from '../../src/services/scoring/api.ts';
import { handlers } from '../../src/services/scoring/consumers.ts';
import { Scoring } from '../../src/services/scoring/domain.ts';
import { Objections } from '../../src/services/scoring/objections.ts';
import { drawSheet } from '../../src/shared/sheet-image.ts';
import { startHarness } from './harness.ts';

const files = new Map<string, Uint8Array>();
let h: Awaited<ReturnType<typeof startHarness>>;
let scoring!: Scoring;
const scanner = { subject: 'hub-1', role: 'scanner' as const };
const reviewer = { subject: 'reviewer', role: 'reviewer' as const };
const expert = { subject: 'expert', role: 'expert' as const };
let nextNo = 200000;

beforeAll(async () => {
  h = await startHarness('scoring', (db, now) => {
    scoring = new Scoring(db, { put: async (k, b) => { files.set(k, b); }, get: async (k) => files.get(k)!, link: async (k) => `link:${k}` }, now);
    const objections = new Objections(db, now);
    return { routes: (app) => routes(app, scoring, objections), handlers: handlers(scoring, objections) };
  });
});
afterAll(() => h.close());

type Person = { id: string; no: number; shift: number };
const all = (option: string) => option.repeat(150);
const image = (p: Person, answers = all('A'), o = {}) => drawSheet({ roll: p.no, shift: p.shift, answers }, o);
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

async function exam(n: number, { present = true } = {}) {
  const examId = randomUUID();
  const people: Person[] = [];
  for (let i = 0; i < n; i++) {
    const p = { id: randomUUID(), no: ++nextNo, shift: (i % 3) + 1 };
    people.push(p);
    await h.deliver('SeatAssigned', { examId, applicationId: p.id, shift: p.shift, seatVersion: 1 });
    await h.deliver('ApplicationConfirmed', { examId, applicationId: p.id, applicationNo: `SRB${p.no}` });
  }
  if (present) await attendance(examId, people, true);
  return { examId, people };
}
const attendance = (examId: string, people: Person[], present: boolean, minute = 0) => h.request('POST', `/exams/${examId}/attendance`, {
  as: scanner, body: { records: people.map((p) => ({ applicationNo: `SRB${p.no}`, shift: p.shift, present, recordedAt: new Date(Date.UTC(2027, 0, 10, 9, minute)).toISOString() })) } });

type Sheet = { serial: string; image: Uint8Array };
const startBatch = (examId: string, name: string, sheets: Sheet[], hub = 'H1') =>
  h.request('POST', `/exams/${examId}/batches`, { as: scanner, body: { hub, name, sheets: sheets.map((s) => ({ serial: s.serial, sha256: sha(s.image) })) } });
const put = (batchId: string, serial: string, image: Uint8Array) =>
  h.request('PUT', `/batches/${batchId}/sheets/${serial}`, { as: scanner, body: { imageBase64: Buffer.from(image).toString('base64') } });
async function upload(examId: string, sheets: Sheet[], name: string = randomUUID(), hub = 'H1') {
  const { body } = await startBatch(examId, name, sheets, hub);
  for (const serial of body.missing) await put(body.batchId, serial, sheets.find((s) => s.serial === serial)!.image);
  return body;
}
/** Runs each new job twice, as redelivery would. */
const finished = new Set<string>();
async function work() {
  for (const queue of ['scan.read', 'scoring.score', 'scoring.check']) {
    for (const job of (await h.published(queue)).filter((j) => !finished.has(j.id) && finished.add(j.id))) for (let i = 0; i < 2; i++) await scoring.runJob(queue, job.data);
  }
}
const release = (examId: string, kind: string, accept: string, over: Record<number, { accept: string; dropped: boolean }> = {}, shifts = [1, 2, 3]) =>
  h.request('POST', `/exams/${examId}/keys`, { as: expert, body: { kind, reason: 'Test key release',
    shifts: Object.fromEntries(shifts.map((s) => [s, Array.from({ length: 150 }, (_, i) => over[i + 1] ?? { accept, dropped: false })])) } });
const readiness = async (examId: string) => (await h.request('GET', `/exams/${examId}/readiness`, { as: reviewer })).body;
const reviews = async (examId: string) => (await h.request('GET', `/exams/${examId}/reviews`, { as: reviewer })).body;
const scoresOf = async (examId: string) => (await h.published('ScoresRecorded')).filter((e) => e.data.examId === examId).flatMap((e) => (e.data.scores as any[]).map((s) => ({ ...s, release: e.data.releaseNumber })));

test('an upload that breaks halfway resumes with only the missing sheets', async () => {
  const { examId, people } = await exam(3);
  const sheets = people.map((p, i) => ({ serial: `S${i}`, image: image(p) }));
  const first = await startBatch(examId, 'night-1', sheets);
  expect(first.body.missing).toEqual(['S0', 'S1', 'S2']);
  await put(first.body.batchId, 'S0', sheets[0]!.image);
  const cut = await put(first.body.batchId, 'S1', sheets[1]!.image.slice(0, 200));
  expect(cut.status).toBe(422);
  const resumed = await startBatch(examId, 'night-1', sheets);
  expect(resumed.body).toMatchObject({ batchId: first.body.batchId, missing: ['S1', 'S2'] });
});

test('the same batch uploaded again, or by another hub, adds nothing and scores nothing twice', async () => {
  const { examId, people } = await exam(3);
  const sheets = people.map((p, i) => ({ serial: `S${i}`, image: image(p) }));
  await release(examId, 'final', 'A');
  await upload(examId, sheets, 'b1', 'H1');
  expect((await upload(examId, sheets, 'b1', 'H1')).missing).toEqual([]);
  expect((await upload(examId, sheets, 'other-name', 'H2')).missing).toEqual([]);
  await work(); await work();
  expect(await scoresOf(examId)).toHaveLength(3);
  expect(await readiness(examId)).toMatchObject({ ready: true, accepted: 3, scored: 3 });
});

test('the same sheet number with a different image goes to a person', async () => {
  const { examId, people } = await exam(1);
  await upload(examId, [{ serial: 'S0', image: image(people[0]!) }]);
  await upload(examId, [{ serial: 'S0', image: image(people[0]!, all('B')) }]);
  await work();
  expect((await reviews(examId)).map((r: any) => r.reason)).toEqual(['different_image']);
  expect((await readiness(examId)).ready).toBe(false);
});

test('unreadable, corrupt, unknown and wrong-shift sheets go to review while the rest are scored', async () => {
  const { examId, people } = await exam(5);
  await release(examId, 'final', 'A');
  const [a, b, , d, e] = people as [Person, Person, Person, Person, Person];
  await upload(examId, [
    { serial: 'good', image: image(a) }, { serial: 'faint', image: image(b, all('A'), { faint: true }) },
    { serial: 'corrupt', image: new Uint8Array([9, 9, 9]) }, { serial: 'unknown', image: image({ ...d, no: 999 }) },
    { serial: 'shift', image: image({ ...e, shift: (e.shift % 3) + 1 }) },
  ]);
  await work(); await work();
  expect((await reviews(examId)).map((r: any) => r.reason).sort()).toEqual(['corrupt', 'unknown_roll', 'unreadable', 'wrong_shift']);
  expect(await scoresOf(examId)).toHaveLength(1);
  expect((await h.published('ScoringCompleted')).filter((x) => x.data.examId === examId)).toHaveLength(0);
});

test('a person resolves an unreadable sheet once, and then scoring completes', async () => {
  const { examId, people } = await exam(1);
  await release(examId, 'final', 'A');
  await upload(examId, [{ serial: 'faint', image: image(people[0]!, all('A'), { faint: true }) }]);
  await work();
  const [review] = await reviews(examId);
  const body = { action: 'read', applicationNo: `SRB${people[0]!.no}`, shift: people[0]!.shift, answers: 'B' + 'A'.repeat(149) };
  const answers = await Promise.all([1, 2].map(() => h.request('POST', `/reviews/${review.id}/resolve`, { as: reviewer, body })));
  expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
  await work(); await work();
  expect((await scoresOf(examId))[0].quarters).toBe(149 * 4 - 1);
  expect((await readiness(examId)).ready).toBe(true);
});

test('a sheet waits for attendance; absent means flagged and not scored; the newest record wins in any order', async () => {
  const { examId, people } = await exam(2, { present: false });
  await release(examId, 'final', 'A');
  await upload(examId, people.map((p, i) => ({ serial: `S${i}`, image: image(p) })));
  await work();
  expect(await scoresOf(examId)).toHaveLength(0);
  await attendance(examId, [people[0]!], true, 30);
  await attendance(examId, [people[0]!], false, 10);
  await attendance(examId, [people[1]!], false, 10);
  await work(); await work();
  expect((await scoresOf(examId)).map((s) => s.applicationId)).toEqual([people[0]!.id]);
  expect((await reviews(examId)).map((r: any) => r.reason)).toEqual(['marked_absent']);
});

test('attendance corrected to absent after scoring withdraws the score', async () => {
  const { examId, people } = await exam(2);
  await release(examId, 'final', 'A');
  await upload(examId, people.map((p, i) => ({ serial: `S${i}`, image: image(p) })));
  await work(); await work();
  await attendance(examId, [people[0]!], false, 50);
  await work();
  expect((await h.published('ScoreVoided')).filter((e) => e.aggregateId === people[0]!.id)).toHaveLength(1);
  expect((await readiness(examId)).ready).toBe(false);
  expect((await h.published('ScoringReopened')).filter((e) => e.data.examId === examId)).toHaveLength(1);
});

test('a key must cover every shift', async () => {
  const { examId } = await exam(3);
  expect((await release(examId, 'final', 'A', {}, [1, 2])).status).toBe(422);
});

test('a revised key re-scores every sheet in all three shifts and explains each change', async () => {
  const { examId, people } = await exam(3);
  await upload(examId, people.map((p, i) => ({ serial: `S${i}`, image: image(p) })));
  await release(examId, 'provisional', 'A');
  await work(); await work();
  await release(examId, 'final', 'A', { 1: { accept: 'B', dropped: false }, 2: { accept: 'A', dropped: true }, 3: { accept: 'AC', dropped: false } });
  await work(); await work();
  const final = (await scoresOf(examId)).filter((s) => s.release === 2);
  expect(final.map((s) => s.applicationId).sort()).toEqual(people.map((p) => p.id).sort());
  for (const s of final) {
    expect(s).toMatchObject({ quarters: 148 * 4 + 4 - 1, previousQuarters: 600, wrong: 1 });
    expect(s.changes).toEqual([{ question: 1, answer: 'A', before: 4, after: -1, reason: 'The correct answer changed from A to B' }]);
  }
  expect((await h.published('ScoringCompleted')).filter((e) => e.data.examId === examId).map((e) => [e.data.releaseNumber, e.data.count])).toEqual([[1, 3], [2, 3]]);
});

test('a newer key stops the older re-scoring, which never completes', async () => {
  const { examId, people } = await exam(3);
  await upload(examId, people.map((p, i) => ({ serial: `S${i}`, image: image(p) })));
  await work();
  await release(examId, 'final', 'B');
  await release(examId, 'final', 'A');
  await work(); await work();
  const completed = (await h.published('ScoringCompleted')).filter((e) => e.data.examId === examId);
  expect(completed.map((e) => e.data.releaseNumber)).toEqual([2]);
  expect((await scoresOf(examId)).every((s) => s.release === 2 && s.quarters === 600)).toBe(true);
});

test('a present candidate with no sheet blocks completion until a person decides', async () => {
  const { examId, people } = await exam(2);
  await release(examId, 'final', 'A');
  await upload(examId, [{ serial: 'S0', image: image(people[0]!) }]);
  await work(); await work();
  expect(await readiness(examId)).toMatchObject({ ready: false, missingSheets: 1 });
});

test('candidates cannot reach sheets or the review queue here', async () => {
  const { examId, people } = await exam(1);
  expect((await h.request('GET', `/exams/${examId}/reviews`, { as: { subject: people[0]!.id, role: 'candidate' } })).status).toBe(403);
  expect((await h.request('GET', `/exams/${examId}/sheets/${people[0]!.id}`, { as: { subject: people[0]!.id, role: 'candidate' } })).status).toBe(403);
});

test('a key released while sheets are still being read misses none of them', async () => {
  for (let round = 0; round < 6; round++) {
    const { examId, people } = await exam(24);
    await upload(examId, people.map((p) => ({ serial: `S${p.no}`, image: image(p) })));
    const jobs = (await h.published('scan.read')).filter((j) => !finished.has(j.id) && finished.add(j.id));
    const reading = Promise.all(jobs.map((j) => scoring.runJob('scan.read', j.data)));
    await new Promise((r) => setTimeout(r, round * 4));
    await Promise.all([reading, release(examId, 'final', 'A')]);
    await work();
    expect(await readiness(examId)).toMatchObject({ accepted: 24, scored: 24, release: { status: 'complete' } });
  }
});

const controller = { subject: 'controller', role: 'controller' as const };
const object = (examId: string, p: Person, question: number) => h.request('POST', `/exams/${examId}/objections`, { as: { subject: p.id, role: 'candidate' }, body: { question, claim: 'B is also correct' } });
const decide = (examId: string, shift: number, question: number, outcome: string) => h.request('POST', `/exams/${examId}/objections/decide`, { as: expert, body: { shift, question, outcome, reason: 'Decided by the panel' } });
async function openObjections(n: number) {
  const e = await exam(n);
  await release(e.examId, 'provisional', 'A');
  await h.request('PUT', `/exams/${e.examId}/objection-window`, { as: controller, body: { closesAt: new Date(h.now().getTime() + 3_600_000).toISOString() } });
  return e;
}

test('ten clicks file one objection, and one decision covers everyone who objected to that question', async () => {
  const { examId, people } = await openObjections(6);
  const [a, , , b] = people as [Person, Person, Person, Person];
  const clicks = await Promise.all(Array.from({ length: 10 }, () => object(examId, a, 7)));
  expect(new Set(clicks.map((c) => c.body.id)).size).toBe(1);
  await object(examId, b, 7);
  await object(examId, b, 9);
  expect((await h.published('ObjectionFiled')).filter((e) => e.data.examId === examId)).toHaveLength(3);

  expect((await decide(examId, 1, 7, 'upheld')).status).toBe(409);
  h.advance(3_600_001);
  expect((await object(examId, a, 8)).status).toBe(409);
  expect((await decide(examId, 1, 7, 'upheld')).body).toEqual({ decided: 2 });
  await decide(examId, 1, 7, 'upheld');
  expect((await decide(examId, 1, 7, 'rejected')).status).toBe(409);
  await decide(examId, 1, 9, 'rejected');
  expect((await h.published('ObjectionUpheld')).filter((e) => e.data.examId === examId).map((e) => e.data.question)).toEqual([7, 7]);
});

test('payment news reaches the right objection, in any order', async () => {
  const { examId, people: [p] } = await openObjections(3);
  const { body } = await object(examId, p!, 3);
  await h.deliver('RefundCompleted', { purpose: 'objection', referenceId: body.id, reason: 'objection_upheld' });
  await h.deliver('PaymentConfirmed', { purpose: 'objection', referenceId: body.id });
  await h.deliver('FeeExpired', { purpose: 'objection', referenceId: body.id });
  const mine = (await h.request('GET', `/exams/${examId}/my-objections`, { as: { subject: p!.id, role: 'candidate' } })).body;
  expect(mine).toMatchObject([{ payment: 'paid', refunded: true }]);
});

test('results can go ahead without a lost sheet only when two people agree; if it turns up, it counts', async () => {
  const { examId, people } = await exam(4);
  const [lost, ...rest] = people as [Person, ...Person[]];
  await upload(examId, rest.map((p) => ({ serial: `S${p.no}`, image: image(p) })));
  await release(examId, 'final', 'A');
  await work();
  expect(await readiness(examId)).toMatchObject({ ready: false, missingSheets: 1 });
  const path = `/exams/${examId}/exclusions/${lost.id}`;
  expect((await h.request('POST', `/exams/${examId}/exclusions/${rest[0]!.id}`, { as: controller, body: { reason: 'Has a sheet' } })).status).toBe(409);
  await h.request('POST', path, { as: controller, body: { reason: 'Bundle lost in a fire' } });
  await work();
  expect((await readiness(examId)).ready).toBe(false);
  expect((await h.request('POST', `${path}/approve`, { as: controller })).status).toBe(403);
  await h.request('POST', `${path}/approve`, { as: { subject: 'approver', role: 'approver' } });
  await work();
  expect(await readiness(examId)).toMatchObject({ ready: true, release: { status: 'complete' }, scored: 3 });
  await upload(examId, [{ serial: `S${lost.no}`, image: image(lost) }]);
  await work();
  expect(await readiness(examId)).toMatchObject({ ready: true, scored: 4, release: { status: 'complete' } });
});
