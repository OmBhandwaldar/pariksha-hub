import { advanceClock, get, now, post, sleep, start, stop, waitFor } from './client.ts';
import { apply, approve, createExam, draftRevision, listApplications, lookUp, makeKey, markAttendance, publish, releaseKey, revisions, scoringComplete, seatedExam, uploadSheets } from './helpers.ts';
import type { Scenario } from './types.ts';

export default {
  id: 'h3',
  title: 'Marks change after approval but before the minute; then Redis and the broker go down',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(300 * scale);
    const { examId, people } = await seatedExam('Scenario h3', count, { seed, random });
    await markAttendance(examId, people);
    await uploadSheets(examId, people, seed);
    await releaseKey(examId, 'final', makeKey(seed));
    await scoringComplete(examId, 1);
    const first = await draftRevision(examId);
    const sameDraft = await post(`/api/results/revisions/${first.id}/propose`, { publishAt: new Date((await now()).getTime() + 60_000) }, { as: 'controller' });
    const refused = await post(`/api/results/revisions/${first.id}/approve`, { checksum: 'not-what-was-prepared' }, { as: 'approver' }).catch((e) => e);
    check('approving a different list is refused', sameDraft && refused.status === 409);
    const { publishAt } = await approve(first);
    step('a candidate turns out to have been absent');
    await markAttendance(examId, [people[0]!], false, new Date('2027-01-02T00:00:00Z'));
    await waitFor('the approved result to be held', async () => (await revisions(examId)).find((r) => r.id === first.id)?.status === 'held');
    await advanceClock(publishAt.getTime() - (await now()).getTime() + 2000);
    await sleep(1000);
    const [someone, other] = (await listApplications(examId)).filter((a) => a.id !== people[0]!.applicationId);
    check('at the minute, the outdated result does not appear', (await lookUp(examId, someone)).status === 'not_published');

    step('the flagged sheet is dealt with, and the corrected result is published');
    const [flag] = await get(`/api/scoring/exams/${examId}/reviews`, { as: 'reviewer' });
    await post(`/api/scoring/reviews/${flag.id}/resolve`, { action: 'reject' }, { as: 'reviewer' });
    const second = await waitFor('a new draft', async () => (await revisions(examId)).find((r) => r.status === 'draft' && r.candidates === count - 1));
    await publish(second);
    check('now it appears', (await lookUp(examId, someone)).status === 'published');

    step('Redis goes down');
    const outside = await createExam('Scenario h3 outage');
    try {
      await stop('redis');
      check('results still open, from the database', (await lookUp(examId, other)).status === 'published' && (await lookUp(examId, someone)).status === 'published');
    } finally { await start('redis'); }
    step('the broker goes down; people still apply and pay');
    let a!: Awaited<ReturnType<typeof apply>>;
    try {
      await stop('rabbitmq');
      a = await apply(outside);
      check('applying works without the broker', Boolean(a.applicationNo));
      check('results still open', (await lookUp(examId, other)).status === 'published');
    } finally { await start('rabbitmq'); }
    await waitFor('the waiting events to flow', () => get(`/api/payments/fees/exam_fee/${a.id}`, { token: a.token }), 90_000);
    await waitFor('payment', async () => (await post(`/api/payments/fees/exam_fee/${a.id}/pay`, {}, { token: a.token })).status === 'paid');
    await waitFor('confirmation', async () => (await get(`/api/applications/applications/${a.id}`, { token: a.token })).status === 'confirmed', 90_000);
    check('nothing was lost while it was down', true);
    return { examIds: [examId, outside] };
  },
} satisfies Scenario;
