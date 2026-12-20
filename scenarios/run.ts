/**
 * Runs scenarios against the live system:  run <id|all|id,id> [--seed N] [--scale N]
 * Each one injects its faults, waits for the work to settle, then every invariant is checked.
 */
import { parseArgs } from 'node:util';
import { resetFaults } from './client.ts';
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
import corrupt from './s16-corrupt.ts';
import { checkInvariants } from './invariants.ts';

const SCENARIOS: Scenario[] = [smoke, payment, allocation, centreCancelled, cardsCrash, photo, downloads, uploads, review, objections, revisedKey, scoringCrash, resultMinute, messages, corrupt];

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { seed: { type: 'string', default: '42' }, scale: { type: 'string', default: '1' } },
});
const wanted = (positionals[0] === 'run' ? positionals[1] : positionals[0]) ?? 'all';
const chosen = wanted === 'all' ? SCENARIOS : SCENARIOS.filter((s) => wanted.split(',').includes(s.id));
if (chosen.length === 0) {
  console.error(`No scenario "${wanted}". Available:\n${SCENARIOS.map((s) => `  ${s.id}  ${s.title}`).join('\n')}`);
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
