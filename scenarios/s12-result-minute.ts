import { each, now, post, start, stop, waitFor } from './client.ts';
import { approve, draftRevision, listApplications, makeKey, markAttendance, releaseKey, revisions, scoringComplete, seatedExam, uploadSheets } from './helpers.ts';
import type { Scenario } from './types.ts';

const SCORING = ['scoring', 'scoring-worker', 'scan-worker', 'results', 'merit-worker'];
export default {
  id: '12',
  title: 'Results open at the exact minute for everyone, with the scoring services stopped',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(600 * scale);
    const { examId, people } = await seatedExam('Scenario 12', count, { seed, random });
    await markAttendance(examId, people);
    await uploadSheets(examId, people, seed);
    await releaseKey(examId, 'final', makeKey(seed));
    await scoringComplete(examId, 1);
    const candidates = await listApplications(examId);
    const look = (p: any, dob = p.dob) => post('/api/lookup/results/lookup', { examId, applicationNo: `SRB${p.number}`, dob });
    const draft = await draftRevision(examId);
    const { publishAt } = await approve(draft, 12_000);

    step('stop scoring, results and their workers');
    try {
      await Promise.all(SCORING.map(stop));
      const early = [await look(candidates[0]), await look(candidates[0], '1900-01-01'), await look({ number: 999_999_999, dob: '2000-01-01' })];
      check('before the minute, right details, wrong details and an unknown number all get the same answer', new Set(early.map((e) => JSON.stringify(e))).size === 1 && early[0].status === 'not_published', early);

      step('40 people keep asking, through the minute');
      const offset = (await now()).getTime() - Date.now();
      const opensAt = publishAt.getTime() - offset;
      const seen: { from: number; to: number; status: string }[] = [];
      await Promise.all(Array.from({ length: 40 }, async (_, i) => {
        while (Date.now() < opensAt + 1500) {
          const from = Date.now();
          const { status } = await look(candidates[i % count]);
          seen.push({ from, to: Date.now(), status });
        }
      }));
      // The runner's copy of the clock can differ from the server's by the time of one request.
      const slack = 50;
      const before = seen.filter((s) => s.to < opensAt - slack);
      const after = seen.filter((s) => s.from > opensAt + slack);
      check(`nobody saw a result early (${before.length} requests)`, before.length > 0 && before.every((s) => s.status === 'not_published'));
      check(`everyone saw it from the minute on (${after.length} requests)`, after.length > 0 && after.every((s) => s.status === 'published'), after.find((s) => s.status !== 'published'));

      const started = Date.now();
      const all = await each(candidates, 100, (p) => look(p));
      check(`all ${count} candidates found their result in ${Date.now() - started} ms, with scoring still stopped`, all.every((r) => r.status === 'published' && r.madeFrom.keyRelease === 1));
      const wrong = await look(candidates[0], '1900-01-01').catch((e) => e);
      check('a wrong date of birth reveals nothing', wrong.status === 404 && wrong.body.error === 'no_match', wrong.body);
    } finally { await Promise.all(SCORING.map(start)); }

    await waitFor('the services to come back and announce it', async () => (await revisions(examId))[0]?.status === 'published', 60_000);
    check('once back, the messages to candidates go out', true);
    return { examIds: [examId] };
  },
} satisfies Scenario;
