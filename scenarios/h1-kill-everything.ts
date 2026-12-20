import { get, kill, post, setPatience, sleep, start, waitFor } from './client.ts';
import { addApplicants, addCentres, addPosts, allocationSummary, apply, approve, cardProgress, createExam, makeKey, markAttendance, readiness, releaseKey, revisions, seatedList, uploadSheets } from './helpers.ts';
import type { Scenario } from './types.ts';

const PARTS = [
  'applications', 'payments', 'allocation', 'admitcards', 'scoring', 'results', 'notifications', 'lookup',
  'allocation-worker', 'cards-bulk-worker', 'cards-urgent-worker', 'scan-worker', 'scoring-worker', 'merit-worker', 'sms-worker', 'whatsapp-worker', 'department-worker',
  'postgres', 'postgres-lookup', 'redis', 'rabbitmq', 'storage', 'web',
];
export default {
  id: 'h1',
  title: 'Every component is killed in turn during one whole exam',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(400 * scale);
    const examId = await createExam('Scenario h1');
    await addPosts(examId);
    await addCentres(examId, { centres: 10, districts: 5, seatsPerShift: Math.ceil((count * 1.5) / 30) + 3, random });

    setPatience(90_000);
    const order = PARTS.map((p) => [random(), p] as const).sort((a, b) => a[0] - b[0]).map(([, p]) => p);
    const killed: string[] = [];
    let finished = false;
    const chaos = (async () => {
      for (let i = 0; i < order.length || !finished; i++) {
        const part = order[i % order.length]!;
        await kill(part);
        killed.push(part);
        await sleep(400 + random() * 800);
        await start(part);
        await sleep(1200);
        if (finished && killed.length >= order.length) break;
      }
    })();
    // Handled below; this only stops Node from treating an early failure as unhandled.
    chaos.catch(() => {});

    try {
      step('people apply and pay');
      const payers = [];
      for (let i = 0; i < 20; i++) { const a = await apply(examId, { name: `Payer ${i}` }); if (a.id) payers.push(a); }
      await addApplicants(examId, count, seed, { districts: 5, posts: 6 });
      for (const a of payers) {
        await waitFor('the fee', () => get(`/api/payments/fees/exam_fee/${a.id}`, { token: a.token }), 90_000);
        await waitFor('payment', async () => (await post(`/api/payments/fees/exam_fee/${a.id}/pay`, {}, { token: a.token })).status === 'paid', 90_000, 500);
      }
      const everyone = count + payers.length;
      await waitFor('Allocation to know everyone', async () => Object.values((await allocationSummary(examId)).candidates as Record<string, number>).reduce((a, b) => a + b, 0) === everyone, 120_000, 500);
      step('seats and admit cards');
      await post(`/api/allocation/exams/${examId}/runs`, { seed }, { as: 'controller' });
      await waitFor('seats', async () => (await allocationSummary(examId)).candidates.seated === everyone, 120_000, 500);
      await waitFor('Admit Cards to know them', async () => (await cardProgress(examId)).seated === everyone, 120_000, 500);
      await post(`/api/admitcards/exams/${examId}/start`, {}, { as: 'controller' });
      step('answer sheets and scoring');
      await waitFor('Scoring to know them', async () => (await readiness(examId)).seated === everyone, 120_000, 500);
      const people = await seatedList(examId);
      await markAttendance(examId, people);
      await waitFor('every sheet to be uploaded', async () => (await uploadSheets(examId, people, seed)).stillMissing === 0, 120_000, 500);
      await releaseKey(examId, 'final', makeKey(seed));
      await waitFor('scoring', async () => (await readiness(examId)).release?.status === 'complete', 180_000, 500);
      step('publish');
      const draft = await waitFor('a draft', async () => (await revisions(examId)).find((r) => r.status === 'draft' && r.candidates === everyone), 180_000, 500);
      await approve(draft, 5000);
      await waitFor('publication', async () => (await revisions(examId)).find((r) => r.id === draft.id)?.status === 'published', 120_000, 500);
      const cards = await waitFor('cards', async () => { const p = await cardProgress(examId); return p.queued === 0 && p.ready === everyone && p; }, 180_000, 500);
      check('everyone has one card', cards.replaced === 0 && cards.withoutCard === 0, cards);
      check('every sheet is scored once', (await readiness(examId)).scored === everyone);
    } finally {
      finished = true;
      await chaos;
      await Promise.all(PARTS.map(start));
      await waitFor('everything to settle', async () => (await Promise.all(PARTS.slice(0, 8).map((s) => get(`/api/${s}/health`)))).every((x) => x.ok), 60_000);
      setPatience(20_000);
    }
    check(`all ${new Set(killed).size} components were killed during the run (${killed.length} kills)`, new Set(killed).size === PARTS.length, killed);
    return { examIds: [examId] };
  },
} satisfies Scenario;
