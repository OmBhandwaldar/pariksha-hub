import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { resultRoutes, ResultReader } from '../../src/services/lookup/results-api.ts';
import { rebuildLookup } from '../../src/services/lookup/rebuild.ts';
import { resultHandlers } from '../../src/services/lookup/results.ts';
import { rowsChecksum } from '../../src/services/results/domain.ts';
import { startHarness } from './harness.ts';

let h: Awaited<ReturnType<typeof startHarness>>;
let reader!: ResultReader;
const failures = new Map<string, number>();
const limiter = { blocked: async (k: string) => (failures.get(k) ?? 0) >= 5, failed: async (k: string) => { failures.set(k, (failures.get(k) ?? 0) + 1); } };
let no = 500000;

beforeAll(async () => {
  h = await startHarness('lookup', (db, now) => {
    reader = new ResultReader(db, null, now, 0);
    return { routes: (app) => resultRoutes(app, reader, limiter, async (key) => `link:${key}`), handlers: resultHandlers(now) };
  });
});
afterAll(() => h.close());

type Person = { id: string; number: number };
const row = (p: Person, rank: number, marks: string, post: string | null = null) => ({
  applicationId: p.id, number: p.number, rank, marks, post, postTitle: post && 'Clerk', department: post && 'REV',
  score: { sheetId: randomUUID(), sheetKey: `sheet-${p.number}`, shift: 1, quarters: 7, wrong: 1, correct: 2, blank: 147, dropped: 0, previousQuarters: 3, changes: [{ question: 5, answer: 'A', before: -1, after: 4, reason: 'why' }] },
});
async function exam() {
  const examId = randomUUID();
  const people = Array.from({ length: 2 }, () => ({ id: randomUUID(), number: ++no }));
  for (const p of people) await h.deliver('ApplicationConfirmed', { examId, applicationId: p.id, applicationNo: `SRB${p.number}`, dob: '1998-01-01' });
  return { examId, people };
}
async function send(e: Awaited<ReturnType<typeof exam>>, number: number, rows: ReturnType<typeof row>[], { order = 'header-first', checksum = rowsChecksum(rows) } = {}) {
  const revisionId = randomUUID();
  const header = () => h.deliver('RevisionApproved', { examId: e.examId, revisionId, number, publishAt: new Date(h.now().getTime() + 60_000).toISOString(), reason: `Reason ${number}`, count: rows.length, checksum, keyRelease: 2, normalisationVersion: number, parameters: {} }, { times: 2 });
  const body = async () => { for (const r of rows) await h.deliver('RevisionRows', { examId: e.examId, revisionId, rows: [r] }, { times: 2 }); };
  if (order === 'header-first') { await header(); await body(); } else { await body(); await header(); }
  return revisionId;
}
const look = (e: { examId: string }, p: Person, dob = '1998-01-01') => h.request('POST', '/results/lookup', { body: { examId: e.examId, applicationNo: `SRB${p.number}`, dob } });

test('before the minute everyone gets the same answer; at the minute everyone gets their result', async () => {
  const e = await exam();
  await send(e, 1, [row(e.people[0]!, 1, '60.00', 'P1'), row(e.people[1]!, 2, '40.00')]);
  const early = [await look(e, e.people[0]!), await look(e, { id: '', number: 999999 }), await look(e, e.people[0]!, '2000-01-01')];
  for (const a of early) expect(a).toEqual({ status: 200, body: { status: 'not_published' } });
  h.advance(59_999);
  expect((await look(e, e.people[0]!)).body.status).toBe('not_published');
  h.advance(1);
  expect((await look(e, e.people[0]!)).body).toMatchObject({ status: 'published', marks: '60.00', rank: 1, rawMarks: '1.75', provisionalRawMarks: '0.75', post: 'P1', revision: 1 });
  expect((await look(e, e.people[1]!)).body).toMatchObject({ marks: '40.00', rank: 2, post: null });
});

test('parts may arrive in any order and twice; an incomplete or altered list never opens', async () => {
  const e = await exam();
  const rows = [row(e.people[0]!, 1, '60.00'), row(e.people[1]!, 2, '40.00')];
  const good = await send(e, 1, rows, { order: 'rows-first' });
  expect((await h.published('RevisionLoaded')).filter((x) => x.data.revisionId === good)).toHaveLength(1);
  const e2 = await exam();
  const bad = await send(e2, 1, [row(e2.people[0]!, 1, '60.00')], { checksum: 'does not match' });
  h.advance(60_000);
  expect((await look(e2, e2.people[0]!)).body.status).toBe('not_published');
  expect((await h.published('RevisionLoaded')).filter((x) => x.data.revisionId === bad)).toHaveLength(0);
});

test('a held revision stays closed, even if the hold arrives before the list', async () => {
  const e = await exam();
  const id = await send(e, 1, [row(e.people[0]!, 1, '60.00')]);
  await h.deliver('RevisionHeld', { examId: e.examId, revisionId: id, reason: 'x' });
  h.advance(60_000);
  expect((await look(e, e.people[0]!)).body.status).toBe('not_published');
});

test('a correction shows what changed, and the old selection code becomes invalid', async () => {
  const e = await exam();
  const [a, b] = e.people as [Person, Person];
  await send(e, 1, [row(a, 1, '60.00', 'P1'), row(b, 2, '40.00')]);
  h.advance(60_000);
  const first = (await look(e, a)).body;
  const check = async (token: string) => (await h.request('GET', `/verify-selection/${token}`)).body.status;
  expect(await check(first.selectionCode)).toBe('valid');
  await send(e, 2, [row(b, 1, '65.00', 'P1'), row(a, 2, '55.00')]);
  expect((await look(e, a)).body.revision).toBe(1);
  h.advance(60_000);
  const second = (await look(e, a)).body;
  expect(second).toMatchObject({ revision: 2, reason: 'Reason 2', marks: '55.00', post: null });
  expect(second.history).toEqual([expect.objectContaining({ revision: 1, marks: '60.00', rank: 1, post: 'P1', reason: 'Reason 1' }), expect.objectContaining({ revision: 2, marks: '55.00' })]);
  expect(await check(first.selectionCode)).toBe('withdrawn');
  expect(await check('invented')).toBe('not_genuine');
});

test('a wrong date of birth reveals nothing, and guessing is slowed down', async () => {
  const e = await exam();
  await send(e, 1, [row(e.people[0]!, 1, '60.00')]);
  h.advance(60_000);
  for (let i = 0; i < 5; i++) expect((await look(e, e.people[0]!, '2000-01-01')).status).toBe(404);
  expect((await look(e, e.people[0]!, '2000-01-01')).status).toBe(429);
});

test('a candidate with no sheet is told so; a sheet image is shown only to its owner after publication', async () => {
  const e = await exam();
  const [a, b] = e.people as [Person, Person];
  await send(e, 1, [row(a, 1, '60.00')]);
  const sheet = (id: string) => h.request('GET', `/results/${e.examId}/my-sheet`, { as: { subject: id, role: 'candidate' } });
  expect((await sheet(a.id)).status).toBe(404);
  h.advance(60_000);
  expect((await look(e, b)).body.status).toBe('no_result');
  expect((await sheet(a.id)).body.url).toBe(`link:sheet-${a.number}`);
  expect((await sheet(b.id)).status).toBe(404);
});

test('after losing its data, Lookup is the same again once history is replayed, even out of order', async () => {
  const e = await exam();
  const [a, b] = e.people as [Person, Person];
  const revisionId = randomUUID();
  const rows = [row(a, 1, '60.00', 'P1'), row(b, 2, '40.00')];
  const history = [
    ...e.people.map((p) => () => h.deliver('ApplicationConfirmed', { examId: e.examId, applicationId: p.id, applicationNo: `SRB${p.number}`, dob: '1998-01-01' })),
    () => h.deliver('RevisionApproved', { examId: e.examId, revisionId, number: 1, publishAt: h.now().toISOString(), reason: 'Final key', count: 2, checksum: rowsChecksum(rows), keyRelease: 2, normalisationVersion: 1, parameters: {} }),
    ...rows.map((r) => () => h.deliver('RevisionRows', { examId: e.examId, revisionId, rows: [r] })),
  ];
  const other = await exam();
  await send(other, 1, [row(other.people[0]!, 1, '60.00')]);
  h.advance(60_000);
  for (const event of history) await event();
  const before = [(await look(e, a)).body, (await look(e, b)).body];
  expect(before[0]).toMatchObject({ status: 'published', selectionCode: expect.any(String) });

  await rebuildLookup(h.db, h.now(), 'controller', { examId: e.examId, deleteFirst: true });
  expect((await look(e, a)).body.status).toBe('not_published');
  expect((await look(other, other.people[0]!)).body.status, 'another exam is untouched').toBe('published');
  const [request] = await h.published('HistoryRequested');
  expect(request!.data).toMatchObject({ examId: e.examId, queues: [{ queue: 'lookup.cards' }, { queue: 'lookup.results', events: expect.arrayContaining(['ApplicationConfirmed', 'RevisionApproved', 'RevisionRows', 'RevisionHeld']) }] });
  for (const event of history.reverse()) await event();
  expect([(await look(e, a)).body, (await look(e, b)).body]).toEqual(before);
});
