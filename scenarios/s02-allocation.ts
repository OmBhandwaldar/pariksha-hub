import { post } from './client.ts';
import { addApplicants, addCentres, allocateSeats, createExam } from './helpers.ts';
import type { Scenario } from './types.ts';

export default {
  id: '2',
  title: 'Allocation: no centre overfilled, every need met, a rerun is identical',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(5000 * scale);
    const examId = await createExam('Scenario 2');
    await addCentres(examId, { centres: 30, districts: 10, seatsPerShift: Math.ceil((count * 1.15) / 90), random });
    step(`${count} applicants apply`);
    await addApplicants(examId, count, seed, { districts: 10 });
    step('allocate');
    const summary = await allocateSeats(examId, seed);
    check('every applicant has a seat', summary.candidates.seated === count, summary.candidates);
    check('every accessibility need is met', summary.needsNotMet === 0);
    step('run it again on the same data');
    const again = await post(`/api/allocation/runs/${summary.lastRun.id}/verify`, {}, { as: 'controller' });
    check('the rerun gives exactly the same result', again.identical === true && again.resultChecksum === summary.lastRun.resultChecksum, again);
    const second = await allocateSeats(examId, seed + 1);
    check('running allocation again moves nobody', second.lastRun.placed === 0 && second.candidates.seated === count, second.lastRun);
    return { examIds: [examId] };
  },
} satisfies Scenario;
