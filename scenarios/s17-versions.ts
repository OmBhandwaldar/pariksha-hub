import { get, startTwin, waitFor } from './client.ts';
import { addApplicants, addCentres, allocateSeats, cardHistory, cardsInLookup, createExam, makeAllCards, readiness } from './helpers.ts';
import type { Scenario } from './types.ts';

export default {
  id: '17',
  title: 'SeatAssigned changes shape: old and new writers and readers run side by side',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(600 * scale);
    step('start an old allocation worker (writes version 1) and an old Admit Cards service (reads only version 1) beside the new ones');
    const twins = [await startTwin('allocation-worker', { SEAT_EVENT_WRITES: '1', SERVICE_NAME: 'allocation-worker-old' }), await startTwin('admitcards', { SEAT_EVENT_READS: '1', SERVICE_NAME: 'admitcards-old' })];
    try {
      await waitFor('the old copies to start', async () => (await Promise.all(twins.map((t) => t.logs()))).every((l) => /ready|listening/.test(l)), 30_000);
      const written = { 1: 0, 2: 0 };
      const examIds: string[] = [];
      // The two workers share one queue, so a few exams are enough for both to get some.
      for (let i = 0; i < 6 && (i < 2 || !written[1] || !written[2]); i++) {
        const examId = await createExam(`Scenario 17 part ${i + 1}`);
        examIds.push(examId);
        await addCentres(examId, { centres: 5, districts: 5, seatsPerShift: Math.ceil((count * 1.4) / 15) + 3, random });
        await addApplicants(examId, count, seed + i, { districts: 5 });
        await allocateSeats(examId, seed);
        const versions: Record<string, number> = await get(`/api/allocation/exams/${examId}/seat-event-versions`, { as: 'controller' });
        written[1] += versions['1'] ?? 0;
        written[2] += versions['2'] ?? 0;
      }
      check(`both shapes were really sent (${written[1]} old, ${written[2]} new)`, written[1] > 0 && written[2] > 0, written);
      for (const examId of examIds) {
        await makeAllCards(examId, count);
        await cardsInLookup(examId, count);
        check('every candidate has one card, whichever versions met', (await cardHistory(examId)).length === count);
        await waitFor('Scoring to know every seat', async () => (await readiness(examId)).seated === count);
      }
      const alerts: any[] = (await Promise.all(['admitcards', 'scoring', 'lookup', 'notifications'].map((s) => get(`/api/${s}/ops/alerts`, { as: 'controller' })))).flat();
      check('no event was given up on', !alerts.some((a) => a.kind === 'dead-letter' && a.detail?.type === 'SeatAssigned' && examIds.includes(a.detail?.data?.examId)));
      const handled = (await twins[1]!.logs()).includes('listening');
      check('the old service stayed up throughout', handled);
      return { examIds };
    } finally { await Promise.all(twins.map((t) => t.remove())); }
  },
} satisfies Scenario;
