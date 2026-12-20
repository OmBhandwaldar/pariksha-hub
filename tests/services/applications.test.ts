import { afterAll, beforeAll, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Applications } from '../../src/services/applications/domain.ts';
import { routes } from '../../src/services/applications/api.ts';
import { handlers } from '../../src/services/applications/consumers.ts';
import { startHarness } from './harness.ts';

const photos = new Map<string, Uint8Array>();
const store = { put: async (key: string, body: Uint8Array) => { photos.set(key, body); }, link: async (key: string) => `signed:${key}` };
let h: Awaited<ReturnType<typeof startHarness>>;
let examId: string;
const controller = { subject: 'controller', role: 'controller' as const };
const PNG = Buffer.from('89504e470d0a1a0a00000000', 'hex').toString('base64');

beforeAll(async () => {
  h = await startHarness('applications', (db, now) => {
    const applications = new Applications(db, store, now);
    return { routes: (app) => routes(app, db, applications, { blocked: async () => false, failed: async () => {} }), handlers: handlers(applications) };
  });
  examId = (await h.request('POST', '/exams', { as: controller, body: { name: 'Test', applyBy: '2027-01-20T00:00:00Z', payBy: '2027-01-25T00:00:00Z' } })).body.id;
});
afterAll(() => h.close());

const form = (over = {}) => ({
  name: 'Asha Demo', dob: '1998-04-12', phone: '9000000001', idNumber: randomUUID(), waiver: 'none', need: 'none',
  districts: ['D01', 'D02', 'D03'], posts: ['P1'], ...over,
});
const apply = (over = {}) => h.request('POST', `/exams/${examId}/applications`, { body: form(over) });
const me = (id: string) => ({ subject: id, role: 'candidate' as const });
const published = async (type: string, id: string) => (await h.published(type)).filter((e) => e.aggregateId === id);

test('an application is saved first, then confirmed once its payment is confirmed', async () => {
  const { body } = await apply();
  expect(body.status).toBe('payment_pending');
  expect(await published('ApplicationConfirmed', body.id)).toHaveLength(0);
  await h.deliver('PaymentConfirmed', { purpose: 'exam_fee', referenceId: body.id }, { times: 2 });
  await h.deliver('PaymentConfirmed', { purpose: 'exam_fee', referenceId: body.id });
  expect((await h.request('GET', `/applications/${body.id}`, { as: me(body.id) })).body.status).toBe('confirmed');
  expect(await published('ApplicationConfirmed', body.id)).toHaveLength(1);
});

test('a waived applicant is confirmed without paying', async () => {
  const { body } = await apply({ waiver: 'disability', need: 'ground_floor' });
  expect(body.status).toBe('confirmed');
  expect((await published('ApplicationSubmitted', body.id))[0]!.data.waived).toBe(true);
});

test('the same person cannot apply twice, even at the same moment', async () => {
  const idNumber = 'ID-1234-5678';
  const answers = await Promise.all(Array.from({ length: 10 }, () => apply({ idNumber })));
  expect(answers.filter((a) => a.status === 201)).toHaveLength(1);
  expect(answers.filter((a) => a.status === 409)).toHaveLength(9);
  expect((await apply({ idNumber: 'id 1234 5678' })).status).toBe(409);
});

test('three different districts are required', async () => {
  expect((await apply({ districts: ['D01', 'D01', 'D02'] })).status).toBe(400);
});

test('applications close at the deadline', async () => {
  const exam = (await h.request('POST', '/exams', { as: controller, body: { name: 'Closed', applyBy: '2027-01-09T00:00:00Z', payBy: '2027-01-25T00:00:00Z' } })).body.id;
  expect((await h.request('POST', `/exams/${exam}/applications`, { body: form() })).status).toBe(409);
});

test('each new photo gets a higher version and is announced', async () => {
  const { body } = await apply({ waiver: 'disability' });
  for (let i = 0; i < 2; i++) expect((await h.request('PUT', `/applications/${body.id}/photo`, { as: me(body.id), body: { imageBase64: PNG } })).status).toBe(200);
  expect((await published('PhotoUpdated', body.id)).map((e) => e.data.photoVersion)).toEqual([1, 2]);
});

test('a photo must really be an image', async () => {
  const { body } = await apply();
  const answer = await h.request('PUT', `/applications/${body.id}/photo`, { as: me(body.id), body: { imageBase64: Buffer.from('<script>').toString('base64') } });
  expect(answer.status).toBe(400);
});

test("a candidate cannot see another's application or change their photo", async () => {
  const { body } = await apply();
  const other = me(randomUUID());
  expect((await h.request('GET', `/applications/${body.id}`, { as: other })).status).toBe(404);
  expect((await h.request('PUT', `/applications/${body.id}/photo`, { as: other, body: { imageBase64: PNG } })).status).toBe(404);
  expect((await h.request('GET', `/applications/${body.id}`)).status).toBe(401);
});

test('a candidate logs in with application number and date of birth, and the ID number is never returned', async () => {
  const { body } = await apply({ idNumber: 'SECRET-ID-99' });
  const login = await h.request('POST', '/candidate-login', { body: { applicationNo: body.applicationNo, dob: '1998-04-12' } });
  expect(login.status).toBe(200);
  expect((await h.request('POST', '/candidate-login', { body: { applicationNo: body.applicationNo, dob: '1998-04-13' } })).status).toBe(401);
  expect(JSON.stringify((await h.request('GET', `/applications/${body.id}`, { as: me(body.id) })).body)).not.toContain('SECRET');
});
