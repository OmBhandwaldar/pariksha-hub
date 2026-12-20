import { demoAnswers } from '../src/shared/demo-key.ts';
import { each, get, post, sleep, waitFor } from './client.ts';
import { draftRevision, makeKey, markAttendance, readiness, releaseKey, revisions, scoringComplete, seatedExam, uploadSheets } from './helpers.ts';
import type { Scenario } from './types.ts';

export default {
  id: '8',
  title: 'Sheets a machine cannot read go to people; only the final ranking waits for them',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(900 * scale);
    const { examId, people } = await seatedExam('Scenario 8', count, { seed, random });
    await markAttendance(examId, people);
    const faint = Math.round(count / 10);
    step(`${faint} of ${count} sheets are too faint to read`);
    await uploadSheets(examId, people.map((p, i) => (i % 10 === 0 ? { ...p, problem: 'faint' } : p)), seed);
    await releaseKey(examId, 'final', makeKey(seed));
    const waiting = await waitFor('the readable sheets to be scored', async () => { const r = await readiness(examId); return r.scored === count - faint && r.openReviews === faint && r; });
    check('every readable sheet was scored without waiting', waiting.scored === count - faint, waiting);
    await sleep(1500);
    check('but no result is prepared: ranks need every sheet', (await revisions(examId)).length === 0 && (await readiness(examId)).release.status === 'scoring');

    step('people read them; two people open the same sheet at once');
    const rollOf = new Map(people.map((p) => [`A${p.number}`, p]));
    const queue: any[] = await get(`/api/scoring/exams/${examId}/reviews`, { as: 'reviewer' });
    check('the review queue shows each sheet with its image', queue.length === faint && queue.every((r) => r.reason === 'unreadable' && r.imageUrl), queue[0]);
    const resolve = (r: any) => {
      const p = rollOf.get(r.serial)!;
      return post(`/api/scoring/reviews/${r.id}/resolve`, { action: 'read', applicationNo: `SRB${p.number}`, shift: p.shift, answers: demoAnswers(seed, p.shift, p.number) }, { as: 'reviewer' });
    };
    const both = await Promise.allSettled([resolve(queue[0]), resolve(queue[0])]);
    check('only one of the two was accepted', both.filter((b) => b.status === 'fulfilled').length === 1);
    await each(queue.slice(1), 10, resolve);
    const done = await scoringComplete(examId, 1);
    check('now every sheet is scored once', done.scored === count, done);
    const draft = await draftRevision(examId);
    check('and the result is prepared on its own', draft.candidates === count, draft);
    return { examIds: [examId] };
  },
} satisfies Scenario;
