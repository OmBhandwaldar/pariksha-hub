import { demoPortraits } from '../src/services/applications/demo.ts';
import { call, get, post, waitFor } from './client.ts';
import { addApplicants, addCentres, allocateSeats, candidateToken, cardHistory, cardProgress, checkQr, createExam, listApplications } from './helpers.ts';
import type { Scenario } from './types.ts';

export default {
  id: '5',
  title: 'A new photo during the bulk run: only that card is remade, ahead of the queue',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(2500 * scale);
    const examId = await createExam('Scenario 5');
    await addCentres(examId, { centres: 10, districts: 5, seatsPerShift: Math.ceil((count * 1.2) / 30), random });
    await addApplicants(examId, count, seed, { districts: 5 });
    await allocateSeats(examId, seed);
    await waitFor('seats to reach Admit Cards', async () => (await cardProgress(examId)).seated === count, 120_000);
    await post(`/api/admitcards/exams/${examId}/start`, {}, { as: 'controller' });
    await waitFor('the first cards', async () => (await cardProgress(examId)).ready >= 50, 60_000, 50);

    const old = (await cardHistory(examId))[0]!;
    const person = (await listApplications(examId)).find((a) => a.id === old.applicationId);
    const token = await candidateToken(person);
    const card = () => get(`/api/lookup/cards/${person.id}`, { token });
    await waitFor('their first card', async () => (await card()).status === 'ready');
    step('the candidate uploads a new photo');
    const started = Date.now();
    await call('PUT', `/api/applications/applications/${person.id}/photo`, { imageBase64: Buffer.from(demoPortraits()[2]!).toString('base64') }, { token });
    await waitFor('their new card', async () => { const c = await card(); return c.status === 'ready' && c.version === 2; }, 60_000, 50);
    const took = Date.now() - started;
    const during = await cardProgress(examId);
    check(`the new card was ready in ${took} ms, while ${during.queued} bulk cards were still waiting`, during.queued > 0, during);
    const now = (await cardHistory(examId)).find((c) => c.applicationId === person.id && c.version === 2)!;
    check('the old QR code says replaced; the new one is valid', await checkQr(old.token) === 'replaced' && await checkQr(now.token) === 'valid');
    const done = await waitFor('the bulk run', async () => { const p = await cardProgress(examId); return p.queued === 0 && p.ready === count && p; }, 300_000);
    check('nobody else got a second card', done.replaced === 1, done);
    return { examIds: [examId] };
  },
} satisfies Scenario;
