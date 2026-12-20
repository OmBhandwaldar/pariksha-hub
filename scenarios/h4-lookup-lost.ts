import { each, get, post, waitFor } from './client.ts';
import { candidateToken, cardHistory, cardProgress, cardsInLookup, checkQr, draftRevision, listApplications, lookUp, makeAllCards, makeKey, markAttendance, publish, releaseKey, scoringComplete, seatedExam, seatedList, uploadSheets } from './helpers.ts';
import type { Scenario } from './types.ts';

export default {
  id: 'h4',
  title: 'Lookup loses everything it knows and is rebuilt from the other services\' history',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(300 * scale);
    const { examId, people } = await seatedExam('Scenario h4', count, { seed, random });
    await makeAllCards(examId, count);
    const centre = (await seatedList(examId))[0]!.centre;
    await post(`/api/allocation/exams/${examId}/centres/${centre}/cancel`, { reason: 'Building declared unsafe' }, { as: 'controller' });
    await waitFor('new cards', async () => { const p = await cardProgress(examId); return p.queued === 0 && p.outdated === 0 && p.ready === count; });
    await cardsInLookup(examId, count);
    const seated = await seatedList(examId);
    // Scoring refuses attendance for a shift it has not heard of yet, and says for whom. A centre sends those again.
    await waitFor('all attendance to be accepted', async () => (await markAttendance(examId, seated)).problems.length === 0);
    await uploadSheets(examId, seated, seed);
    await releaseKey(examId, 'provisional', makeKey(seed));
    await scoringComplete(examId, 1);
    await releaseKey(examId, 'final', makeKey(seed, { 12: { dropped: true } }));
    await scoringComplete(examId, 2);
    await publish(await draftRevision(examId));

    const everyone = await listApplications(examId);
    const tokens = await Promise.all(everyone.slice(0, 20).map(candidateToken));
    const cards = await cardHistory(examId);
    /** Everything the public can see: every result, every QR code ever printed, every selection code, and some card pages. */
    const publicView = async () => {
      const results = await each(everyone, 20, (a) => lookUp(examId, a));
      const codes = results.flatMap((r) => (r.selectionCode ? [r.selectionCode as string] : []));
      return {
        results, qr: await each(cards, 20, (c) => checkQr(c.token)),
        selections: await each(codes, 20, async (c) => (await get(`/api/lookup/verify-selection/${c}`)).status),
        pages: await each(tokens, 10, (token, i) => get(`/api/lookup/cards/${everyone[i]!.id}`, { token })),
      };
    };
    const before = await waitFor('the results to open', async () => { const v = await publicView(); return v.results.every((r) => r.status === 'published') && v; });
    check(`before: ${count} results, ${before.qr.filter((s) => s === 'valid').length} valid and ${before.qr.filter((s) => s !== 'valid').length} replaced cards, ${before.selections.length} selections`, before.selections.length > 0 && before.qr.includes('replaced'));

    step('delete it all, then ask the other services to send their history again');
    await post('/api/lookup/rebuild', { examId, deleteFirst: true }, { as: 'controller' });
    const wanted = JSON.stringify(before);
    await waitFor('Lookup to be the same again', async () => JSON.stringify(await publicView()) === wanted);
    check('every result, reason, QR code and selection code is exactly as before', true);
    return { examIds: [examId] };
  },
} satisfies Scenario;
