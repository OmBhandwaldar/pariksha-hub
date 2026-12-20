import { get } from './client.ts';
import { allocationSummary, cardProgress, listApplications, readiness, revisions } from './helpers.ts';
import type { ScenarioContext } from './types.ts';

/** Checked after every scenario, for every exam it touched. Money is checked against the gateway's own ledger. */
export async function checkInvariants(examId: string, check: ScenarioContext['check']) {
  const applications = new Set((await listApplications(examId)).map((a) => a.id));

  const ledger = await get('/sim/gateway/ledger');
  const refundsByOrder = new Map<string, number>();
  for (const r of ledger.refunds) refundsByOrder.set(r.orderId, (refundsByOrder.get(r.orderId) ?? 0) + 1);
  const feesKept = new Map<string, number>();
  let refundedTwice = 0;
  for (const c of ledger.captures.filter((c: any) => applications.has(c.payer))) {
    const refunds = refundsByOrder.get(c.orderId) ?? 0;
    if (refunds > 1) refundedTwice++;
    if (c.amountPaise === 50_000) feesKept.set(c.payer, (feesKept.get(c.payer) ?? 0) + 1 - refunds);
  }
  check('Invariant 1: nobody paid the exam fee twice, and nothing was refunded twice', [...feesKept.values()].every((n) => n <= 1) && refundedTwice === 0);

  const seats = await allocationSummary(examId);
  if (seats.rooms.length === 0) return;
  const overfull = seats.rooms.filter((r: any) => Number(r.candidates) > Number(r.seats));
  check('Invariant 2: no centre and shift has more candidates than seats', overfull.length === 0, overfull);
  const seated = seats.rooms.reduce((n: number, r: any) => n + Number(r.candidates), 0);
  check('Invariant 3: each seated candidate holds exactly one seat, and every need is met', seated === (seats.candidates.seated ?? 0) && seats.needsNotMet === 0, { seated, candidates: seats.candidates, needsNotMet: seats.needsNotMet });

  const cards = await cardProgress(examId);
  if (cards.ready > 0) check('Invariant 8: no current card shows an old seat or photo', cards.outdated === 0, cards);

  const sheets = await readiness(examId);
  if (sheets.uploaded > 0 && sheets.release) {
    check('Invariant 4: every accepted sheet is scored once, and every sheet is accounted for', sheets.release.status !== 'complete' || (sheets.scored === sheets.accepted && sheets.unread === 0), sheets);
  }
  const published = (await revisions(examId)).filter((r) => r.status === 'published');
  if (published.length) {
    const numbers = published.map((r) => r.number).sort((a, b) => a - b);
    check('Invariants 6 and 7: published revisions are numbered, explained and approved by a second person', numbers.every((n, i) => n === i + 1) && published.every((r) => r.reason && r.approvedBy && r.approvedBy !== r.proposedBy), published);
    const [row] = await get(`/api/results/revisions/${published[0].id}/rows?limit=1`, { as: 'controller' });
    const sheet = await get(`/api/scoring/exams/${examId}/sheets/${row.applicationId}`, { as: 'controller' });
    const mark = sheet.marks.find((m: any) => m.release === published[0].keyRelease);
    check('Invariant 5: a mark traces to its sheet image, key release and normalisation version', sheet.imageUrl.includes(row.score.sheetKey) && mark?.quarters === row.score.quarters && published[0].normalisationVersion > 0, { sheet, row });
  }
}
