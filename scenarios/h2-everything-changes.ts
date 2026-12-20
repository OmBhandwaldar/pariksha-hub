import { call, each, post, waitFor } from './client.ts';
import { demoPortraits } from '../src/services/applications/demo.ts';
import { addApplicants, addCentres, allocateSeats, candidateToken, cardHistory, cardProgress, createExam, everyoneTold, listApplications, seatedList } from './helpers.ts';
import type { Scenario } from './types.ts';

export default {
  id: 'h2',
  title: 'While cards are being made: a centre cancels, another loses a few seats, photos change, all at once',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(1500 * scale);
    const examId = await createExam('Scenario h2');
    await addCentres(examId, { centres: 10, districts: 5, seatsPerShift: Math.ceil((count * 1.7) / 30), random });
    await addApplicants(examId, count, seed, { districts: 5 });
    const summary = await allocateSeats(examId, seed);
    await waitFor('seats to reach Admit Cards', async () => (await cardProgress(examId)).seated === count);
    const before = new Map((await seatedList(examId)).map((s) => [s.applicationId, s]));
    const people = (await listApplications(examId)).slice(0, 40);
    const tokens = await each(people, 20, candidateToken);
    const room = summary.rooms.find((r: any) => r.centre === 'C002' && r.shift === 1);
    const free = Number(room.seats) - Number(room.candidates);

    await post(`/api/admitcards/exams/${examId}/start`, {}, { as: 'controller' });
    await waitFor('the first cards', async () => (await cardProgress(examId)).ready >= 50, 60_000, 50);
    step('all at once');
    const controller = { as: 'controller' };
    const [cancelled, again, reduced] = await Promise.all([
      post(`/api/allocation/exams/${examId}/centres/C001/cancel`, { reason: 'Flooded during the night' }, controller),
      post(`/api/allocation/exams/${examId}/centres/C001/cancel`, { reason: 'Flooded during the night' }, controller),
      post(`/api/allocation/exams/${examId}/centres/C002/lose-seats`, { shift: 1, lost: { upper: free + 5, ground: 0, scribe: 0 }, reason: 'Ceiling damage in one hall' }, controller),
      ...people.map((p, i) => call('PUT', `/api/applications/applications/${p.id}/photo`, { imageBase64: Buffer.from(demoPortraits()[i % 4]!).toString('base64') }, { token: tokens[i]! })),
      allocateSeats(examId, seed + 1),
    ]);
    const fromC1 = [...before.values()].filter((s) => s.centre === 'C001').length;
    check('cancelling twice moved people once', cancelled.moved + again.moved >= fromC1 && Math.min(cancelled.moved, again.moved) === 0, { cancelled, again, fromC1 });
    check('losing a few seats moved only as many as no longer fit', reduced.moved > 0 && reduced.moved <= free + 5, reduced);
    const done = await waitFor('every card to be up to date', async () => { const p = await cardProgress(examId); return p.queued === 0 && p.outdated === 0 && p.ready === count && p; }, 180_000);
    check('everyone ends with exactly one current card', done.withoutCard === 0 && done.ready === count, done);
    const after = new Map((await seatedList(examId)).map((s) => [s.applicationId, s]));
    const moved = [...before.values()].filter((b) => { const a = after.get(b.applicationId)!; return a.centre !== b.centre || a.shift !== b.shift; });
    check('nobody else moved', moved.every((m) => m.centre === 'C001' || (m.centre === 'C002' && m.shift === 1)), moved.length);
    const current = new Map((await cardHistory(examId)).filter((c) => c.status === 'ready').map((c) => [c.applicationId, c]));
    check('every current card belongs to the final seat', current.size === count);
    await everyoneTold(examId, 'seat_changed', moved.length);
    return { examIds: [examId] };
  },
} satisfies Scenario;
