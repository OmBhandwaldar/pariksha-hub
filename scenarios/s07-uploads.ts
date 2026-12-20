import { setFaults } from './client.ts';
import { makeKey, markAttendance, readiness, releaseKey, scoringComplete, seatedExam, uploadSheets } from './helpers.ts';
import type { Scenario } from './types.ts';

export default {
  id: '7',
  title: 'Uploads: one hub breaks halfway and resumes; another sends the same batch twice',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(600 * scale);
    const { examId, people } = await seatedExam('Scenario 7', count, { seed, random });
    await markAttendance(examId, people);
    const half = Math.floor(count / 2);
    const [first, second] = [people.slice(0, half), people.slice(half)];

    step('hub 1 loses its connection part way, with some sheets cut short');
    const stopAt = Math.floor(half * 0.4);
    await setFaults('hub', { breakAfterSheets: stopAt, truncateRate: 0.2 });
    const broken = await uploadSheets(examId, first, seed, { hub: 'HUB-1', name: 'night-1' });
    check('the upload stopped part way', broken.sent === stopAt && broken.stillMissing === half - stopAt, broken);
    check('some sheets were cut short and refused', broken.cutShort > 0, broken);
    await setFaults('hub', {});
    step('hub 1 resumes');
    const resumed = await uploadSheets(examId, first, seed, { hub: 'HUB-1', name: 'night-1' });
    check('only the missing sheets were sent', resumed.alreadyThere === stopAt && resumed.sent === half - stopAt, resumed);

    step('hub 2 sends its batch three times: twice at the same moment, once under another name');
    await Promise.all([1, 2].map(() => uploadSheets(examId, second, seed, { hub: 'HUB-2', name: 'night-1' })));
    const again = await uploadSheets(examId, second, seed, { hub: 'HUB-2', name: 'night-1-again' });
    check('nothing was sent the last time', again.sent === 0, again);

    await releaseKey(examId, 'final', makeKey(seed));
    const done = await scoringComplete(examId, 1);
    check('no sheet was lost and none was stored twice', done.uploaded === count, done);
    check('every sheet was scored exactly once', done.scored === count && done.accepted === count, done);
    check('nothing needs review', (await readiness(examId)).openReviews === 0);
    return { examIds: [examId] };
  },
} satisfies Scenario;
