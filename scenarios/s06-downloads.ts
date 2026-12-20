import { ApiError, download, each, get, post, waitFor } from './client.ts';
import { addApplicants, addCentres, allocateSeats, candidateToken, cardProgress, createExam, listApplications } from './helpers.ts';
import type { Scenario } from './types.ts';

export default {
  id: '6',
  title: 'Thousands ask for admit cards while they are still being made',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(2500 * scale);
    const examId = await createExam('Scenario 6');
    await addCentres(examId, { centres: 10, districts: 5, seatsPerShift: Math.ceil((count * 1.2) / 30), random });
    await addApplicants(examId, count, seed, { districts: 5 });
    await allocateSeats(examId, seed);
    await waitFor('seats to reach Admit Cards', async () => (await cardProgress(examId)).seated === count, 120_000);
    const people = await listApplications(examId);
    step(`${count} candidates log in`);
    const tokens = await each(people, 50, candidateToken);

    await post(`/api/admitcards/exams/${examId}/start`, {}, { as: 'controller' });
    await waitFor('the first cards', async () => (await cardProgress(examId)).ready >= 100, 60_000, 50);
    step('all of them ask at once');
    const failures: string[] = [];
    const seen: Record<string, number> = {};
    const times: number[] = [];
    const links: string[] = [];
    await each(people, 200, async (p, i) => {
      const at = Date.now();
      try {
        const { status } = await get(`/api/lookup/cards/${p.id}`, { token: tokens[i]! });
        seen[status] = (seen[status] ?? 0) + 1;
        if (status === 'ready') links.push((await get(`/api/lookup/cards/${p.id}/download`, { token: tokens[i]! })).url);
        else await get(`/api/lookup/cards/${p.id}/download`, { token: tokens[i]! }).catch((e) => { if (!(e instanceof ApiError && e.status === 409)) throw e; });
      } catch (error) { failures.push(String(error)); }
      times.push(Date.now() - at);
    });
    const { queued } = await cardProgress(examId);
    times.sort((a, b) => a - b);
    check('nothing failed', failures.length === 0, failures.slice(0, 3));
    check(`generation was still running (${queued} to go), and each person saw where theirs was`, queued > 0 && Object.keys(seen).every((s) => ['ready', 'being_made', 'waiting'].includes(s)) && (seen.being_made ?? 0) > 0 && links.length > 0, seen);
    check(`answers stayed quick: half within ${times[times.length >> 1]} ms, 99% within ${times[Math.floor(times.length * 0.99)]} ms`, times[Math.floor(times.length * 0.99)]! < 5000);
    const files = await each(links.slice(0, 50), 10, download);
    check('the links give real PDF files', files.every((f) => f.status === 200 && f.body.subarray(0, 5).toString() === '%PDF-'));
    const unsigned = await download(links[0]!.split('?')[0]!);
    check('a link without its signature is refused', unsigned.status === 403, unsigned.status);
    await waitFor('the bulk run', async () => { const p = await cardProgress(examId); return p.queued === 0 && p.ready === count; }, 300_000);
    return { examIds: [examId] };
  },
} satisfies Scenario;
