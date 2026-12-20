import { randomUUID } from 'node:crypto';
import { demoKey } from '../src/shared/demo-key.ts';
import { advanceClock, get, now, post, sleep, waitFor } from './client.ts';

const DAY = 86_400_000;
export async function createExam(name: string) {
  const start = (await now()).getTime();
  const exam = await post('/api/applications/exams', {
    name: `${name} ${randomUUID().slice(0, 8)}`, applyBy: new Date(start + 10 * DAY).toISOString(), payBy: new Date(start + 12 * DAY).toISOString(),
  }, { as: 'controller' });
  return exam.id as string;
}

export const applicantForm = (over: object = {}) => ({
  name: 'Asha Demo', dob: '1998-04-12', phone: '9000000001', idNumber: `RUN-${randomUUID()}`, waiver: 'none', need: 'none',
  districts: ['D01', 'D02', 'D03'], posts: ['P1', 'P2'], ...over,
});
export const apply = (examId: string, over: object = {}): Promise<{ id: string; applicationNo: string; token: string }> =>
  post(`/api/applications/exams/${examId}/applications`, applicantForm(over));

/** Centres spread over districts, with about 4% scribe and 12% ground-floor seats. Sizes vary by seed. */
export async function addCentres(examId: string, o: { centres: number; districts: number; seatsPerShift: number; random: () => number }) {
  const list = Array.from({ length: o.centres }, (_, i) => {
    const size = Math.round(o.seatsPerShift * (0.7 + o.random() * 0.6));
    const scribe = Math.max(1, Math.round(size * 0.04));
    const ground = Math.max(1, Math.round(size * 0.12));
    return { code: `C${String(i + 1).padStart(3, '0')}`, name: `Centre ${i + 1}`, district: `D${String((i % o.districts) + 1).padStart(2, '0')}`, shifts: [1, 2, 3], seats: { scribe, ground, upper: size - scribe - ground } };
  });
  await post(`/api/allocation/exams/${examId}/centres`, list, { as: 'controller' });
  return list;
}

export async function addApplicants(examId: string, count: number, seed: number, over: object = {}) {
  await post(`/api/applications/exams/${examId}/demo-applicants`, { count, seed, ...over }, { as: 'controller' });
  await waitFor('applicants to reach Allocation', async () => {
    const { candidates } = await allocationSummary(examId);
    return Object.values(candidates as Record<string, number>).reduce((a, b) => a + b, 0) >= count;
  }, 300_000);
}
export const allocationSummary = (examId: string) => get(`/api/allocation/exams/${examId}/summary`, { as: 'controller' });
export const cardProgress = (examId: string) => get(`/api/admitcards/exams/${examId}/progress`, { as: 'controller' });

export async function allocateSeats(examId: string, seed: number) {
  const run = await post(`/api/allocation/exams/${examId}/runs`, { seed }, { as: 'controller' });
  return waitFor('allocation', async () => { const s = await allocationSummary(examId); return s.lastRun?.id === run.id && s.lastRun.status === 'done' && s; }, 300_000);
}

export const listApplications = (examId: string) => pages(`/api/applications/exams/${examId}/applications`);
export const seatedList = (examId: string): Promise<{ applicationId: string; number: number; centre: string; shift: number }[]> => pages(`/api/allocation/exams/${examId}/seated`);
async function pages(path: string) {
  const all: any[] = [];
  for (let after = 0; ;) {
    const page = await get(`${path}?limit=10000&after=${after}`, { as: 'controller' });
    all.push(...page);
    if (page.length < 10_000) return all;
    after = page.at(-1).number;
  }
}

export const readiness = (examId: string) => get(`/api/scoring/exams/${examId}/readiness`, { as: 'controller' });

/** An exam with everyone seated and ready to sit it. */
export async function seatedExam(name: string, count: number, o: { seed: number; random: () => number; centres?: number; districts?: number }) {
  const districts = o.districts ?? 5;
  const centres = o.centres ?? 10;
  const examId = await createExam(name);
  await addPosts(examId);
  await addCentres(examId, { centres, districts, seatsPerShift: Math.ceil((count * 1.3) / (centres * 3)) + 3, random: o.random });
  await addApplicants(examId, count, o.seed, { districts, posts: 6 });
  await allocateSeats(examId, o.seed);
  await waitFor('seats to reach Scoring', async () => (await readiness(examId)).seated >= count, 120_000);
  return { examId, people: await seatedList(examId) };
}
type Person = { number: number; shift: number };

export const addPosts = (examId: string) => post(`/api/results/exams/${examId}/posts`, {
  posts: Array.from({ length: 6 }, (_, i) => ({ code: `P${i + 1}`, title: `Post ${i + 1}`, department: ['REV', 'EDU', 'HEALTH'][i % 3], vacancies: 5 })),
}, { as: 'controller' });

export const markAttendance = (examId: string, people: Person[], present = true, recordedAt = new Date('2027-01-01T09:00:00Z')) =>
  post(`/api/scoring/exams/${examId}/attendance`, { records: people.map((p) => ({ applicationNo: `SRB${p.number}`, shift: p.shift, present, recordedAt })) }, { as: 'scanner' });

export const uploadSheets = (examId: string, people: (Person & { problem?: string })[], seed: number, o: { hub?: string; name?: string } = {}) =>
  post('/sim/hub/batches', { examId, hub: o.hub ?? 'HUB-1', name: o.name ?? 'night-1', seed, sheets: people.map((p) => ({ roll: p.number, shift: p.shift, ...(p.problem ? { problem: p.problem } : {}) })) });

/** A key for all three shifts. changes replaces single questions in every shift. */
export function makeKey(seed: number, changes: Record<number, { accept?: (correct: string) => string; dropped?: boolean }> = {}) {
  return Object.fromEntries([1, 2, 3].map((shift) => [shift, demoKey(seed, shift).map((correct, i) => {
    const change = changes[i + 1];
    return { accept: change?.accept?.(correct) ?? correct, dropped: change?.dropped ?? false };
  })]));
}
export async function releaseKey(examId: string, kind: 'provisional' | 'final', shifts: object, reason = `${kind} key`) {
  return post(`/api/scoring/exams/${examId}/keys`, { kind, reason, shifts }, { as: 'expert' });
}
export const scoringComplete = (examId: string, release: number) =>
  waitFor(`scoring of key release ${release}`, async () => { const r = await readiness(examId); return r.release?.number === release && r.release.status === 'complete' && r; }, 90_000);

export const revisions = (examId: string): Promise<any[]> => get(`/api/results/exams/${examId}/revisions`, { as: 'controller' });
export const draftRevision = (examId: string, reason?: string) =>
  waitFor('a draft result', async () => (await revisions(examId)).find((r) => r.status === 'draft' && (!reason || r.reason === reason)), 120_000);

/** Two people approve the draft for a time in the future. */
export async function approve(revision: any, inMs = 60_000) {
  const publishAt = new Date((await now()).getTime() + inMs);
  await post(`/api/results/revisions/${revision.id}/propose`, { publishAt }, { as: 'controller' });
  const approved = await post(`/api/results/revisions/${revision.id}/approve`, { checksum: revision.checksum }, { as: 'approver' });
  await waitFor('Lookup to load the result', async () => (await revisions(revision.examId ?? approved.examId)).find((r) => r.id === revision.id)?.loaded, 120_000);
  return { publishAt, number: approved.number as number, examId: approved.examId as string };
}
export async function publish(revision: any) {
  const { publishAt, number, examId } = await approve(revision);
  await advanceClock(publishAt.getTime() - (await now()).getTime() + 1);
  await waitFor('the result to be announced', async () => (await revisions(examId)).find((r) => r.id === revision.id)?.status === 'published');
  return number;
}
export const lookUp = (examId: string, a: { number: number; dob: string }) =>
  post('/api/lookup/results/lookup', { examId, applicationNo: `SRB${a.number}`, dob: a.dob });

/** Logs in the way a candidate does. */
export const candidateToken = async (a: { number: number; dob: string }) =>
  (await post('/api/applications/candidate-login', { applicationNo: `SRB${a.number}`, dob: a.dob })).token as string;
export const cardHistory = (examId: string): Promise<{ applicationId: string; version: number; status: string; seatVersion: number; token: string }[]> =>
  get(`/api/admitcards/exams/${examId}/cards?limit=100000`, { as: 'controller' });
export const checkQr = async (token: string) => (await get(`/api/lookup/verify/${token}`)).status as string;

export async function makeAllCards(examId: string, count: number) {
  await waitFor('seats to reach Admit Cards', async () => (await cardProgress(examId)).seated === count, 120_000);
  await post(`/api/admitcards/exams/${examId}/start`, {}, { as: 'controller' });
  return waitFor('all cards', async () => { const p = await cardProgress(examId); return p.queued === 0 && p.ready >= count && p; }, 300_000);
}
export const cardsInLookup = (examId: string, count: number) =>
  waitFor('Lookup to have every card', async () => Number((await get(`/api/lookup/exams/${examId}/cards/progress`)).ready) >= count, 120_000);

export const messageProgress = (examId: string) => get(`/api/notifications/exams/${examId}/progress`, { as: 'helpdesk' });
/**
 * Waits until everyone who should hear this news has. Once nothing is left to send, it moves the clock past
 * the receipt deadline, so messages the vendor silently lost are found and sent the other way.
 */
export async function everyoneTold(examId: string, kind: string, people: number) {
  let last = '';
  return waitFor(`${people} people to be told (${kind})`, async () => {
    const p = await messageProgress(examId);
    const told = p.told.filter((t: any) => t.kind === kind);
    const sum = (list: any[], key: string) => list.reduce((n, x) => n + x[key], 0);
    if (sum(told, 'people') < people) return false;
    if (sum(told.filter((t: any) => t.status !== 'pending'), 'people') >= people) return p;
    // Nothing more will happen until time passes. A message whose worker was killed in mid-call stays "sending" until then.
    const tries = JSON.stringify(p.tries.filter((t: any) => t.kind === kind));
    const settled = tries === last && !p.tries.some((t: any) => t.kind === kind && t.status === 'queued');
    last = tries;
    if (settled) {
      await sleep(3000);
      await advanceClock(7 * 60_000);
      await sleep(1000);
    }
    return false;
  }, 180_000, 500);
}
export const vendorLedgers = async () => ({ sms: await get('/sim/sms/ledger'), whatsapp: await get('/sim/whatsapp/ledger') });
