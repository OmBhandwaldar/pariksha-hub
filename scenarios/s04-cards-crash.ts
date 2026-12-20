import { get, kill, post, sleep, start, waitFor } from './client.ts';
import { addApplicants, addCentres, allocateSeats, cardProgress, createExam } from './helpers.ts';
import type { Scenario } from './types.ts';

export default {
  id: '4',
  title: 'Admit cards: a worker is killed halfway; no gaps and no duplicates',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(3000 * scale);
    const examId = await createExam('Scenario 4');
    await addCentres(examId, { centres: 10, districts: 5, seatsPerShift: Math.ceil((count * 1.2) / 30), random });
    await addApplicants(examId, count, seed, { districts: 5 });
    await allocateSeats(examId, seed);
    await waitFor('seats to reach Admit Cards', async () => (await cardProgress(examId)).seated === count, 120_000);

    step(`start making ${count} cards`);
    await post(`/api/admitcards/exams/${examId}/start`, {}, { as: 'controller' });
    const at = await waitFor('a third of the cards', async () => { const p = await cardProgress(examId); return p.ready >= count / 3 && p; }, 120_000, 50);
    await kill('cards-bulk-worker');
    step(`killed the worker after ${at.ready} cards`);
    await sleep(1000);
    const paused = await cardProgress(examId);
    check('the kill landed while work was unfinished', paused.ready < count, paused);
    await start('cards-bulk-worker');
    const done = await waitFor('the run to finish', async () => { const p = await cardProgress(examId); return p.queued === 0 && p.ready >= count && p; }, 300_000);
    check('no gaps: everyone with a seat has a card', done.ready === count && done.withoutCard === 0, done);
    check('no duplicates: nobody was given a second card', done.replaced === 0, done);
    const lookup = await waitFor('Lookup to catch up', async () => { const p = await get(`/api/lookup/exams/${examId}/cards/progress`); return p.ready >= count && p; }, 120_000);
    check('Lookup shows every card as ready', lookup.ready === count, lookup);
    return { examIds: [examId] };
  },
} satisfies Scenario;
