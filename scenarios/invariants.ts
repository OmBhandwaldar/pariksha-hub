import { get } from './client.ts';
import { allocationSummary, cardProgress, listApplications } from './helpers.ts';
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
}
