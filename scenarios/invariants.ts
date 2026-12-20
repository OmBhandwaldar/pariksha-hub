import { ApiError, each, get } from './client.ts';
import { allocationSummary, candidateToken, cardHistory, cardProgress, checkQr, everyoneTold, listApplications, readiness, revisions, vendorLedgers } from './helpers.ts';
import type { ScenarioContext } from './types.ts';

/** Checked after every scenario, for every exam it touched. Money is checked against the gateway's own ledger. */
export async function checkInvariants(examId: string, check: ScenarioContext['check']) {
  const people = await listApplications(examId);
  const applications = new Set(people.map((a) => a.id));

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

  const objections: any[] = await get(`/api/scoring/exams/${examId}/objections`, { as: 'controller' });
  if (objections.some((o) => o.decision)) {
    const upheld = objections.filter((o) => o.decision === 'upheld').reduce((n, o) => n + o.paid, 0);
    const returned = ledger.captures.filter((c: any) => applications.has(c.payer) && c.amountPaise === 10_000 && refundsByOrder.has(c.orderId)).length;
    check('Invariant 1: every upheld objection was refunded exactly once, and no other', returned === upheld, { upheld, returned });
  }
  if (people.length > 1) await checkPrivacy(examId, people, check);

  const seats = await allocationSummary(examId);
  if (seats.rooms.length === 0) return;
  const overfull = seats.rooms.filter((r: any) => Number(r.candidates) > Number(r.seats));
  check('Invariant 2: no centre and shift has more candidates than seats', overfull.length === 0, overfull);
  const seated = seats.rooms.reduce((n: number, r: any) => n + Number(r.candidates), 0);
  check('Invariant 3: each seated candidate holds exactly one seat, and every need is met', seated === (seats.candidates.seated ?? 0) && seats.needsNotMet === 0, { seated, candidates: seats.candidates, needsNotMet: seats.needsNotMet });

  const cards = await cardProgress(examId);
  if (cards.ready > 0) {
    check('Invariant 8: no current card shows an old seat or photo', cards.outdated === 0, cards);
    const all = await cardHistory(examId);
    const old = all.filter((c) => c.status === 'replaced').slice(0, 300);
    const answers = await each(old, 20, (c) => checkQr(c.token));
    const current = await each(all.filter((c) => c.status === 'ready').slice(0, 50), 20, (c) => checkQr(c.token));
    check(`Invariant 8: the QR code of every replaced card says so (${old.length} checked)`, answers.every((a) => a === 'replaced' || a === 'withdrawn') && current.every((a) => a === 'valid'), { answers: answers.filter((a) => a === 'valid').length, current });
  }

  const sheets = await readiness(examId);
  if (sheets.uploaded > 0 && sheets.release) {
    check('Invariant 4: every accepted sheet is scored once, and every sheet is accounted for', sheets.release.status !== 'complete' || (sheets.scored === sheets.accepted && sheets.unread === 0), sheets);
  }
  const all = await revisions(examId);
  const published = all.filter((r) => r.status === 'published');
  if (published.length) {
    // An approved revision that was held back keeps its number, so no number is ever missing or used twice.
    const numbers = all.filter((r) => r.number !== null).map((r) => r.number).sort((a, b) => a - b);
    check('Invariants 6 and 7: published revisions are numbered, explained and approved by a second person', numbers.every((n, i) => n === i + 1) && published.every((r) => r.number !== null) && published.every((r) => r.reason && r.approvedBy && r.approvedBy !== r.proposedBy), all);
    const [row] = await get(`/api/results/revisions/${published[0].id}/rows?limit=1`, { as: 'controller' });
    const sheet = await get(`/api/scoring/exams/${examId}/sheets/${row.applicationId}`, { as: 'controller' });
    const mark = sheet.marks.find((m: any) => m.release === published[0].keyRelease);
    check('Invariant 5: a mark traces to its sheet image, key release and normalisation version', sheet.imageUrl.includes(row.score.sheetKey) && mark?.quarters === row.score.quarters && published[0].normalisationVersion > 0, { sheet, row });

    const confirmed = people.filter((p) => p.status === 'confirmed').length;
    const { told } = await everyoneTold(examId, 'result', confirmed);
    const ledgers = await vendorLedgers();
    const once = Object.values(ledgers).every((l: any) => l.requests === l.messages.length);
    check('Invariant 9: everyone was told their result, and no message was sent twice on a channel', once && told.filter((t: any) => t.kind === 'result').reduce((n: number, t: any) => n + t.people, 0) === confirmed, told);
  }
}

/** One candidate, properly logged in, tries to reach everything that belongs to another. */
async function checkPrivacy(examId: string, people: any[], check: ScenarioContext['check']) {
  const [me, other] = people;
  const token = await candidateToken(me);
  const paths = [
    `/api/applications/applications/${other.id}`, `/api/payments/fees/exam_fee/${other.id}`, `/api/allocation/applications/${other.id}/seat`,
    `/api/lookup/cards/${other.id}`, `/api/lookup/cards/${other.id}/download`, `/api/notifications/applications/${other.id}/notifications`,
    `/api/scoring/exams/${examId}/sheets/${other.id}`, `/api/applications/exams/${examId}/applications`, `/api/allocation/exams/${examId}/seated`,
  ];
  const answers = await Promise.all(paths.map((path) => get(path, { token }).then(() => 200, (e) => (e instanceof ApiError ? e.status : 0))));
  check('Invariant 10: a candidate cannot reach another candidate\'s details, card, sheet or messages', answers.every((a) => a === 403 || a === 404), { paths, answers });
}
