import { get, post } from './client.ts';
import { draftRevision, listApplications, lookUp, makeKey, markAttendance, publish, releaseKey, scoringComplete, seatedExam, uploadSheets } from './helpers.ts';
import type { Scenario } from './types.ts';

export default {
  id: '18',
  title: 'The merit list is deleted and rebuilt from history, and matches the published one exactly',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(600 * scale);
    const { examId, people } = await seatedExam('Scenario 18', count, { seed, random });
    await markAttendance(examId, people);
    await uploadSheets(examId, people, seed);
    await releaseKey(examId, 'provisional', makeKey(seed));
    await scoringComplete(examId, 1);
    await releaseKey(examId, 'final', makeKey(seed, { 12: { dropped: true } }));
    await scoringComplete(examId, 2);
    const draft = await draftRevision(examId);
    await publish(draft);
    const controller = { as: 'controller' };
    const rows = () => get(`/api/results/revisions/${draft.id}/rows?limit=100000`, controller);
    const original = JSON.stringify(await rows());

    step('a later correction exists too, so the rebuild must use the old inputs, not the latest');
    await post(`/api/results/exams/${examId}/corrections`, { reason: 'A later draft with other numbers', shifts: { 1: { mean: '1', sd: '2' } } }, controller);
    await draftRevision(examId, 'A later draft with other numbers');
    step('delete the published list and rebuild it');
    const rebuilt = await post(`/api/results/revisions/${draft.id}/rebuild`, { deleteFirst: true }, controller);
    check(`${rebuilt.rows} rows were made again, with the same checksum`, rebuilt.matches && rebuilt.rows === count && rebuilt.checksum === draft.checksum, rebuilt);
    check('every row is identical: marks, rank, post, sheet and reasons', JSON.stringify(await rows()) === original);
    const [someone] = await listApplications(examId);
    check('candidates saw no difference', (await lookUp(examId, someone)).status === 'published');
    return { examIds: [examId] };
  },
} satisfies Scenario;
