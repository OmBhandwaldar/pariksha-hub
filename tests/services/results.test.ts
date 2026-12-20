import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { routes } from '../../src/services/results/api.ts';
import { handlers } from '../../src/services/results/consumers.ts';
import { Results } from '../../src/services/results/domain.ts';
import { startHarness } from './harness.ts';

let h: Awaited<ReturnType<typeof startHarness>>;
let results!: Results;
const controller = { subject: 'controller', role: 'controller' as const };
const approver = { subject: 'approver', role: 'approver' as const };
let no = 300000;

beforeAll(async () => {
  h = await startHarness('results', (db, now) => {
    results = new Results(db, now);
    return { routes: (app) => routes(app, results), handlers: handlers(results) };
  });
});
afterAll(() => h.close());

type Row = { id: string; shift: number; quarters: number; wrong: number };
const checksum = (rows: Row[]) => createHash('sha256').update(rows.toSorted((a, b) => (a.id < b.id ? -1 : 1)).map((r) => `${r.id}:${r.shift}:${r.quarters}:${r.wrong}`).join(',')).digest('hex');

async function exam(marks: [shift: number, marks: number][]) {
  const examId = randomUUID();
  await h.request('POST', `/exams/${examId}/posts`, { as: controller, body: { posts: [{ code: 'P1', title: 'Clerk', department: 'REV', vacancies: 1 }, { code: 'P2', title: 'Officer', department: 'EDU', vacancies: 1 }] } });
  const rows: Row[] = [];
  for (const [shift, m] of marks) {
    const id = randomUUID();
    rows.push({ id, shift, quarters: m * 4, wrong: 0 });
    await h.deliver('ApplicationConfirmed', { examId, applicationId: id, applicationNo: `SRB${++no}`, dob: '1998-01-01', posts: ['P1', 'P2'] });
  }
  return { examId, releaseId: randomUUID(), rows };
}
type Exam = Awaited<ReturnType<typeof exam>>;
const scores = (e: Exam, rows = e.rows, releaseId = e.releaseId) => h.deliver('ScoresRecorded', {
  examId: e.examId, releaseId, releaseNumber: 2, kind: 'final',
  scores: rows.map((r) => ({ applicationId: r.id, sheetId: randomUUID(), sheetKey: 'k', shift: r.shift, quarters: r.quarters, wrong: r.wrong, correct: 0, blank: 0, dropped: 0, previousQuarters: null, changes: [] })),
});
const complete = (e: Exam, completion = 1, rows = e.rows) => h.deliver('ScoringCompleted', { examId: e.examId, releaseId: e.releaseId, releaseNumber: 2, kind: 'final', completion, count: rows.length, checksum: checksum(rows), keyReason: 'Final key' });
async function build(e: Exam) {
  for (const job of (await h.published('results.build')).filter((j) => j.data.examId === e.examId)) for (let i = 0; i < 2; i++) await results.build(job.data as never);
}
const revisions = async (e: Exam) => (await h.request('GET', `/exams/${e.examId}/revisions`, { as: controller })).body;
const inAnHour = () => new Date(h.now().getTime() + 3_600_000).toISOString();
const propose = (id: string, publishAt = inAnHour(), as = controller) => h.request('POST', `/revisions/${id}/propose`, { as, body: { publishAt } });
const approve = (id: string, checksum: string, as: typeof controller | typeof approver = approver) => h.request('POST', `/revisions/${id}/approve`, { as, body: { checksum } });
const four: [number, number][] = [[1, 10], [1, 20], [2, 30], [2, 50]];

async function ready() {
  const e = await exam(four);
  await scores(e);
  await complete(e);
  await build(e);
  return { e, draft: (await revisions(e))[0] };
}
async function approved() {
  const { e, draft } = await ready();
  await propose(draft.id);
  expect((await approve(draft.id, draft.checksum)).status).toBe(200);
  return { e, draft };
}
const loaded = (draft: any) => h.deliver('RevisionLoaded', { revisionId: draft.id, count: draft.candidates, checksum: draft.checksum });

test('a result is built only once every score has arrived', async () => {
  const e = await exam(four);
  await scores(e, e.rows.slice(0, 2));
  await complete(e);
  await expect(build(e)).rejects.toThrow(/not all scores/);
  await scores(e, e.rows.slice(2));
  await build(e);
  const [draft, ...others] = await revisions(e);
  expect(others).toEqual([]);
  expect(draft).toMatchObject({ status: 'draft', candidates: 4, keyRelease: 2, normalisationVersion: 1 });
  const top = await results.rows(draft.id);
  expect(top.map((r) => [r.marks, r.rank, r.post])).toEqual([['42.29', 1, 'P1'], ['42.29', 2, 'P2'], ['12.71', 3, null], ['12.71', 4, null]]);
});

test('a score taken back is not counted, whichever order the news arrives in', async () => {
  const e = await exam([...four, [1, 99]]);
  const gone = e.rows[4]!;
  h.advance(1000);
  await h.deliver('ScoreVoided', { examId: e.examId, applicationId: gone.id, releaseId: e.releaseId });
  h.advance(-1000);
  await scores(e);
  await complete(e, 1, e.rows.slice(0, 4));
  await build(e);
  expect((await revisions(e))[0].candidates).toBe(4);
});

test('publishing needs a second person, who approves exactly what was prepared', async () => {
  const { draft } = await ready();
  expect((await approve(draft.id, draft.checksum)).status).toBe(409);
  await propose(draft.id);
  expect((await approve(draft.id, 'something else')).status).toBe(409);
  expect((await approve(draft.id, draft.checksum, controller)).status).toBe(403);
  expect((await approve(draft.id, draft.checksum)).body).toMatchObject({ status: 'approved', number: 1 });
});

test('it is announced at the minute, not before, and only if Lookup has loaded all of it', async () => {
  const { e, draft } = await approved();
  const announced = async () => (await h.published('ResultPublished')).filter((x) => x.data.examId === e.examId).length;
  await results.tick();
  expect(await announced()).toBe(0);
  h.advance(3_600_000);
  await results.tick();
  expect(await announced()).toBe(0);
  await loaded(draft);
  await Promise.all([results.tick(), results.tick()]);
  expect(await announced()).toBe(1);
});

test('if scoring reopens before the minute, the result is held back', async () => {
  const { e, draft } = await approved();
  await loaded(draft);
  await h.deliver('ScoringReopened', { examId: e.examId, releaseId: e.releaseId, releaseNumber: 2, completion: 1 });
  h.advance(3_600_000);
  await results.tick();
  expect((await h.published('ResultPublished')).filter((x) => x.data.examId === e.examId)).toHaveLength(0);
  expect((await h.published('RevisionHeld')).filter((x) => x.data.revisionId === draft.id)).toHaveLength(1);
  expect((await revisions(e))[0].status).toBe('held');
});

test('a correction is a new numbered revision with a reason; the first one never changes', async () => {
  const { e, draft } = await approved();
  await loaded(draft);
  h.advance(3_600_000);
  await results.tick();
  const before = await results.rows(draft.id);
  const wrong = await h.request('POST', `/exams/${e.examId}/corrections`, { as: controller, body: { reason: 'x' } });
  expect(wrong.status).toBe(400);
  await h.request('POST', `/exams/${e.examId}/corrections`, { as: controller, body: { reason: 'Shift 2 average was wrong', shifts: { 2: { mean: '45', sd: '10' } } } });
  await build(e);
  const next = (await revisions(e)).find((r: any) => r.status === 'draft');
  expect(next).toMatchObject({ reason: 'Shift 2 average was wrong', normalisationVersion: 2 });
  await propose(next.id);
  expect((await approve(next.id, next.checksum)).body.number).toBe(2);
  expect(await results.rows(draft.id)).toEqual(before);
});

test('the merit list is rebuilt from history and matches exactly', async () => {
  const { draft } = await approved();
  const before = await results.rows(draft.id);
  const rebuilt = await h.request('POST', `/revisions/${draft.id}/rebuild`, { as: controller, body: { deleteFirst: true } });
  expect(rebuilt.body).toMatchObject({ matches: true, rows: 4 });
  expect(await results.rows(draft.id)).toEqual(before);
});
