/**
 * Runs scenarios against the live system:  run <id|all|hostile|id,id> [--seed N] [--scale N]
 * Follows one request through every service:     trace <trace id>
 * Each one injects its faults, waits for the work to settle, then every invariant is checked.
 */
import { parseArgs } from 'node:util';
import { get, resetFaults, waitFor } from './client.ts';
import { seededRandom, type Scenario } from './types.ts';
import smoke from './s00-smoke.ts';
import payment from './s01-payment.ts';
import allocation from './s02-allocation.ts';
import centreCancelled from './s03-centre-cancelled.ts';
import cardsCrash from './s04-cards-crash.ts';
import photo from './s05-photo.ts';
import downloads from './s06-downloads.ts';
import uploads from './s07-uploads.ts';
import review from './s08-review.ts';
import objections from './s09-objections.ts';
import revisedKey from './s10-revised-key.ts';
import scoringCrash from './s11-scoring-crash.ts';
import resultMinute from './s12-result-minute.ts';
import messages from './s13-messages.ts';
import correction from './s14-correction.ts';
import attendance from './s15-attendance.ts';
import corrupt from './s16-corrupt.ts';
import versions from './s17-versions.ts';
import rebuild from './s18-rebuild.ts';
import killEverything from './h1-kill-everything.ts';
import everythingChanges from './h2-everything-changes.ts';
import lateChange from './h3-late-change.ts';
import lookupLost from './h4-lookup-lost.ts';
import { printTrace, SERVICES, trace } from './trace.ts';
import { checkInvariants } from './invariants.ts';

const SCENARIOS: Scenario[] = [smoke, payment, allocation, centreCancelled, cardsCrash, photo, downloads, uploads, review, objections, revisedKey, scoringCrash, resultMinute, messages, correction, attendance, corrupt, versions, rebuild];
/** Failures the brief does not list. Run with: run hostile */
const HOSTILE: Scenario[] = [killEverything, everythingChanges, lateChange, lookupLost];

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { seed: { type: 'string', default: '42' }, scale: { type: 'string', default: '1' } },
});
if (positionals[0] === 'trace') {
  printTrace(await trace(positionals[1] ?? ''));
  process.exit(0);
}
const wanted = (positionals[0] === 'run' ? positionals[1] : positionals[0]) ?? 'all';
const chosen = wanted === 'all' ? SCENARIOS : wanted === 'hostile' ? HOSTILE : [...SCENARIOS, ...HOSTILE].filter((s) => wanted.split(',').includes(s.id));
if (chosen.length === 0) {
  console.error(`No scenario "${wanted}". Available:\n${[...SCENARIOS, ...HOSTILE].map((s) => `  ${s.id}  ${s.title}`).join('\n')}`);
  process.exit(2);
}

const seed = Number(values.seed);
const results: { scenario: Scenario; ok: boolean; seconds: number }[] = [];
for (const scenario of chosen) {
  console.log(`\n=== ${scenario.id}. ${scenario.title} (seed ${seed})`);
  let failures = 0;
  const started = Date.now();
  const check = (text: string, ok: boolean, detail?: unknown) => {
    if (!ok) failures++;
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${text}${!ok && detail !== undefined ? `\n        ${JSON.stringify(detail).slice(0, 600)}` : ''}`);
  };
  try {
    await resetFaults();
    const { examIds } = await scenario.run({ seed, scale: Number(values.scale), random: seededRandom(seed), step: (t) => console.log(`  ..    ${t}`), check });
    // A scenario may have stopped services and only just started them again.
    await waitFor('every service to be up again', async () => (await Promise.all(SERVICES.map((name) => get(`/api/${name}/health`)))).every((h) => h.ok), 90_000);
    for (const examId of examIds) await checkInvariants(examId, check);
  } catch (error) {
    failures++;
    console.log(`  FAIL  stopped early: ${error instanceof Error ? error.message : error}`);
  } finally { await resetFaults().catch(() => {}); }
  results.push({ scenario, ok: failures === 0, seconds: (Date.now() - started) / 1000 });
}

console.log('\n=== Summary');
for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.scenario.id.padEnd(4)} ${r.seconds.toFixed(1).padStart(6)}s  ${r.scenario.title}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
