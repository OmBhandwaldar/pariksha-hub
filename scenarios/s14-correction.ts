import { advanceClock, get, post, setFaults, sleep, waitFor } from './client.ts';
import { draftRevision, everyoneTold, listApplications, lookUp, makeKey, markAttendance, publish, releaseKey, scoringComplete, seatedExam, uploadSheets } from './helpers.ts';
import type { Scenario } from './types.ts';

export default {
  id: '14',
  title: "One shift's normalisation was wrong: a corrected revision, and every affected department hears, even one that is down for a day",
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(600 * scale);
    const { examId, people } = await seatedExam('Scenario 14', count, { seed, random });
    await markAttendance(examId, people);
    await uploadSheets(examId, people, seed);
    await releaseKey(examId, 'final', makeKey(seed));
    await scoringComplete(examId, 1);
    await draftRevision(examId);
    const controller = { as: 'controller' };
    const rowsOf = (id: string): Promise<any[]> => get(`/api/results/revisions/${id}/rows?limit=100000`, controller);

    step('a wrong mean for shift 2 slips through, and revision 1 is published');
    const [measured] = await get(`/api/results/exams/${examId}/normalisations`, controller);
    const wrong = { mean: String(Number(measured.parameters.shifts[2].mean) + 12), sd: measured.parameters.shifts[2].sd };
    await post(`/api/results/exams/${examId}/corrections`, { reason: 'Uses the mean from the invigilators sheet', shifts: { 2: wrong } }, controller);
    const bad = await draftRevision(examId, 'Uses the mean from the invigilators sheet');
    check('the wrong one becomes revision 1', await publish(bad) === 1);
    const alerts = async (): Promise<any[]> => (await get(`/sim/department/ledger?examId=${examId}`)).alerts;
    await waitFor('every department to get revision 1', async () => (await alerts()).length === 3);

    step('the mistake is found. The education department goes down, and revision 2 is published');
    await setFaults('department', { down: ['EDU'] });
    const reason = 'Shift 2 was normalised with the wrong mean';
    await post(`/api/results/exams/${examId}/corrections`, { reason }, controller);
    const good = await draftRevision(examId, reason);
    check('nothing public changes before the correction is approved', (await get(`/api/results/exams/${examId}/revisions`, controller)).filter((r: any) => r.status === 'published').length === 1);
    const [before, after] = [await rowsOf(bad.id), await rowsOf(good.id)];
    check('the correction becomes revision 2', await publish(good) === 2);
    const was = new Map(before.map((r) => [r.applicationId, r]));
    const moved = after.filter((r) => was.get(r.applicationId).rank !== r.rank);
    check(`ranks changed for ${moved.length} people`, moved.length > 0);

    const numbers = new Map((await listApplications(examId)).map((a) => [a.id, a]));
    const lost = before.find((r) => r.post && after.find((a) => a.applicationId === r.applicationId).post !== r.post);
    const person = numbers.get((lost ?? moved[0]).applicationId);
    const seen = await lookUp(examId, person);
    check('the candidate sees both versions and the reason', seen.revision === 2 && seen.history.length === 2 && seen.history[1].reason === reason && seen.history[0].marks !== null, seen);
    const changedPosts = new Set(after.filter((r) => was.get(r.applicationId).post !== r.post).flatMap((r) => [r.post, was.get(r.applicationId).post]).filter(Boolean));
    check('some selections changed', changedPosts.size > 0);

    const second = async () => (await alerts()).filter((a) => a.revision === 2);
    await waitFor('the other departments to hear', async () => (await second()).length >= 1);
    await sleep(500);
    step('a day passes with the department still down');
    for (let hour = 0; hour < 24; hour += 3) { await advanceClock(3 * 3_600_000); await sleep(150); }
    check('it has not heard yet', !(await second()).some((a) => a.department === 'EDU'));
    const status: any[] = await get(`/api/notifications/exams/${examId}/department-alerts`, controller);
    const waiting = status.find((a) => a.department === 'EDU' && a.revision === 2);
    check(`we know it is waiting, after ${waiting?.attempts} tries`, waiting?.status === 'waiting' && waiting.attempts > 3, waiting);
    await setFaults('department', {});
    await advanceClock(3_600_000);
    const missed: any = await waitFor('the department to hear at last', async () => (await second()).find((a) => a.department === 'EDU'));
    check('its alert says what was added and removed, and why', missed.body.reason === reason && missed.body.added.length + missed.body.removed.length + missed.body.changed.length > 0, missed.body);
    const { alerts: all, badSignatures } = await get(`/sim/department/ledger?examId=${examId}`);
    check('every alert was signed, and none was processed twice', badSignatures === 0 && new Set(all.map((a: any) => `${a.department}:${a.revision}`)).size === all.length);
    const told = await everyoneTold(examId, 'result_corrected', after.filter((r) => { const w = was.get(r.applicationId); return w.rank !== r.rank || w.marks !== r.marks || w.post !== r.post; }).length);
    check('everyone whose result changed was told', told.told.some((t: any) => t.kind === 'result_corrected'));
    return { examIds: [examId] };
  },
} satisfies Scenario;
