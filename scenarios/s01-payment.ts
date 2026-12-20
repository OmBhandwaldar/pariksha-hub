import { advanceClock, get, post, setFaults, waitFor } from './client.ts';
import { apply, createExam } from './helpers.ts';
import type { Scenario } from './types.ts';

const HOUR = 3_600_000;
export default {
  id: '1',
  title: 'Gateway times out, then sends the success callback twice, one an hour late',
  async run({ step, check }) {
    const examId = await createExam('Scenario 1');
    const a = await apply(examId);
    const fee = () => get(`/api/payments/fees/exam_fee/${a.id}`, { token: a.token });
    await waitFor('the fee to be due', fee);

    step('gateway takes the money but never answers; status query is unavailable too');
    await setFaults('gateway', { chargeTimesOut: true, callbackDelaysMs: [1500, HOUR], statusSays: 'unavailable' });
    const answer = await post(`/api/payments/fees/exam_fee/${a.id}/pay`, {}, { token: a.token });
    check('applicant is told the payment is being checked', answer.status === 'checking', answer);

    step('applicant clicks pay 20 more times while waiting');
    await Promise.all(Array.from({ length: 20 }, () => post(`/api/payments/fees/exam_fee/${a.id}/pay`, {}, { token: a.token })));
    await waitFor('the first callback', async () => (await fee()).status === 'paid');

    step('an hour passes and the second callback arrives');
    await advanceClock(HOUR);
    const ledger = await waitFor('the late callback', async () => {
      const l = await get(`/sim/gateway/ledger?payer=${a.id}`);
      return l.callbacksWaiting === 0 && l;
    });
    check('the gateway took the money exactly once', ledger.captures.length === 1 && ledger.captures[0].amountPaise === 50_000, ledger);
    check('nothing was refunded', ledger.refunds.length === 0, ledger.refunds);
    const application = await waitFor('the application to be confirmed', async () => {
      const found = await get(`/api/applications/applications/${a.id}`, { token: a.token });
      return found.status === 'confirmed' && found;
    });
    check('the application is confirmed', application.status === 'confirmed');
    check('one payment attempt is on record', (await fee()).attempts.length === 1);
    return { examIds: [examId] };
  },
} satisfies Scenario;
