import { each, post, waitFor } from './client.ts';
import { addApplicants, addCentres, allocateSeats, cardHistory, cardProgress, cardsInLookup, checkQr, createExam, everyoneTold, makeAllCards, seatedList, vendorLedgers } from './helpers.ts';
import type { Scenario } from './types.ts';

export default {
  id: '3',
  title: 'A centre with about 900 candidates cancels: only they move, get new cards and hear once',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(2700 * scale);
    const examId = await createExam('Scenario 3');
    await addCentres(examId, { centres: 6, districts: 3, seatsPerShift: Math.ceil((count * 1.9) / 18), random });
    await addApplicants(examId, count, seed, { districts: 3 });
    await allocateSeats(examId, seed);
    await makeAllCards(examId, count);
    await cardsInLookup(examId, count);
    const before = new Map((await seatedList(examId)).map((s) => [s.applicationId, s]));
    const sizes = new Map<string, number>();
    for (const s of before.values()) sizes.set(s.centre, (sizes.get(s.centre) ?? 0) + 1);
    const [centre, size] = [...sizes].sort((a, b) => b[1] - a[1])[0]!;
    const oldCards = (await cardHistory(examId)).filter((c) => before.get(c.applicationId)!.centre === centre);
    const sentBefore = await vendorLedgers();

    step(`${centre} cancels with ${size} candidates`);
    const result = await post(`/api/allocation/exams/${examId}/centres/${centre}/cancel`, { reason: 'Building declared unsafe' }, { as: 'controller' });
    check('everyone from that centre has a new seat', result.moved === size && result.needPlacement === 0, result);
    const after = new Map((await seatedList(examId)).map((s) => [s.applicationId, s]));
    const changed = [...before.values()].filter((b) => { const a = after.get(b.applicationId); return a?.centre !== b.centre || a?.shift !== b.shift; });
    check('nobody else was moved', changed.length === size && changed.every((c) => c.centre === centre), { changed: changed.length });
    await waitFor('old cards to show as invalid', async () => (await each(oldCards, 20, (c) => checkQr(c.token))).every((s) => s !== 'valid'));
    check(`all ${oldCards.length} old QR codes show as invalid`, true);

    const cards = await waitFor('new cards', async () => { const p = await cardProgress(examId); return p.queued === 0 && p.outdated === 0 && p.ready === count && p; }, 120_000);
    check('only they got a new card', cards.replaced === size, cards);
    const newest = (await cardHistory(examId)).filter((c) => c.version === 2);
    await waitFor('new cards to show as valid', async () => (await each(newest.slice(0, 100), 20, (c) => checkQr(c.token))).every((s) => s === 'valid'));
    check('the new QR codes are valid', newest.length === size);

    step('wait for every message, including any the SMS vendor lost');
    const progress = await everyoneTold(examId, 'seat_changed', size);
    check('each of them was told once', progress.told.filter((t: any) => t.kind === 'seat_changed').reduce((n: number, t: any) => n + t.people, 0) === size, progress);
    const sentAfter = await vendorLedgers();
    const sms = sentAfter.sms.messages.length - sentBefore.sms.messages.length;
    const lost = progress.tries.find((t: any) => t.kind === 'seat_changed' && t.channel === 'sms' && t.status === 'no_receipt')?.messages ?? 0;
    check('one SMS each, and WhatsApp only for those the SMS never reached', sms === size && sentAfter.whatsapp.messages.length - sentBefore.whatsapp.messages.length === lost && sentAfter.sms.requests === sentAfter.sms.messages.length, { sms, lost });
    return { examIds: [examId] };
  },
} satisfies Scenario;
