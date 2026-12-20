import { get, post, waitFor } from './client.ts';
import { makeKey, markAttendance, readiness, releaseKey, scoringComplete, seatedExam, uploadSheets } from './helpers.ts';
import type { Scenario } from './types.ts';

export default {
  id: '16',
  title: 'A corrupt image is set aside, staff are told, and everything behind it carries on',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(300 * scale);
    const { examId, people } = await seatedExam('Scenario 16', count, { seed, random });
    await markAttendance(examId, people);
    await releaseKey(examId, 'final', makeKey(seed));
    const [bad, ...good] = people as [typeof people[number], ...typeof people];
    step('the first image in the queue is corrupt');
    await uploadSheets(examId, [{ ...bad, problem: 'corrupt' }, ...good], seed);
    const state = await waitFor('the sheets behind it', async () => { const r = await readiness(examId); return r.scored === count - 1 && r; });
    check('every sheet behind it was scored', state.openReviews === 1, state);
    const alert = await waitFor('the alert', async () => ((await get('/api/scoring/ops/alerts', { as: 'controller' })) as any[]).find((a) => a.kind === 'corrupt-sheet' && a.detail.examId === examId));
    check('staff were told which sheet', alert.summary.includes(`A${bad.number}`), alert);

    step('a person rejects it and the hub scans the paper again');
    const queue = async (): Promise<any[]> => get(`/api/scoring/exams/${examId}/reviews`, { as: 'reviewer' });
    await post(`/api/scoring/reviews/${(await queue())[0].id}/resolve`, { action: 'reject' }, { as: 'reviewer' });
    await uploadSheets(examId, [bad], seed, { name: 'rescans' });
    const [rescan] = await queue();
    check('the new image also waits for a person, since the same paper now has two images', rescan?.reason === 'different_image', rescan);
    await post(`/api/scoring/reviews/${rescan.id}/resolve`, { action: 'use_new' }, { as: 'reviewer' });
    const done = await scoringComplete(examId, 1);
    check('now every candidate has one scored sheet', done.scored === count, done);
    return { examIds: [examId] };
  },
} satisfies Scenario;
