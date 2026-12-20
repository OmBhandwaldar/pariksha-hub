import { get, waitFor } from './client.ts';
import { draftRevision, makeKey, markAttendance, readiness, releaseKey, scoringComplete, seatedExam, uploadSheets } from './helpers.ts';
import type { Scenario } from './types.ts';

export default {
  id: '15',
  title: 'Attendance arrives hours late and out of order; a sheet for an absent candidate is flagged, not scored',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(300 * scale);
    const { examId, people } = await seatedExam('Scenario 15', count, { seed, random });
    const offline = people.filter((p) => p.centre === people[0]!.centre);
    const online = people.filter((p) => p.centre !== people[0]!.centre);
    await markAttendance(examId, online);
    await releaseKey(examId, 'final', makeKey(seed));
    await uploadSheets(examId, people, seed);
    step(`the ${offline.length} sheets from the offline centre arrive before its attendance`);
    const early = await waitFor('the other centres to be scored', async () => { const r = await readiness(examId); return r.scored === online.length && r.unread === 0 && r; });
    check('its sheets wait, and nobody is guessed to be present', early.attendanceMissing === offline.length && early.accepted === online.length, early);

    step('its records arrive hours late, newest first');
    const [corrected, absent, ...present] = offline as [typeof offline[number], typeof offline[number], ...typeof offline];
    const at = (hour: number) => new Date(Date.UTC(2027, 0, 1, hour));
    await markAttendance(examId, [corrected], true, at(11));
    await markAttendance(examId, [...present, corrected], true, at(10));
    await markAttendance(examId, [corrected, absent], false, at(9));
    const flagged = await waitFor('their sheets to be scored', async () => { const r = await readiness(examId); return r.scored === count - 1 && r; });
    check('the newest record wins, whatever order they came in', flagged.accepted === count - 1, flagged);
    const reviews: any[] = await get(`/api/scoring/exams/${examId}/reviews`, { as: 'reviewer' });
    check('the sheet of the absent candidate is flagged for a person and has no marks', reviews.length === 1 && reviews[0].reason === 'marked_absent' && reviews[0].serial === `A${absent.number}`, reviews);
    const sheet = await get(`/api/scoring/exams/${examId}/sheets/${absent.applicationId}`, { as: 'reviewer' });
    check('it was not scored', sheet.marks.length === 0 && flagged.release.status === 'scoring', sheet);

    step('the centre finds its mistake: the candidate was present');
    await markAttendance(examId, [absent], true, at(12));
    const done = await scoringComplete(examId, 1);
    check('the sheet is scored, the flag closes itself, and the result is prepared', done.scored === count && done.openReviews === 0 && (await draftRevision(examId)).candidates === count, done);
    return { examIds: [examId] };
  },
} satisfies Scenario;
