import { randomUUID } from 'node:crypto';
import { get, now, post, waitFor } from './client.ts';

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

export async function listApplications(examId: string) {
  const all: any[] = [];
  for (let after = 0; ;) {
    const page = await get(`/api/applications/exams/${examId}/applications?limit=10000&after=${after}`, { as: 'controller' });
    all.push(...page);
    if (page.length < 10_000) return all;
    after = page.at(-1).number;
  }
}
