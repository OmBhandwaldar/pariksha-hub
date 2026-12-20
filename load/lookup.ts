import { randomInt, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import autocannon from 'autocannon';
import { databaseFor } from '../src/shared/db.ts';

/**
 * How many result lookups can we answer, and where does it start to struggle?
 *
 * The rows go straight into Lookup's own database, because only the read side is being measured. That
 * lets the tables and indexes be as large as in the real exam. Requests take the same path as a
 * candidate's: nginx, Lookup, Redis, then Postgres. Everything added here is removed at the end.
 */
const { values: args } = parseArgs({ options: {
  candidates: { type: 'string', default: '900000' }, seconds: { type: 'string', default: '5' },
  connections: { type: 'string', default: '10,50,100,200,400,800' }, label: { type: 'string', default: '' },
} });
const people = Number(args.candidates);
const url = process.env.BASE_URL ?? 'http://localhost:8080';
const { pool } = databaseFor('lookup');
const examId = randomUUID();
const revisionId = randomUUID();
const laterExam = randomUUID();
const FIRST = 800_000_000;
const dobOf = (i: number) => new Date(Date.UTC(1980, 0, 1 + (i % 7000))).toISOString().slice(0, 10);

async function addResults() {
  await pool.query(`insert into result_people (application_id, exam_id, number, dob)
    select $1 || ':' || i, $1, $2 + i, to_char(date '1980-01-01' + (i % 7000)::int, 'YYYY-MM-DD') from generate_series(0, $3 - 1) i`, [examId, FIRST, people]);
  await pool.query(`insert into result_rows (revision_id, application_id, rank, marks, post, post_title, department, score)
    select $1, $2 || ':' || i, i + 1, '61.25', null, null, null, jsonb_build_object('sheetKey', 'load/' || i, 'shift', 1 + i % 3, 'quarters', 240, 'correct', 64, 'wrong', 16, 'blank', 20, 'dropped', 0, 'previousQuarters', 236,
      'changes', jsonb_build_array(jsonb_build_object('question', 17, 'answer', 2, 'before', -1, 'after', 4, 'reason', 'Answer corrected'))) from generate_series(0, $3 - 1) i`, [revisionId, examId, people]);
  for (const [exam, id, at] of [[examId, revisionId, new Date(0)], [laterExam, randomUUID(), new Date('2100-01-01')]] as const)
    await pool.query(`insert into result_revisions (revision_id, exam_id, number, publish_at, reason, count, key_release, normalisation_version, parameters, state) values ($1, $2, 1, $3, 'Load test', $4, 1, 1, '{}', 'loaded')`, [id, exam, at, people]);
  await pool.query('analyze result_people');
  await pool.query('analyze result_rows');
}
async function removeResults() {
  await pool.query('delete from result_revisions where exam_id = any($1)', [[examId, laterExam]]);
  await pool.query('delete from result_rows where revision_id = $1', [revisionId]);
  await pool.query('delete from result_people where exam_id = $1', [examId]);
}

/** `pick` chooses the candidate for each request. */
async function measure(name: string, connections: number, exam: string, pick: () => number) {
  const cpu = process.cpuUsage();
  const started = performance.now();
  const r = await autocannon({
    url: `${url}/api/lookup/results/lookup`, method: 'POST', headers: { 'content-type': 'application/json' }, connections, duration: Number(args.seconds), timeout: 10,
    requests: [{ setupRequest: (request) => { const i = pick(); return { ...request, body: JSON.stringify({ examId: exam, applicationNo: `SRB${FIRST + i}`, dob: dobOf(i) }) }; } }],
  });
  const used = process.cpuUsage(cpu);
  const busy = Math.round((used.user + used.system) / 10 / (performance.now() - started));
  console.log(`| ${name} | ${connections} | ${Math.round(r.requests.average).toLocaleString('en-IN')} | ${r.latency.p50} | ${r.latency.p97_5} | ${r.latency.p99} | ${r.errors + r.non2xx} | ${busy}% |`);
}

try {
  const t = performance.now();
  await addResults();
  console.log(`${args.label ? `${args.label}. ` : ''}${people.toLocaleString('en-IN')} results in Lookup's database (added in ${Math.round((performance.now() - t) / 1000)} s)\n`);
  console.log('| Who is asking | Connections | Answers a second | 50% within (ms) | 97.5% within (ms) | 99% within (ms) | Errors | Load generator CPU |');
  console.log('|---|---|---|---|---|---|---|---|');
  await measure('(warm-up)', 20, examId, () => randomInt(people));
  // Nearly every candidate is new, so nearly every answer has to come from Postgres: the worst case.
  for (const c of args.connections!.split(',').map(Number)) await measure('Each person for the first time', c, examId, () => randomInt(people));
  await measure('The same 2,000 people again', 200, examId, () => randomInt(Math.min(2000, people)));
  await measure('Everyone refreshing before the minute', 200, laterExam, () => randomInt(people));
} finally {
  await removeResults();
  await pool.end();
}
