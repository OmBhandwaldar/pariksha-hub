/** Fills a new system with demo data, through the same public API everyone uses. Runs once; later starts find it already there. */
import { call, get, now, post, advanceClock, waitFor } from './client.ts';
import { addApplicants, addCentres, addPosts, allocateSeats, apply, candidateToken, draftRevision, listApplications, makeAllCards, makeKey, markAttendance, publish, readiness, releaseKey, revisions, scoringComplete, seatedList, uploadSheets } from './helpers.ts';
import { seededRandom } from './types.ts';

const SEED = 2026;
const PEOPLE = 300;
const DAY = 86_400_000;
const FINISHED = 'Demo: Recruitment Exam 2026 (results out)';
const OPEN = 'Demo: Recruitment Exam 2027 (applications open)';

const SERVICES = ['applications', 'payments', 'allocation', 'admitcards', 'scoring', 'results', 'notifications', 'lookup'];
await Promise.all([...SERVICES.map((s) => `/api/${s}/health`), '/sim/gateway/health', '/sim/hub/health'].map((path) => waitFor(path, () => get(path), 120_000, 500)));
const exams: { id: string; name: string }[] = await get('/api/applications/exams');
const create = async (name: string, days: number) => (await post('/api/applications/exams', {
  name, applyBy: new Date((await now()).getTime() + days * DAY), payBy: new Date((await now()).getTime() + (days + 2) * DAY),
}, { as: 'controller' })).id as string;

if (!exams.some((e) => e.name === OPEN)) {
  const examId = await create(OPEN, 30);
  await addPosts(examId);
  await addCentres(examId, { centres: 30, districts: 30, seatsPerShift: 20, random: seededRandom(SEED) });
  await apply(examId, { name: 'Asha Demo', idNumber: 'DEMO-OPEN-1' });
}

let finished = exams.find((e) => e.name === FINISHED)?.id;
if (!finished || !(await revisions(finished)).some((r) => r.status === 'published')) {
  finished = await create(FINISHED, 1);
  await addPosts(finished);
  await addCentres(finished, { centres: 10, districts: 5, seatsPerShift: 14, random: seededRandom(SEED) });
  await addApplicants(finished, PEOPLE, SEED, { districts: 5, posts: 6 });
  await allocateSeats(finished, SEED);
  await makeAllCards(finished, PEOPLE);
  await waitFor('seats to reach Scoring', async () => (await readiness(finished!)).seated >= PEOPLE);
  const people = await seatedList(finished);
  await markAttendance(finished, people);
  await uploadSheets(finished, people, SEED);
  await releaseKey(finished, 'provisional', makeKey(SEED), 'Provisional key');
  await scoringComplete(finished, 1);

  const closesAt = new Date((await now()).getTime() + 5 * 60_000);
  await call('PUT', `/api/scoring/exams/${finished}/objection-window`, { closesAt }, { as: 'controller' });
  for (const a of (await listApplications(finished)).slice(0, 5)) {
    const token = await candidateToken(a);
    const { id } = await post(`/api/scoring/exams/${finished}/objections`, { question: 10, claim: 'The next option is also correct' }, { token });
    await waitFor('the objection fee', () => get(`/api/payments/fees/objection/${id}`, { token }));
    await post(`/api/payments/fees/objection/${id}/pay`, {}, { token });
  }
  await advanceClock(closesAt.getTime() - (await now()).getTime() + 1);
  for (const { shift, question } of await get(`/api/scoring/exams/${finished}/objections`, { as: 'expert' })) {
    await post(`/api/scoring/exams/${finished}/objections/decide`, { shift, question, outcome: 'upheld', reason: 'Two options are correct' }, { as: 'expert' });
  }
  await releaseKey(finished, 'final', makeKey(SEED, { 10: { accept: (c) => c + 'ABCD'['ABCD'.indexOf(c) + 1 & 3] }, 40: { dropped: true } }), 'Question 10 accepts two answers; question 40 dropped');
  await scoringComplete(finished, 2);
  await publish(await draftRevision(finished));
}

console.log(`\nDemo data is ready. Open ${process.env.PUBLIC_URL ?? 'http://localhost:8080'}\n\nCandidates you can log in as (${FINISHED}):`);
for (const a of (await listApplications(finished)).slice(0, 5)) console.log(`  SRB${a.number}   date of birth ${a.dob}`);
console.log('\nStaff logins are in README.md.');
