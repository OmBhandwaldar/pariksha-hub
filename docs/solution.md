# Solution

- [What must never go wrong](#what-must-never-go-wrong)
- [Requirements we derived](#requirements-we-derived)
- [Where people disagree, and what we decided](#where-people-disagree-and-what-we-decided)
- [Open questions, and our assumptions](#open-questions-and-our-assumptions)
- [Architecture](#architecture)
- [Why these services and workers](#why-these-services-and-workers)
- [What happens when a step fails](#what-happens-when-a-step-fails)
- [Decision records](#decision-records)
- [Which scenarios pass](#which-scenarios-pass)
- [How it is tested](#how-it-is-tested)
- [Known bugs and limits](#known-bugs-and-limits)
- [Where AI was used, and how it was checked](#where-ai-was-used-and-how-it-was-checked)

## What must never go wrong

Every failure of last year has one cause in common: a step ran twice, ran late, or ran for only part of the data, and nothing noticed. So the design starts from the assumption that **every step will crash, repeat, arrive late or arrive out of order**, and makes the database refuse the wrong outcome instead of trusting the code to avoid it.

| Last year | What now makes it impossible |
|---|---|
| Charged twice | One open order per fee, by a unique rule. A second capture is found and refunded |
| More candidates than seats | Every seat is a row; a row holds one person |
| Old photo on the card | A card is tied to a photo version and rechecked when it is issued |
| Key applied to two shifts of three | A key release always covers every shift. A result needs every sheet scored with the same release |
| Site down for three hours | Results are served by one small service with its own database. Nothing else has to be up |
| The same SMS three times, or none | One message per person, purpose and channel, by a unique rule. Missing receipts are noticed |

## Requirements we derived

The brief gives facts, not requirements. These are the ones that shaped the system.

1. **Applying must not depend on paying.** People apply in the last hour. If the gateway is down then, they must still get in.
2. **An unclear payment is its own state.** Neither "paid" nor "failed" is true after a timeout. The candidate sees "checking" and cannot start a second payment.
3. **Fair and repeatable are the same requirement.** An allocation can only be defended if it can be run again and give the same answer. So its inputs, seed and checksum are saved.
4. **Moving people must be minimal.** Losing 20 seats must not move 900 people.
5. **A card is right or it is not valid.** Old cards must fail at the gate as soon as the seat changes, not when the new card is ready.
6. **Every accepted sheet ends in a known state:** scored, waiting, flagged or with a person. "Lost" is not a state, so a count can always prove that nothing is missing.
7. **A person marked present with no sheet stops publication.** Otherwise the first to notice is the candidate.
8. **A published result is a finished document.** It is never edited. A correction is a new one, with a reason.
9. **Publishing is one person's proposal and another person's approval** of exactly one list, identified by its checksum.
10. **"At the exact minute" must not depend on a job running on time.** It is a comparison with the clock on each request.
11. **Silence is a failure.** The SMS vendor gives no error for a lost message, so only a receipt counts as delivered.
12. **Someone must be told** whenever the system gives up on anything: dead letters, held results, unreachable candidates, departments that stay down.

## Where people disagree, and what we decided

**The chairman wants results at the exact minute for everyone; the IT cell has a vendor that sends 100 SMS a second.**
Telling 9 lakh people by SMS takes 2.5 hours, not 30 minutes. We separate the two. The *result* opens for everyone at once. The *message* goes out over both channels: about 14% by SMS (at most 1.2 lakh, about 22 minutes at 90 a second) and the rest by WhatsApp. That leaves time to replace SMS that got no receipt. WhatsApp costs more, so urgent single messages, such as a changed centre, go by SMS first.

**"Nobody misses a message" and "nobody gets it twice".**
If we crash while calling a vendor, we cannot know whether it was sent. Sending again might repeat it; not sending might lose it. We save "sending" *before* the call and never try that channel again. The *other* channel is used instead. The invariant forbids a repeat on the same channel, so this satisfies both.

**"Never wrong" and "exact minute".**
If something changes after approval, correctness wins: the result is held back, nobody sees it, and staff are alerted. A late result is embarrassing; a wrong one had to be withdrawn last year.

**Allocate by application time; meet every accessibility need.**
Accessibility goes first. Few people need ground-floor or scribe seats and few seats qualify. If others took them first, the need could not be met at all. Within each group, application time decides.

**Fair allocation; a centre that cancels three days before.**
A full rerun would be the fairest and would move almost everyone. We move only people who no longer fit, and leave everyone else alone.

**Experts want to revise the key; candidates have paid to object.**
The objection window can be extended but not shortened. An expert decides a question once, after the window closes, for everyone who objected to it. Two people with the same objection cannot get different answers.

**Scoring must not wait for 3,000 unreadable sheets; a result needs every sheet.**
Scoring never waits. Only the normalised ranking waits, because one missing sheet changes its shift's mean, and so everyone's marks. This is where "it must" begins.

**Gateway callback says one thing, status query another.**
A *verified success* from either counts, because it names money that moved. A failure needs a second opinion or 15 minutes of silence. Finance sees every disagreement.

## Open questions, and our assumptions

| Question | What we assumed |
|---|---|
| When does the fee expire? | Payment has its own later deadline. The gateway's time of payment decides, not when we heard. Money that arrives too late is refunded |
| A tie after date of birth? | The lower application number. A rank must not depend on chance |
| Who gets which post? | The brief does not say. We fill posts in merit order, by each candidate's own preference list |
| No seat in any of three districts? | A seat in another district, flagged for staff. If there is none at all, "needs placement". Never a seat that does not exist |
| Which shift? | A seeded hash of the applicant, so nobody can choose or be favoured |
| Two bubbles on one question? | Wrong (−0.25), as on most such exams |
| Is a dropped question "correct"? | It gives +1 and is never a wrong answer in the tie-break |
| Which standard deviation? | Population, since the marks are the whole population. If a shift's is 0, its people get the overall mean |
| What does a candidate see of the provisional result? | The provisional key only. Provisional marks appear later, next to the final ones, with the reason for every change |
| The same sheet with a different image? | A person compares them. The machine never chooses |
| A sheet that never arrives? | One person proposes to publish without it, another approves. If it turns up later it still counts, through a correction |
| What is on the admit card? | Centre and shift, not the seat number. Seats can then be arranged inside a centre without new cards |
| Reserved posts (quotas)? | Not built. Real recruitment needs them, but inventing the rules would be worse than leaving them out |

## Architecture

```mermaid
flowchart LR
  people([Candidates, staff,<br/>guards, departments]) --> web[nginx<br/>one address]
  subgraph write [Services: each owns its database]
    app[Applications]
    pay[Payments]
    alloc[Allocation]
    card[Admit Cards]
    score[Scanning<br/>and Scoring]
    res[Results]
    note[Notifications]
  end
  subgraph read [Read side: own Postgres]
    look[Lookup]
  end
  web --> write
  web --> look
  write <-->|events through outbox and inbox| mq{{RabbitMQ}}
  mq --> look
  mq <--> workers[Workers<br/>allocation · cards bulk · cards urgent<br/>scan · scoring · merit<br/>sms · whatsapp · department]
  workers --> s3[(Object storage<br/>photos, PDFs, sheets)]
  look --> redis[(Redis<br/>result cache, clock, SMS rate)]
  pay <--> gw[[Payment gateway]]
  hub[[Scanning hub]] --> web
  workers --> vendors[[SMS · WhatsApp ·<br/>department servers]]
```

Double-bordered boxes are simulators. A worker uses the same code and database login as the service it belongs to; it is that service's background half, not a new owner of the data.

**One candidate, end to end**

```mermaid
sequenceDiagram
  participant C as Candidate
  participant A as Applications
  participant P as Payments
  participant L as Allocation
  participant D as Admit Cards
  participant S as Scoring
  participant R as Results
  participant K as Lookup
  participant N as Notifications
  C->>A: apply
  A-->>P: ApplicationSubmitted
  C->>P: pay
  P-->>A: PaymentConfirmed
  A-->>L: ApplicationConfirmed
  L-->>D: SeatAssigned
  L-->>K: SeatAssigned
  D-->>K: CardIssued
  C->>K: download card, check QR
  Note over S: sheets uploaded, read, scored
  S-->>R: ScoresRecorded, ScoringCompleted
  Note over R: normalise, rank, second person approves
  R-->>K: RevisionApproved, RevisionRows (locked)
  K-->>R: RevisionLoaded
  Note over K: the minute comes: results open
  R-->>N: ResultPublished
  N->>C: SMS or WhatsApp
```

All solid arrows are requests, all dashed arrows are events. [events.md](events.md) lists every one.

### What every service shares

- **Outbox.** A change and its events are saved in one transaction, then published. The two cannot disagree.
- **Inbox.** A message ID is saved in one transaction with its effect. A repeat has no effect.
- **Versions that only go up**, so late news cannot undo newer news.
- **History is kept.** The outbox is never emptied. It is what Results and Lookup are rebuilt from.
- **An audit log** that the service's own database user has no right to change.

## Why these services and workers

A boundary is worth its cost only if the two sides fail, change or grow differently.

| Service | Owns | Why it is separate |
|---|---|---|
| Applications | Forms, photos, waivers, login | Must accept people while payments are down |
| Payments | Fees, orders, refunds | All money rules in one place, for exam fees and objections alike |
| Allocation | Centres, seats, who sits where | Exactly one owner of every seat count |
| Admit Cards | Card versions and PDFs | Heavy work with its own pace |
| Scanning and Scoring | Sheets, attendance, reviews, keys, objections, raw marks | A mark, its sheet and its key must agree, so they change in one transaction. Splitting scanning from scoring would turn the hardest invariant (4) into a conversation between two services |
| Results | Normalisation, merit, revisions, approval | Decides what is published. Raw marks may change; a published list may not |
| Notifications | Every message and alert | Slow vendors must not slow anyone else |
| Lookup | Copies for reading: results, card status, QR checks | The only service that must survive result day. Own database, no calls to others |

| Worker | Why it scales alone |
|---|---|
| `allocation-worker` | One large calculation at a time, so it must not block the API |
| `cards-bulk-worker`, `cards-urgent-worker` | The same code on separate queues: a changed photo never waits behind 9 lakh cards |
| `scan-worker` | Limited by image reading (CPU) |
| `scoring-worker` | Limited by the database; needed most when a key changes |
| `merit-worker` | One whole exam in memory at a time |
| `sms-worker`, `whatsapp-worker` | Different vendors, speeds and failures |
| `department-worker` | One dead server may take a day of retries |

## What happens when a step fails

The longest chain is: *revised key → re-scoring → normalisation → approval → publication → messages.*

| Step | If it fails |
|---|---|
| Release a key | One transaction: the release and all its jobs exist, or nothing does |
| Re-scoring | A dead worker's jobs go to another copy. Each sheet has one score per release. The old scores stay until the new set is complete |
| A newer key arrives meanwhile | The older release stops and can never be published |
| Completion | Announced with a count and checksum. Results starts only when its own log matches both |
| Normalisation and merit | Done again from the start; the draft appears only when finished |
| Something changes after approval | The revision is held for good, staff are alerted, a new draft is made |
| Loading into Lookup | It stays locked unless the row count and checksum match what was approved |
| Publication | If Lookup is not ready at the minute, it stays closed and staff are alerted |
| Messages | Progress is saved with each group of 1,000 |

At every point **the previously published result stays exactly as it was.**

## Decision records

Each is short: what we chose, why, and what it costs.

1. **RabbitMQ, not Kafka.** We need job queues: acknowledge one job, retry it later, set it aside, limit how many a worker holds. Kafka's main benefit, replay, we already have: events stay in Postgres. *Cost:* a replay is our own code.
2. **Events go through a database outbox.** It is the only simple way to be sure a change and its event both happen or neither does. *Cost:* up to 100 ms extra delay, and the table grows.
3. **The database enforces the invariants,** with unique rules and row locks, not only the code. Two copies of a worker can then be wrong at the same time without harm. *Cost:* more care in each migration.
4. **Lookup has a separate Postgres server.** A read model on the same server would go down with it. *Cost:* one more thing to run.
5. **Results open by comparing the clock,** not by a job at the minute. There is nothing to run late, and every copy opens at once. The list is loaded and checked beforehand. *Cost:* the copies' clocks must agree.
6. **The whole published list is sent in events,** not fetched by Lookup. Lookup never has to ask a service that may be down. *Cost:* large events, sent in groups.
7. **Raw marks are whole quarter-marks; normalisation uses decimals with 40 digits.** Ordinary floating point can round 72.345 either way, and that can change a rank. *Cost:* almost none, because each distinct mark is worked out once. The whole merit list for 9 lakh takes about 7 seconds.
8. **A lock per exam in Scoring:** shared for work on single sheets, exclusive for a key release or completion. It closes a real gap we found, where a sheet accepted *while* a key was being released was never scored. *Cost:* sheets wait a moment during a release.
9. **Seat changes make the old card invalid directly,** from Allocation to Lookup, without waiting for the new card. *Cost:* a moved candidate has no valid card for a short time.
10. **Never send twice on one channel, even after a crash.** See [above](#where-people-disagree-and-what-we-decided). *Cost:* a few extra WhatsApp messages.
11. **Department alerts carry the full list and a revision number** instead of being delivered strictly in order. One lost day does not block later news, and a department can always catch up from the newest. *Cost:* larger messages.
12. **Node runs TypeScript directly, and everything is one image.** No build step, and one build serves 22 containers. *Cost:* each container carries code it does not use.
13. **PostgreSQL through Drizzle, not Prisma.** We depend on row locks, partial unique indexes and bulk updates, and Drizzle lets us write them as they are.
14. **SeaweedFS for files.** S3-compatible and small. MinIO was the first choice, but its images can no longer be pulled publicly.

Other additions: **Zod** (one definition checks requests and events), **decimal.js** (exact marks), **pdf-lib, qrcode, pngjs** (cards and sheets), **pino** (logs with the trace ID), **dockerode** (lets the scenario runner kill containers), **Vitest, fast-check, autocannon** (tests, random sequences, load).

## Which scenarios pass

Run on 20 December 2026 in a **fresh clone** with an uncached build and empty volumes: first with seed 42, then again with seed 7 and extra workers (3 scoring, 3 cards-bulk, 3 scan, 2 SMS).

| # | Scenario | Seed 42 | Seed 7, more workers |
|---|---|---|---|
| 1 | Gateway times out, then sends the success callback twice, one an hour late | Pass | Pass |
| 2 | Allocation: no centre overfilled, every need met, a rerun is identical | Pass | Pass |
| 3 | A centre with about 900 candidates cancels: only they move, get new cards and hear once | Pass ² | Pass ² |
| 4 | Admit cards: a worker is killed halfway; no gaps and no duplicates | Pass | Pass |
| 5 | A new photo during the bulk run: only that card is remade, ahead of the queue | Pass | Pass |
| 6 | Thousands ask for admit cards while they are still being made | Pass | Pass |
| 7 | Uploads: one hub breaks halfway and resumes; another sends the same batch twice | Pass | Pass |
| 8 | Sheets a machine cannot read go to people; only the final ranking waits for them | Pass | Pass |
| 9 | Hundreds of paid objections: upheld ones are refunded exactly once, the rest are not | Pass | Pass |
| 10 | Revised key changes 3 answers and drops 1 question; everyone is re-scored and told why | Pass | Pass |
| 11 | The scoring worker is killed halfway through re-scoring, and a newer key arrives meanwhile | Pass | **FAIL**, then pass ¹ |
| 12 | Results open at the exact minute for everyone, with the scoring services stopped | Pass | Pass |
| 13 | The SMS vendor is slow and silently loses messages: everyone is still told, nobody twice | Pass | Pass |
| 14 | One shift's normalisation was wrong: a corrected revision, and every affected department hears, even one that is down for a day | Pass | Pass |
| 15 | Attendance arrives hours late and out of order; a sheet for an absent candidate is flagged, not scored | Pass | Pass |
| 16 | A corrupt image is set aside, staff are told, and everything behind it carries on | Pass | Pass |
| 17 | SeatAssigned changes shape: old and new writers and readers run side by side | Pass | Pass |
| 18 | The merit list is deleted and rebuilt from history, and matches the published one exactly | Pass | Pass |
| h1 | Every component is killed in turn during one whole exam | Pass | not run |
| h2 | While cards are being made: a centre cancels, another loses a few seats, photos change, all at once | Pass | not run |
| h3 | Marks change after approval but before the minute; then Redis and the broker go down | Pass | not run |
| h4 | Lookup loses everything it knows and is rebuilt from the other services' history | Pass | not run |

After each scenario, the runner also checks every invariant that applies to its exam. All held in every run above.

¹ With three workers, all 3,000 sheets were scored before the scenario could kill a worker, so the crash it should test did not happen. The marks were right. We changed the scenario to release another key and try again, and it then passed with one worker and with three (seeds 7, 8 and 9).

² In those two runs the centre had about 500 people. We then changed the scenario to match the brief, and it passed again with 918 people (seed 42) and 907 (seed 7).

**Size matters when reading this table.** The scenarios use hundreds to about 3,000 people, not 9 lakh, so they prove correct behaviour, not speed at full size. `--scale` makes them larger. What was tried at full size is under [limits](#known-bugs-and-limits).

## How it is tested

Correctness is checked at four levels, each for what it is best at.

| Level | What it catches | Where |
|---|---|---|
| Calculations | Wrong marks, unfair or changing seat order. Expected marks were worked out by hand from the formula | `tests/*.test.ts` |
| One service with real Postgres | Wrong rules, double clicks, repeated and reordered events, privacy | `tests/services/` |
| Random sequences | Combinations nobody thought of, for invariants 2, 3 and 4 | `tests/random-*.test.ts` |
| The whole running system | Killed workers, failing vendors, all invariants | `scenarios/` |

- The simulators keep **their own ledger** of what really happened: money taken, messages accepted. The checks compare with those, not only with our own records.
- The invariant checks run after *every* scenario, whatever it was about.
- A test fails the build if one service imports another's code, if a service can log in to another's database, or if `openapi.yaml` and the real routes differ.
- The random scoring test was itself checked: with the exam lock removed, it fails.

**Bugs these tests found in our own code**

| Bug | Found by |
|---|---|
| Sheets uploaded during a key release were never scored (2 of 900) | Counting sheets against scores in the running system |
| If revision 1 was approved and then held back, the first *published* result was number 2, and **nobody was told**, because messages were tied to number 1 | Hostile scenario h3 |
| A fee being paid at the very moment of its deadline could expire | Looking for the same kind of race in the other services, then a test that fails without the fix |
| nginx ran out of connections at peak, giving 502 errors | Scenario 12 under load |
| After a stall, waiting SMS reached the vendor in one burst, above its 100 a second. They were refused and retried, so nobody was missed | Scenario 13, on a busy machine |
| A draft result could get stuck if scoring reopened while it was being built | The same search |
| Corrected normalisation figures were refused if they had as many digits as our own report shows | Scenario 14 |

## Known bugs and limits

No known failing scenario. What we know is missing or weak:

- **A refund is exactly-once only if the gateway honours our key.** If it ignored the key, a timeout during a refund could pay twice. No client can solve this alone.
- **The main Postgres and RabbitMQ are single points of failure** here. Work stops and resumes without loss, and Lookup keeps answering. [operations.md](operations.md) describes the fix.
- **A QR check can be a moment behind** a cancellation, until the event arrives.
- **If a seat changes and attendance or a sheet for the new shift arrives within the same moment,** before Scoring hears of the change, it is not guessed at: the attendance record is returned as refused, to be sent again, and the sheet goes to a person.
- **`ApplicationConfirmed` carries name, phone and date of birth to several services,** and the outbox keeps it. Real use needs a retention rule and encryption of those fields.
- **Scenarios run scaled down.** Three parts were tried at full size: the allocation and merit calculations (`tests/full-size.test.ts`) and result lookups with 9 lakh rows. Nobody has run the whole chain with 9 lakh.
- **The sheet reader reads only our generated sheets.** It does not straighten photos. Real scans need a proper mark-reading engine in the same place.
- **Staff accounts are fixed demo accounts,** and login tokens cannot be withdrawn before they expire.
- **The result page needs only application number and date of birth.** Five wrong tries a minute per number slows guessing, but a one-time code would be stronger.
- **Department secrets come from one base secret.** Real use needs separate stored secrets that can be changed.
- **The interface is plain on purpose.**

## Where AI was used, and how it was checked

Claude Code was used throughout: to discuss the brief and the design, to write most of the code, tests and documents, and to run them. The author chose the direction and the trade-offs, including several corrections, such as moving only the people who no longer fit when a centre loses some seats.

How the output was checked:

- **Against behaviour, not by reading alone.** Every scenario ran against the real system with workers being killed, and compared with the simulators' own ledgers.
- **Expected marks were worked out by hand** from the formula in the brief, never copied from the program's output.
- **Test first for the core rules,** so each test was seen to fail before the code existed. Not everywhere: tests for the shared messaging code and several payment edge cases were written after the code, and those for objections and notifications together with it.
- **Trying to break it.** The hostile scenarios and random sequences exist because code that looks right is exactly what AI is good at producing. They found several of the bugs listed above.
- **In a fresh clone,** with empty volumes, to be sure nothing depends on the author's machine.
