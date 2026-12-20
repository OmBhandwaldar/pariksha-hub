import { get } from './client.ts';
import { draftRevision, listApplications, lookUp, makeKey, markAttendance, publish, releaseKey, scoringComplete, seatedExam, uploadSheets } from './helpers.ts';
import type { Scenario } from './types.ts';

export default {
  id: '10',
  title: 'Revised key changes 3 answers and drops 1 question; everyone is re-scored and told why',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(900 * scale);
    const { examId, people } = await seatedExam('Scenario 10', count, { seed, random });
    await markAttendance(examId, people);
    await uploadSheets(examId, people, seed);
    step('score against the provisional key');
    await releaseKey(examId, 'provisional', makeKey(seed));
    await scoringComplete(examId, 1);

    step('release the revised key');
    const next = (c: string) => 'ABCD'['ABCD'.indexOf(c) + 1 & 3]!;
    await releaseKey(examId, 'final', makeKey(seed, { 10: { accept: next }, 20: { accept: next }, 30: { accept: (c) => c + next(c) }, 40: { dropped: true } }), 'Objections upheld on four questions');
    const done = await scoringComplete(examId, 2);
    const releases = await get(`/api/scoring/exams/${examId}/releases`, { as: 'controller' });
    check('every sheet has one mark under each key', releases.every((r: any) => r.scores === count) && done.scored === count, releases);

    const draft = await draftRevision(examId);
    const rows: any[] = await get(`/api/results/revisions/${draft.id}/rows?limit=100000`, { as: 'controller' });
    check('all three shifts are on the revised key', new Set(rows.map((r) => r.score.shift)).size === 3 && rows.length === count && draft.keyRelease === 2);
    const explained = rows.every((r) => r.score.quarters - r.score.previousQuarters === r.score.changes.reduce((n: number, c: any) => n + c.after - c.before, 0)
      && r.score.changes.every((c: any) => [10, 20, 30, 40].includes(c.question) && c.reason));
    check('every change of mark is fully explained by the four questions', explained);
    check('normalised marks match an independent calculation', wrongMarks(rows).length === 0, wrongMarks(rows).slice(0, 3));

    step('publish, then look up a candidate whose marks changed');
    await publish(draft);
    const changed = rows.find((r) => r.score.changes.length > 0);
    const person = (await listApplications(examId)).find((a) => a.id === changed.applicationId);
    const seen = await lookUp(examId, person);
    check('the candidate sees their provisional mark, final mark and the reasons', seen.status === 'published' && seen.provisionalRawMarks !== null && seen.changes.length === changed.score.changes.length && seen.changes.every((c: any) => c.reason), seen);
    return { examIds: [examId] };
  },
} satisfies Scenario;

/** The formula from the brief, written again here in plain arithmetic, so a mistake in the service would show. */
function wrongMarks(rows: any[]) {
  const stats = (list: number[]) => { const mean = list.reduce((a, b) => a + b, 0) / list.length; return { mean, sd: Math.sqrt(list.reduce((s, x) => s + (x - mean) ** 2, 0) / list.length) }; };
  const raw = (r: any) => r.score.quarters / 4;
  const all = stats(rows.map(raw));
  const byShift = new Map([1, 2, 3].map((s) => [s, stats(rows.filter((r) => r.score.shift === s).map(raw))]));
  return rows.filter((r) => { const s = byShift.get(r.score.shift)!; return Math.abs((raw(r) - s.mean) / s.sd * all.sd + all.mean - Number(r.marks)) > 0.0051; });
}
