# Operations

How this would run for a real exam, what happens on its two busiest days, and what it costs.

> **Nothing is deployed.** We were told a deployment is not needed. "Measured" below means measured on one laptop (10 cores, 12.5 GB for Docker) that ran the whole platform *and* the load generator. "Estimated" means worked out from those numbers; it has not been tried.

- [Numbers at a glance](#numbers-at-a-glance)
- [The set-up we would deploy](#the-set-up-we-would-deploy)
- [Admit card release](#admit-card-release)
- [Result day](#result-day)
- [What breaks first](#what-breaks-first)
- [How marks and money stay correct](#how-marks-and-money-stay-correct)
- [Monitoring and alerts](#monitoring-and-alerts)
- [When something goes wrong](#when-something-goes-wrong)
- [Rough cost](#rough-cost)

## Numbers at a glance

| What | Measured | For 9 lakh (estimated) |
|---|---|---|
| Allocation, calculation only | 9 lakh in about 1 s | the same |
| Saving and announcing seats | about 5,000 a second | 3 minutes, plus time for others to catch up |
| Admit cards, one `cards-bulk-worker` | 160 to 195 a second | 85 minutes with 1 copy, about 25 with 4 |
| Changed card during the bulk run | ready in 285 ms with 2,362 cards waiting | the same: it has its own queue |
| Scoring, one `scoring-worker` | 1,100 to 3,000 sheets a second | 5 to 14 minutes for a new key |
| Merit list, calculation only | 9 lakh in about 7 s | the same |
| Events taken in by one Lookup | 1,500 to 3,000 a second | 5 to 10 minutes for 9 lakh new cards |
| SMS | 90 a second (our limit; the vendor allows 100) | 1.2 lakh in 22 minutes |
| WhatsApp | about 780 a second | 7.8 lakh in 17 minutes |
| Result lookups, one Lookup | 1,700 to 2,700 a second for new people; 9,400 for repeated ones | see [result day](#result-day) |
| Result lookups, three copies | 2,500 to 4,200 a second for new people; 14,600 for repeated ones | |

## The set-up we would deploy

| Part | Copies | Why |
|---|---|---|
| CDN and load balancer | managed | Serves the interface and PDFs; absorbs the first minute |
| Lookup | 2; **6 on the two busy days** | The only public service with real traffic |
| Other 7 services | 2 each, small | 2 so one can fail. They are quiet |
| Workers | 1 each, more for an hour when needed | See below |
| Main PostgreSQL | 1, with a standby in another zone | Takes over in a minute or two; meanwhile work waits in queues and outboxes |
| Lookup PostgreSQL | 1, with a standby | Kept apart, so the main one can fail on result day |
| Redis | 1, with a replica | Cache, clock offset and SMS allowance. If lost, lookups continue from PostgreSQL and SMS waits |
| RabbitMQ | 3 | Quorum queues keep working when one is lost |
| Object storage | managed (S3) | Photos, PDFs and sheets |

The laptop version differs in one important way: it has **one** main PostgreSQL and **one** RabbitMQ. If either stops, work pauses and then continues without loss. Scenarios h1 and h3 stop them to show it.

## Admit card release

**Load:** 9 lakh PDFs to make; about 9 lakh downloads in 48 hours. The average is 5 a second. If a third of them come in the first two hours, it is about 40 a second.

1. **Days before:** make all cards. With 4 bulk workers, about 25 minutes. They are then just files.
2. **Release:** a download is one small check by Lookup, then a link that works for a few minutes. The file (about 7 KB without a photo; assume 100 KB with one) goes straight from object storage, so a rush does not touch our servers.
3. **If cards are still being made,** people see "being made", not an error. Measured during a bulk run: half of the answers within 90 ms, 99% within 419 ms.

**More workers help until the database is busy.** We have not measured how far; 4 to 8 copies is the sensible range to try first.

## Result day

**Load:** 20 lakh lookups in the first hour is **556 a second on average**. People come at the announced minute, so we plan for **10 times that: about 5,600 a second** in the first minutes.

| When | What happens |
|---|---|
| The day before | Results are loaded into Lookup, **locked**. Row count and checksum must match what was approved. Scale Lookup to 6 |
| Minutes before | People refresh. They all get "not published", answered from memory |
| The minute | Each copy of Lookup compares the clock on each request. Nothing is switched on, so nothing can be late |
| +0 to +22 min | SMS at 90 a second, WhatsApp at up to 800 |
| From +3 min | SMS without a receipt is replaced by WhatsApp |
| +30 min | Everyone has been sent a message. People whom neither channel reached are on the helpdesk's list |

Applications, Payments, Allocation, Admit Cards, Scoring and Results can **all be stopped** during this hour. Scenario 12 does that for scoring.

### Load test

`docker compose run --rm load` puts 9 lakh results into Lookup's database and sends requests along the same path a candidate's would take.

| Who is asking | Connections | 1 copy: answers a second | 1 copy: 50% / 99% within | 3 copies: answers a second | 3 copies: 50% / 99% within |
|---|---|---|---|---|---|
| Each person for the first time | 10 | 2,187 | 4 / 12 ms | 1,634 | 3 / 40 ms |
| Each person for the first time | 50 | 1,814 | 22 / 149 ms | 3,368 | 9 / 87 ms |
| Each person for the first time | 100 | 2,671 | 34 / 91 ms | 3,418 | 15 / 148 ms |
| Each person for the first time | 200 | 1,652 | 96 / 436 ms | 2,476 | 65 / 360 ms |
| Each person for the first time | 400 | 2,392 | 149 / 977 ms | 4,248 | 52 / 381 ms |
| Each person for the first time | 800 | 2,414 | 255 / 1918 ms | 3,428 | 128 / 1253 ms |
| The same 2,000 people again | 200 | 9,387 | 16 / 93 ms | 14,570 | 10 / 73 ms |
| Everyone refreshing before the minute | 200 | 10,159 | 15 / 42 ms | 17,981 | 6 / 59 ms |

**No errors** in either run. "For the first time" is the worst case: nearly every answer has to come from PostgreSQL. "Again" is answered by Redis. Numbers move by about a third between runs, because the laptop is shared with everything else.

**Where it starts to struggle**

- **One copy is enough for the average (556 a second), not for the first minutes (5,600).** It reaches its limit at about 2,000 to 2,700 new people a second. Beyond that, more connections bring no more answers, only longer waits: with 800 connections, 1% wait about 2 seconds.
- **Three copies gave about 1.5 times as much, not 3 times.** Each was at 70 to 83% of a core and PostgreSQL used 1.2 cores, all on one laptop with the load generator. So this does not show that six copies will do 5,600; it has to be tried on separate machines.
- **The cache matters more than the number of copies:** it answers about 4 times as many. So we would fill it for everyone before the minute. It is still locked by the clock, so nothing can be seen early. At 1 to 2 KB each, 9 lakh results need 1 to 2 GB. **This is not built yet.**
- **Waiting people are cheap:** one copy told 10,000 people a second "not published".

## What breaks first

In the order we expect:

1. **One Lookup process at its CPU limit.** Answers get slower, none are wrong. *Fix:* more copies. They share nothing but the databases.
2. **Connections to Lookup's PostgreSQL.** 10 for each copy, so 6 copies use 60 of 300.
3. **Reads from Lookup's PostgreSQL** when many *different* people ask at once, since the cache helps only with repeats. *Fix:* fill the cache before the minute, or add a read replica.
4. **WhatsApp's speed.** At half the speed, messages take 33 minutes instead of 17, and the 30-minute target is missed. We would send more by SMS beforehand, or ask for a higher limit.
5. **The main PostgreSQL's disk.** The outbox is never emptied, because it is the history we rebuild from. Measured: all databases together use about 9.5 KB per applicant, so expect about 9 GB for one exam. Move old exams to cheaper storage.

### How queues drain

- A worker takes only a few jobs at a time (2 groups of cards, 5 SMS). The rest stays in the queue, on disk, so a slow vendor makes a queue longer but never uses up a worker's memory.
- Estimated time to empty = messages waiting ÷ (copies × speed per copy, from the first table). If that is too long: `docker compose up -d --no-recreate --scale cards-bulk-worker=4`.
- **Adding `sms-worker` copies does not send SMS faster.** They share one allowance, so that the vendor's limit is respected.
- Urgent work never waits for bulk work. It has its own queues.
- If RabbitMQ itself is down, new messages wait in each service's outbox and leave when it returns.

## How marks and money stay correct

**Marks**

- A sheet is stored and counted before the hub is told "received". A hub can always ask what is missing.
- A sheet has at most one score for each key release, by a database rule.
- A result needs: every sheet read, no open review, everyone marked present accounted for, and every sheet scored with the *same* final release.
- Results compares a count and checksum with Scoring before building, and Lookup with Results before opening. A missing or changed row keeps the result closed.
- Anyone can be traced back: mark → sheet image, key release, normalisation figures. All three are saved with the revision.

**Money**

- The order is saved *before* the gateway is called, so we always know what to ask about after a crash.
- One open order and one counted success for each fee, by database rules.
- Unclear orders are asked about until they are clear. They never just expire.
- A second or late payment is refunded automatically. Each refund has one key, however often it is tried.
- **Daily check:** compare the gateway's settlement file with our orders and refunds. The simulators' ledgers do this job in our tests. With a real gateway, importing its file still has to be built.

## Monitoring and alerts

**What exists now:** logs as JSON with the trace ID; a health check for each service; on each service `/ops/alerts`, `/ops/backlog`, `/ops/audit` and `/ops/trace/{id}`; and RabbitMQ's own statistics. The system raises a staff alert by itself for dead letters, corrupt sheets, held or late results, checksum mismatches, people with no suitable seat, and departments that stay down.

**What we would add:** Prometheus and Grafana, and an on-call phone for the first group below.

| Wake someone up | Limit |
|---|---|
| Result due but not loaded (`result-late`), or checksum wrong (`result-checksum`) | Any. Both are raised today |
| Lookup errors | Over 0.5% for 2 minutes |
| Lookup, 99% of answers | Over 1 s for 5 minutes |
| Oldest message in any outbox | Over 1 minute |
| Payments unclear | Over 100, or any older than 1 hour |

| Look at it today | Limit |
|---|---|
| Anything in a dead-letter queue | Over 0 |
| Estimated time to empty a queue | Over 30 minutes |
| Gateway callback and status disagree | Any |
| SMS without a receipt | Over 5% (2% is normal) |
| Review queue | Not going down |
| Database disk | Over 70% |

## When something goes wrong

| What you see | What to do |
|---|---|
| A worker is stuck or dead | Restart it. Its jobs go to another copy or wait |
| Messages in a dead-letter queue | Read the staff alert, fix the cause, then `POST /api/<service>/ops/dead-letters/<queue>/replay` |
| "Why did this happen to me?" | Take the `x-trace-id`, run `docker compose run --rm scenarios trace <id>` |
| Lookup's data is lost or looks wrong | `POST /api/lookup/rebuild`. The other services send their history again. At 1,500 to 3,000 events a second, allow 20 to 40 minutes for 9 lakh people, so **do it before result day, or on a second copy** |
| A merit list is lost | `POST /api/results/revisions/{id}/rebuild`. It refuses to save anything that does not match the approved checksum |
| A published result is wrong | Never edit it. Prepare a correction with a reason; a second person approves it. Only people whose result changed are told |
| A department was down | Nothing. We keep trying every hour with the same ID |
| The SMS vendor is down | Nothing at first: after 4 tries a message goes by WhatsApp |

**Backups:** PostgreSQL backups that can return to any moment of the last 14 days; versioning on the sheet bucket. Sheet images are the evidence and cannot be made again, so they are the one thing we would also copy to another region.

## Rough cost

AWS Mumbai, on demand, rounded. Prices are from public price listings in December 2026, not from a quote, and exclude tax. US$1 is taken as ₹85.

**Every month**

| Item | Basis | ₹ a month |
|---|---|---|
| Compute, all services and workers | 3 × m7g.xlarge at about $0.117 an hour | 22,000 |
| Main PostgreSQL with a standby | db.r7g.xlarge at about $1.09 an hour | 67,000 |
| Lookup PostgreSQL with a standby | half that size | 34,000 |
| RabbitMQ × 3 and Redis × 2 | 5 small machines | 20,000 |
| Object storage | 9 lakh sheets, cards and photos, about 0.5 TB | 1,000 |
| Load balancer, CDN, logs, backups | estimate | 20,000 |
| **Total** | | **about ₹1.6 lakh** |

**For each exam**

| Item | Basis | ₹ |
|---|---|---|
| Result messages | 7.8 lakh WhatsApp at about ₹0.12 to 0.15, 1.2 lakh SMS at about ₹0.12 to 0.18 | 1.1 to 1.4 lakh |
| Other messages | Moved seats, refunds, replacements | 10,000 |
| Extra Lookup and worker copies | a few days | 5,000 |
| Downloads | 9 lakh × 100 KB = 90 GB | 1,000 |

Between exams, the databases can be made smaller; they are over half of the monthly cost. The brief says WhatsApp costs more than SMS. At the prices we found, the two are now close, so the reason to keep SMS is that it reaches phones without WhatsApp.
