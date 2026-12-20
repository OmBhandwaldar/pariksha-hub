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
    // With many fast workers the kill can come too late. Then another key is released and it is tried again.
    let half!: any;
    for (let release = 2; release <= 7; release++) {
      await releaseKey(examId, 'final', makeKey(seed, { 5: { dropped: true } }), `Question 5 dropped (try ${release - 1})`);
      await waitFor('some sheets to be re-scored', async () => ((await releases()).find((r) => r.release === release)?.scores ?? 0) > 0, 30_000, 5);
      await kill('scoring-worker');
      half = (await releases()).find((r) => r.release === release);
      if (half.scores < count) break;
      await start('scoring-worker');
      await scoringComplete(examId, release);
    }
    check(`the worker died part way, after ${half.scores} of ${count}`, half.scores > 0 && half.scores < count && half.status === 'scoring', half);

    step('the experts find one more mistake and release a newer key while it is down');
    await releaseKey(examId, 'final', makeKey(seed, { 5: { dropped: true }, 6: { dropped: true } }), 'One more question dropped');
    await start('scoring-worker');
    const newest = half.release + 1;
    await scoringComplete(examId, newest);
    const all = await releases();
    const [stopped, last] = [half.release, newest].map((n) => all.find((r) => r.release === n));
    check('every sheet has exactly one mark under the newest key', last.scores === count && last.status === 'complete', last);
    check('the unfinished key was never completed', stopped.status === 'superseded' && stopped.scores < count, stopped);
    const draft = await draftRevision(examId);
    check('the result is built from the newest key', draft.keyRelease === newest && draft.candidates === count, draft);
    return { examIds: [examId] };
  },
} satisfies Scenario;
