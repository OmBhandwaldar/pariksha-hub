import { advanceClock, call, each, get, now, post, setFaults, waitFor } from './client.ts';
import { candidateToken, listApplications, makeKey, releaseKey, seatedExam } from './helpers.ts';
import type { Scenario } from './types.ts';

export default {
  id: '9',
  title: 'Hundreds of paid objections: upheld ones are refunded exactly once, the rest are not',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(600 * scale);
    const { examId, people } = await seatedExam('Scenario 9', count, { seed, random });
    await releaseKey(examId, 'provisional', makeKey(seed));
    const closesAt = new Date((await now()).getTime() + 3 * 3_600_000);
    await call('PUT', `/api/scoring/exams/${examId}/objection-window`, { closesAt }, { as: 'controller' });

    step(`${count} objections on 4 questions`);
    const questions = [11, 22, 33, 44];
    const wanted = people.map((p, i) => ({ applicationId: p.applicationId, question: questions[i % 4]!, claim: 'Option B is also correct' }));
    const filed: { id: string; applicationId: string; question: number }[] = await post(`/api/scoring/exams/${examId}/demo-objections`, wanted, { as: 'controller' });
    const again = await post(`/api/scoring/exams/${examId}/demo-objections`, wanted, { as: 'controller' });
    check('filing again adds nothing', filed.length === count && again.length === 0);
    const tokens = new Map(await each(await listApplications(examId), 50, async (a) => [a.id, await candidateToken(a)] as const));
    const pay = async (o: (typeof filed)[number]) => {
      const token = tokens.get(o.applicationId)!;
      await waitFor('the objection fee', () => get(`/api/payments/fees/objection/${o.id}`, { token }));
      return Promise.all([1, 2].map(() => post(`/api/payments/fees/objection/${o.id}/pay`, {}, { token })));
    };
    const late = Math.round(count * 0.1);
    step('everyone pays, clicking twice');
    await each(filed.slice(late), 20, pay);
    step(`the gateway goes quiet for the last ${late}: money is taken, but the news comes two hours after the decision`);
    await setFaults('gateway', { chargeTimesOut: true, statusSays: 'pending', callbackDelaysMs: [5 * 3_600_000, 5 * 3_600_000], refundTimesOutOnce: true });
    await each(filed.slice(0, late), 30, pay);

    await advanceClock(closesAt.getTime() - (await now()).getTime() + 1);
    step('the panel upholds two questions and rejects two. Refunds time out the first time');
    const shifts = [1, 2, 3];
    await Promise.all(shifts.flatMap((shift) => questions.map((question, i) => post(`/api/scoring/exams/${examId}/objections/decide`, { shift, question, outcome: i < 2 ? 'upheld' : 'rejected', reason: 'Decided by the expert panel' }, { as: 'expert' }))));
    await advanceClock(2 * 3_600_000 + 60_000);
    const upheld = filed.filter((o) => o.question <= 22).length;
    const summary = await waitFor('every upheld objection to be refunded', async () => {
      const s: any[] = await get(`/api/scoring/exams/${examId}/objections`, { as: 'expert' });
      return s.reduce((n, q) => n + q.refunded, 0) >= upheld && s.reduce((n, q) => n + q.paid, 0) === count && s;
    }, 120_000);
    check('all objections are paid for once and decided', summary.every((q) => q.decision && q.paid === q.filed), summary);

    const mine = new Set(people.map((p) => p.applicationId));
    const ledger = await get('/sim/gateway/ledger');
    const taken = ledger.captures.filter((c: any) => mine.has(c.payer) && c.amountPaise === 10_000);
    const refunded = new Map<string, number>();
    for (const r of ledger.refunds) refunded.set(r.orderId, (refunded.get(r.orderId) ?? 0) + 1);
    const questionOf = new Map(filed.map((o) => [o.applicationId, o.question]));
    check('the gateway took ₹100 once for each', taken.length === count && new Set(taken.map((c: any) => c.payer)).size === count, taken.length);
    check('the gateway returned each upheld fee exactly once, and no rejected one', taken.every((c: any) => (refunded.get(c.orderId) ?? 0) === (questionOf.get(c.payer)! <= 22 ? 1 : 0)));
    return { examIds: [examId] };
  },
} satisfies Scenario;
