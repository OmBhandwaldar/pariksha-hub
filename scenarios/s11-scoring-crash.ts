import { get, kill, start, waitFor } from './client.ts';
import { draftRevision, makeKey, markAttendance, releaseKey, scoringComplete, seatedExam, uploadSheets } from './helpers.ts';
import type { Scenario } from './types.ts';

export default {
  id: '11',
  title: 'The scoring worker is killed halfway through re-scoring, and a newer key arrives meanwhile',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(3000 * scale);
    const { examId, people } = await seatedExam('Scenario 11', count, { seed, random });
    await markAttendance(examId, people);
    await uploadSheets(examId, people, seed);
    await releaseKey(examId, 'provisional', makeKey(seed));
    await scoringComplete(examId, 1);
    const releases = async (): Promise<any[]> => get(`/api/scoring/exams/${examId}/releases`, { as: 'controller' });

    step(`re-score ${count} sheets and kill the worker part way`);
    await releaseKey(examId, 'final', makeKey(seed, { 5: { dropped: true } }));
    await waitFor('some sheets to be re-scored', async () => ((await releases())[1]?.scores ?? 0) > 0, 30_000, 5);
    await kill('scoring-worker');
    const [, half] = await releases();
    check(`the worker died part way, after ${half.scores} of ${count}`, half.scores > 0 && half.scores < count && half.status === 'scoring', half);

    step('the experts find one more mistake and release a newer key while it is down');
    await releaseKey(examId, 'final', makeKey(seed, { 5: { dropped: true }, 6: { dropped: true } }), 'One more question dropped');
    await start('scoring-worker');
    await scoringComplete(examId, 3);
    const [, second, third] = await releases();
    check('every sheet has exactly one mark under the newest key', third.scores === count && third.status === 'complete', third);
    check('the unfinished key was never completed', second.status === 'superseded' && second.scores < count, second);
    const draft = await draftRevision(examId);
    check('the result is built from the newest key', draft.keyRelease === 3 && draft.candidates === count, draft);
    return { examIds: [examId] };
  },
} satisfies Scenario;
