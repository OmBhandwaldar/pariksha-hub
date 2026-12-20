# ParikshaHub: build plan

## Context

The Saptagiri State Recruitment Board's exam went wrong last year: double fees, overfilled centres, old photos on admit cards, a revised key applied to two shifts out of three, a results outage, and duplicate or missing SMS. ParikshaHub takes the exam from application to final selection without repeating that.

The submission is judged first on **correctness under failure**, then architecture, problem understanding, tests, judgement and code quality. Deadline: **Sunday 20 December 2026, 5:00 pm IST**. It runs locally, scaled down; no deployment is needed. The folder is empty, so there is no existing code to reuse.

**Core rule:** any step may crash, repeat, arrive late or arrive out of order, and the data must still be correct.

**Target:** Minimum, then Strong, then Outstanding. Each level is finished and tested before the next starts.

---

## 1. Stack

| Choice | Why |
|---|---|
| React + Vite; Node.js + Express + TypeScript; PostgreSQL; Redis | Required by the brief |
| Drizzle with SQL migrations | Closer control than Prisma over row locks, partial unique indexes and bulk inserts |
| RabbitMQ (quorum queues) | We need job queues: acknowledgement, delayed retry, dead-letter, limited in-flight work. Kafka's replay is covered by events kept in Postgres |
| SeaweedFS, pinned version | S3-compatible, open source, one container. MinIO was the first choice, but its public images can no longer be pulled, so a fresh clone would fail |
| nginx | Serves the UI and gives every API one address |
| Zod | One definition for request and event shapes |
| decimal.js | Exact, repeatable rounding in normalisation |
| pdf-lib, qrcode, pngjs | Admit card PDFs, QR codes, generated answer sheets |
| Vitest, fast-check, autocannon | Normal, random-sequence and load tests |
| Docker Compose | One command starts everything |

## 2. Repository layout

One TypeScript package and one image. Each container starts a different entry point, which keeps builds fast.

```
docker-compose.yml  Dockerfile  .env.example  README.md  PLAN.md
src/shared/         outbox, inbox, broker, clock, trace, auth, audit, storage, event schemas
src/services/<name>/  schema.ts  migrations/  domain.ts  api.ts  consumers.ts
src/workers/        one entry point per worker kind
src/simulators/     gateway, sms, whatsapp, hub, department
web/                React UI
scenarios/          runner, fault injection, invariant checker, one file per scenario
tests/              calculation, service API, event handling, random sequences
load/               result lookup load test
docs/               solution.md  openapi.yaml  events.md  operations.md
```

A test fails the build if one service imports another's code. Each service has its own database and database login, so it cannot read another's data.

## 3. Services, workers and simulators

| Service | Owns | Why separate |
|---|---|---|
| Applications | Forms, photos, waivers, duplicate-ID check, login | People can apply while Payments is down |
| Payments | Orders, callbacks, exam and objection fees, refunds | All money rules in one place |
| Allocation | Centres, seats, assignments | One owner of seat counts |
| Admit Cards | Card versions, PDFs | Heavy work that scales alone |
| Scanning & Scoring | Batches, sheets, attendance, review queue, keys, objections, raw marks | Every mark traces to its sheet |
| Results | Normalisation, merit, selection, revisions, approvals | Controls what is published |
| Notifications | SMS, WhatsApp, department alerts | Slow vendors cannot block others |
| Lookup | Read models: card status, QR checks, results | Stays up when the others are down |

**Workers (each scales on its own):** allocation, cards-bulk, cards-urgent, scan, scoring, merit, sms, whatsapp, department-alerts. Each service also runs its own outbox relay.

**Simulators:** payment gateway, SMS vendor, WhatsApp vendor, scanning hub, department. Each has a documented `/faults` endpoint and keeps its own ledger of what really happened, so tests check the outside world and not just our records.

**Data stores:** main Postgres (7 databases), a second Postgres for Lookup only, Redis with persistence, RabbitMQ, SeaweedFS.

## 4. Shared mechanisms

| Mechanism | Design |
|---|---|
| **Event envelope** | `id, type, version, occurredAt, traceId, causationId, aggregateId, aggregateVersion, data` |
| **Outbox** | State, event, job and audit entry are written in one transaction. The relay publishes with broker confirmation. Rows are kept as history |
| **Inbox** | The event ID is saved in the same transaction as its effect. Stale `aggregateVersion` values are ignored |
| **Retries** | 1 s, 10 s, 60 s, 5 min, then a dead-letter queue and a staff alert. Dead letters can be re-sent |
| **Priority** | Separate urgent and bulk queues and workers |
| **Back-pressure** | Limited in-flight messages per worker; SMS rate shared through Redis. If Redis is down, SMS waits |
| **Clock** | Offset in Redis, forward only, never negative. If Redis is down, services keep the last value, so nothing opens early |
| **Tracing** | `x-trace-id` passes through HTTP, events, jobs and logs. `trace <id>` shows the full path |
| **Audit** | Append-only table per service; the service's database user has no permission to update or delete it |
| **Event versions** | New fields are added beside old ones. Consumers convert old to new. An unknown version goes to the dead-letter queue |
| **Access** | Roles plus ownership checks on every request; file links expire in minutes |

## 5. Domain design

### Payments
- Flow: submit form → `ApplicationSubmitted` → one order (none if waived) → `PaymentConfirmed` → application confirmed → eligible for a seat.
- The order is saved **before** the gateway is called.
- Database rules: one open order and one counted success per fee; one refund per payment.
- Callbacks must pass signature, order and amount checks.
- If callback and status query disagree, a verified success from either counts, and Finance sees a flag.
- While an order is unclear we poll its status. A new attempt is allowed only after the gateway confirms failure or expiry.
- A second capture is refunded automatically. Refund retries use the same key.
- A refund for an upheld objection waits until that objection's payment is confirmed.
- Payments have their own deadline. The gateway's payment time decides lateness, and unclear payments are held, not expired.

### Allocation
1. Save a snapshot of the inputs and the seed.
2. Place scribe candidates first, then other accessibility needs, then everyone else.
3. Within each group: all first preferences by application time, then second, then third. Ties use application number.
4. A seeded hash picks the preferred shift; centres fill evenly, with ties by centre code.
5. No seat in any preference: use another district and flag it. No seat anywhere: mark "needs placement". Never overfill.
6. Write everything in one transaction. Every seat is a row; one candidate per seat and one seat per candidate are unique rules.
7. Save a checksum, so a rerun can be compared.

**Seat reduction** is one operation; full cancellation means reducing to zero. Empty seats go first, then the latest applicants move. People without accessibility needs move upstairs in the same centre if a ground-floor seat is needed. Moves keep the same shift where possible. Only people who change centre or shift get a new card.

### Admit cards
- One card per candidate and version, tied to a seat version and a photo version. Both are rechecked before issuing, so an old job cannot issue an outdated card.
- The card shows photo, centre, shift and QR; not the seat number.
- The QR holds a signed random token. The check page shows only valid, replaced, withdrawn or not genuine.
- After a photo change, the old card stays valid until the new one is ready. After a centre cancellation it becomes invalid immediately.

### Scanning and scoring
- The hub sends a list of sheets with checksums, then uploads one sheet at a time. After a break it asks what is missing.
- The image is stored first, then the row and event, so no accepted sheet can be lost.
- Same sheet and content: ignored. Same sheet, different content: human review.
- Unknown roll number, wrong shift, unreadable or corrupt: human review, without blocking the queue.
- A sheet waits for attendance. Present: scored. Absent: flagged, not scored. Late attendance uses the newest recorded time.
- Raw marks are stored as whole quarter-marks. Two marks on one question count as wrong. A dropped question gives everyone +1 and is not a wrong answer.
- One key release covers all three shifts. One score per sheet and key release.
- A re-scoring run is split into chunks with saved progress. A newer key stops the older run, which can then never be published.
- Objections: one per candidate per question, ₹100, inside the objection window.

### Results
- Waits for every sheet: no unreadable, missing or unscored sheets, and all shifts on the final key.
- `normalised = (raw − shift mean) ÷ shift SD × overall SD + overall mean`, population SD, rounded half up to 2 decimals. If shift SD is 0, the result is the overall mean.
- Rank: normalised marks, fewer wrong answers, earlier date of birth, then application number.
- Posts are filled in merit order by each candidate's ranked post preferences. This is our assumption.
- A revision stores its key release, normalisation version, reason and checksum, and is never edited.
- A different person must approve that exact checksum.
- Present candidate with no sheet: blocks publishing until uploaded, corrected, or excluded with two-person approval.
- A failed step leaves the published revision untouched; the run resumes from saved progress.

### Publishing
1. The approved revision is loaded into Lookup early, locked.
2. Lookup confirms its row count and checksum. If the load is incomplete, it stays locked and staff are alerted.
3. Each request checks the clock, so results open for everyone at once, with no job to run late.
4. Messages and department alerts are released only at the minute. Earlier requests all get the same "not published" reply.
5. Result lookup needs application number and date of birth. Only failed attempts are slowed.
6. Redis serves first, with Lookup's Postgres as fallback.

### Notifications
- One delivery per candidate, notification and channel, enforced by the database.
- "Sending" is saved before calling a vendor. If we crash there, we do not resend on that channel; we use the other one.
- Result day at full scale: SMS for the first 20 minutes (at most 1.2 lakh) and WhatsApp for the rest, about 430 a second. The last 10 minutes are for replacing SMS with no receipt.
- If both channels fail, the candidate goes on a helpdesk list.
- Department alerts are signed (HMAC with timestamp), carry an ID and revision number, and retry for days.

## 6. Testing with /tdd

Write one failing test, then just enough code to pass, then repeat.

| Boundary | Catches |
|---|---|
| Calculation functions | Wrong marks, unfair or changing seat order |
| Each service's API | Wrong rules, privacy leaks, double clicks |
| Events and jobs entering a service | Duplicate, late or reordered messages |
| Whole system, via the scenario runner | Killed workers, vendor failures, broken invariants |

- Expected marks are worked out by hand from the formula, never copied from our output.
- Database and broker tests use real Postgres and RabbitMQ.
- Docker setup, UI and documents are checked by running them, not test-first.
- Random sequences cover invariants 2, 3 and 4, including seat reduction: people moved to another centre must equal people who no longer fit.

**Scenario runner:** `run <number|all|hostile> --seed N --scale N`. Each run creates its own exam, injects faults, waits for work to settle, then checks all 10 invariants. It restarts containers through the Docker socket, which is mounted only into the runner.

## 7. Phases

Times are targets. **Documents start at 2:00 pm whatever is unfinished.**

### Phase 0: Base (10:30 to 11:00)
- [ ] Save `PLAN.md`, start git, add `.gitignore`, `.env.example`, Dockerfile and Compose file
- [ ] Migrations, outbox, inbox, retries, dead-letter queue, clock, trace, audit, login
- [ ] Five simulators with fault switches and ledgers
- [ ] Scenario runner skeleton and container kill control

**Done when:** one command starts everything; an event survives a crash between save and publish; a duplicate has one effect.

### Phase 1: Minimum (11:00 to 12:15)

| Scenario | Work | Must prove |
|---|---|---|
| 1 | Applications and Payments | Timeout, two callbacks and one an hour late: gateway ledger shows one charge |
| 2 | Allocation | No overfill, all needs met, identical checksum on rerun; calculation also tried at 9 lakh |
| 4 | Admit cards | Worker killed midway: no gaps, no duplicates |
| 7 | Hub uploads | Broken upload resumes; repeated batch changes nothing |
| 10 | Keys, scoring, normalisation, merit, revision | 3 answers changed and 1 dropped: all shifts re-scored, with a reason per candidate |

Fixes built here: fake callbacks, disagreeing gateway, outdated card jobs, double-marked answers, unknown roll numbers. Unique fake-ID rule goes in from the start.

**Done when:** all five pass twice with the same seed, and a fresh clone starts. Then commit and run a code review.

### Phase 2: Strong (12:15 to 1:15)

| Scenario | Must prove |
|---|---|
| 12 | Opens at the minute; works with Scoring and Results stopped; nothing leaks early |
| 11 | Scoring worker killed: each sheet scored once; newest key wins |
| 13 | SMS drops found through missing receipts; reached by WhatsApp; no duplicates |
| 9 | Upheld objections refunded once, even when events are reordered |
| 3 | Only people who no longer fit move; old cards invalid; one message each |
| 5 | Photo change regenerates one card ahead of the bulk run |
| 16 | Corrupt image set aside, alert raised, queue continues |
| 6, 8 | Status visible during a download rush; review queue blocks only normalisation and publishing |

Also: random sequence tests and a plain UI for candidate, staff, helpdesk, department and QR check.

**Done when:** all pass, and Lookup works with every other service stopped.

### Phase 3: Outstanding and extras (1:15 to 2:00)
1. [ ] Two-person approval and missing-sheet check
2. [ ] 14: corrected revision; department down for a day still gets every alert
3. [ ] 18: merit list deleted, rebuilt from stored events, same checksum
4. [ ] 15: late, out-of-order attendance
5. [ ] 17: old and new event versions side by side
6. [ ] Trace command
7. [ ] Hostile set: gaps 2, 3, 5, 6 and 9 from the gap review, plus killing each container in turn

### Phase 4: Proof and documents (2:00 to 2:45)
- [ ] Load test of result lookups: real numbers and where it starts to struggle
- [ ] README, `solution.md`, `openapi.yaml`, `events.md`, `operations.md`
- [ ] Scenario pass/fail table copied from a real run, including failures
- [ ] Fresh clone on clean volumes; check for secrets and personal data

### Phase 5: Review and submit (2:45 to 4:30)
- [ ] 2:45 to 3:45: code walkthrough; author runs scenarios and changes something by hand
- [ ] 3:45 to 4:15: 3-minute video: architecture, one candidate end to end, then scenario 4 or 11 with a worker killed
- [ ] 4:15 to 4:30: publish the repository, check links in a private window, submit
- [ ] 4:30 to 5:00: spare time. No pushes after the deadline

## 8. If time runs short

Drop in this order: UI polish, 17, 15, trace display, two-person approval, 18, 14.
Never drop: the five Minimum scenarios, invariant checks, documents, fresh-clone check, code walkthrough.
Anything dropped is listed as "not built", never as passing.

## 9. Not building

| Left out | Why |
|---|---|
| Deployment | Waived |
| Full 9 lakh run of everything | Scaled-down is accepted; allocation is tried at full size |
| Kubernetes, polished UI | No benefit here; screens are not judged |
| Reservation quotas | Needed in real life, but the brief gives no rules |
| Correcting tilted or faint scans | Sheets are generated; unreadable ones go to people |
| Impersonation, paper leaks, court orders | Outside the brief |
| Replication and disaster recovery | Not practical on one laptop; covered in `operations.md` |

**Known limits to state openly**
- Exactly-once refunds need the gateway to honour our key.
- If both message channels fail, a person must follow up.
- If no seats are left, we report it and do not overfill.
- A QR check can lag a cancellation briefly; we will measure this.
- The main Postgres and RabbitMQ are single points of failure locally. Work pauses and resumes; Lookup keeps serving.

## 10. Verification

```
docker compose up --build -d                                  # everything, with demo data
docker compose up -d --scale scoring-worker=3                 # more copies of a worker
docker compose kill scoring-worker                            # kill one kind of worker
docker compose run --rm tests                                 # full test suite
docker compose run --rm scenarios run 4 --seed 42             # one scenario
docker compose run --rm scenarios run all --seed 42           # every scenario and invariant
docker compose run --rm load                                  # result lookup load test
```

The build is accepted when, from a fresh clone, the platform starts with one command, every scenario marked as passing really passes with the same seed twice, and all 10 invariants hold after each run.

## 11. Working rules
- Small local commits with clear messages as each piece passes.
- Creating the public GitHub repository or pushing needs the author's go-ahead.
- Decisions and AI use are noted in `docs/solution.md` as we build, not at the end.
- A short explanation accompanies each finished part, so the author can explain and change it.
