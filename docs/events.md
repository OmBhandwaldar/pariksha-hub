# Events and queues

How the services talk to each other, and how a department checks a notification from us.

- [The rules](#the-rules)
- [The envelope](#the-envelope)
- [Events](#events)
- [Job queues](#job-queues)
- [Retries and dead letters](#retries-and-dead-letters)
- [Changing an event's shape](#changing-an-events-shape)
- [Department notifications: how to verify one](#department-notifications-how-to-verify-one)
- [Calls we receive from vendors](#calls-we-receive-from-vendors)

## The rules

**An event** says something happened. Any service may listen. **A job** asks for one piece of work. It goes to one named queue, and one worker takes it.

1. **Saved with the change.** An event or job is written to the sender's `outbox` table in the same transaction as the change it describes. A relay then publishes it and waits for RabbitMQ to confirm. A crash can delay a message but cannot lose it, and nothing is announced that did not happen.
2. **Expect every message more than once, and in any order.** Delivery is *at least once*.
3. **One effect.** A consumer saves the message ID in its `inbox` table in the same transaction as the effect. A repeat finds the ID and does nothing.
4. **Newest wins.** Anything that changes over time carries a version that only goes up (`seatVersion`, `photoVersion`, `cardVersion`, revision `number`). A consumer ignores a version older than the one it has.
5. **Personal data stays rare.** Only `ApplicationConfirmed` carries name, phone and date of birth. Others carry IDs. ID document numbers are never sent: only Applications has them, as a keyed hash.

Job queues are protected the same way, but by state instead of the inbox: a worker looks at the row, does nothing if the work is already done, and saves the result only if the row is still as expected.

## The envelope

Every event and job has the same outside. RabbitMQ: topic exchange `events`, routing key = event type; jobs go directly to their queue.

```json
{
  "id": "0f2d5b0e-…",
  "type": "SeatAssigned",
  "version": 2,
  "occurredAt": "2026-12-20T07:28:53.622Z",
  "traceId": "9b1c…",
  "causationId": "the id of the message that caused this one, or null",
  "aggregateId": "what it is about, for example the application ID",
  "aggregateVersion": 3,
  "data": { }
}
```

`occurredAt` is system-clock time. `traceId` stays the same from the first request to the last message; `docker compose run --rm scenarios trace <id>` prints the whole path.

## Events

All are version 1 except `SeatAssigned`. Every `data` also has `examId`, apart from `FeeExpired`.

### Applying and paying

| Event | Sent by | When | `data` | Listeners |
|---|---|---|---|---|
| `ApplicationSubmitted` | Applications | A form is accepted | `applicationId, amountPaise, waived, payBy` | Payments: creates the fee |
| `ApplicationConfirmed` | Applications | Fee paid or waived | `applicationId, applicationNo, name, dob, phone, need, districts[3], posts[], photoKey, photoVersion, submittedAt` | Allocation, Admit Cards, Scoring, Results, Notifications, Lookup: each keeps only the parts it needs |
| `PhotoUpdated` | Applications | A new photo is saved | `applicationId, photoKey, photoVersion` | Admit Cards: makes a new card, ahead of bulk work |
| `PaymentConfirmed` | Payments | Success for a fee is certain | `purpose (exam_fee \| objection), referenceId, applicationId, amountPaise, paidAt` | Applications (exam fee), Scoring (objection) |
| `FeeExpired` | Payments | The deadline passed and no order is still unclear | `purpose, referenceId, applicationId` | Applications, Scoring |
| `RefundCompleted` | Payments | The gateway confirmed a refund | `purpose, referenceId, applicationId, amountPaise, reason (duplicate \| late \| objection_upheld)` | Scoring: shows it on the objection. Notifications: tells the candidate |

### Seats and admit cards

| Event | Sent by | When | `data` | Listeners |
|---|---|---|---|---|
| `SeatAssigned` **v2** | Allocation | A first seat, or a move | `applicationId, seatVersion, shift, venue {code, name, district}, why (allocated \| moved), reason`, plus the v1 fields `centre, centreName, district` | Admit Cards, Scoring, Notifications, Lookup |
| `SeatWithdrawn` | Allocation | A seat is gone and there is no other yet | `applicationId, seatVersion, reason` | The same four |
| `CardsQueued` | Admit Cards | Cards are about to be made | `cards[] {applicationId, cardVersion, seatVersion}` | Lookup: shows "being made" |
| `CardIssued` | Admit Cards | A PDF is stored and still matches the seat and photo | `applicationId, cardVersion, seatVersion, photoVersion, token, objectKey` | Lookup: download and QR check |

Lookup hears seat changes **directly** from Allocation, not from Admit Cards. So the QR code of a card for a cancelled centre stops being valid at once, even if card-making is far behind.

### Scoring and objections

| Event | Sent by | When | `data` | Listeners |
|---|---|---|---|---|
| `ObjectionFiled` | Scoring | A candidate objects to a question | `objectionId, applicationId, amountPaise, payBy` | Payments: creates the ₹100 fee |
| `ObjectionUpheld` | Scoring | Experts agree | `objectionId, applicationId, shift, question` | Payments: refunds, once the fee is known to be paid |
| `ScoresRecorded` | Scoring | A group of sheets is scored against a release | `releaseId, releaseNumber, kind, scores[] {applicationId, sheetId, sheetKey, shift, quarters, correct, wrong, blank, dropped, previousQuarters, changes[]}` | Results: adds them to its permanent score log |
| `ScoreVoided` | Scoring | A score no longer counts, for example the person was absent | `applicationId, sheetId, releaseId` | Results |
| `ScoringCompleted` | Scoring | Every accepted sheet has a score for this release and no sheet is waiting | `releaseId, releaseNumber, kind, completion, count, checksum, keyReason` | Results: builds a draft if the key is final, and only when its own log has the same count and checksum |
| `ScoringReopened` | Scoring | Something changed after completion | `releaseId, releaseNumber, completion` | Results: holds back any unpublished revision |

`quarters` are raw marks in quarter-marks (a correct answer is 4, a wrong one −1), so they are whole numbers and never lose precision.

### Results and messages

| Event | Sent by | When | `data` | Listeners |
|---|---|---|---|---|
| `RevisionPrepared` | Results | A draft is ready for staff | `revisionId, reason, candidates` | None yet; kept for history |
| `RevisionApproved` | Results | The second person approved | `revisionId, number, publishAt, reason, count, checksum, keyRelease, normalisationVersion, parameters` | Lookup: header of a locked result |
| `RevisionRows` | Results | With the approval, in groups | `revisionId, rows[] {applicationId, number, rank, marks, post, postTitle, department, score}` | Lookup: loads the rows, still locked |
| `RevisionLoaded` | Lookup | All rows are there and the checksum matches | `revisionId, count, checksum` | Results: may now announce |
| `RevisionHeld` | Results | A draft or approved result must not be published | `revisionId, reason` | Lookup: never opens it |
| `ResultPublished` | Results | The minute has come and Lookup is loaded | `revisionId, number, reason, candidates` | Notifications: tells everyone, once per exam |
| `ResultsChanged` | Results | With a later revision | `number, reason, applicationIds[]` | Notifications: tells only those whose marks, rank or post changed |
| `SelectionAnnounced` | Results | With each publication, one per affected department | `department, revision, reason, selected[], added[], removed[], changed[]` | Notifications: [department alert](#department-notifications-how-to-verify-one) |

### Rebuilding a read model

| Event | Sent by | When | `data` | Listeners |
|---|---|---|---|---|
| `HistoryRequested` | Lookup | Staff call `POST /api/lookup/rebuild` | `queues[] {queue, events[]}`, and `examId` for one exam only | Every service: sends its stored events of those types again, to those queues only |

The events are sent again unchanged, with their original IDs. Lookup's handlers do not mind order or repeats, so new events can arrive during the rebuild. Scenario h4 deletes Lookup's data and checks that every result, QR code and selection code comes back exactly the same.

Results open by the **clock**, not by an event: Lookup compares the time on every request. `ResultPublished` only releases the messages.

Event queues, one per listener so that a slow one delays nobody else: `applications.events`, `payments.events`, `allocation.events`, `admitcards.events`, `scoring.events`, `results.events`, `notifications.events`, and two for Lookup, `lookup.cards` and `lookup.results`, so that loading a large result never delays news about cards. Each service also has `<service>.history`, only for `HistoryRequested`. Each consumer holds at most 20 unfinished messages.

## Job queues

| Queue | Job and `data` | Sent by | Worker | Held at once per copy | If it runs twice |
|---|---|---|---|---|---|
| `allocation.run` | `AllocationRequested {runId}` | Allocation | `allocation-worker` | 1 | A finished run is left alone |
| `cards.bulk` | `MakeCards {cards[] {applicationId, version}}` | Admit Cards | `cards-bulk-worker` | 2 groups | A card already made, or replaced since, is skipped |
| `cards.urgent` | the same | Admit Cards: photo and seat changes | `cards-urgent-worker` | 2 groups | the same |
| `payments.refund` | `RefundRequested {refundId}` | Payments | Payments | 40 | The refund ID is the gateway's key, so the gateway repeats its answer, not the refund |
| `scan.read` | `ReadSheet {sheetId}` | Scoring | `scan-worker` | 10 | A sheet already read is skipped |
| `scoring.score` | `ScoreSheets {releaseId, sheetIds[]}` | Scoring | `scoring-worker` | 2 groups | One score per sheet and release, by a unique rule. A replaced release is skipped |
| `scoring.check` | `CheckScoring {examId}` | Scoring | `scoring-worker` | 2 | Only looks, and completes at most once |
| `results.build` | `BuildResult {revisionId, releaseId, completion, reason}` | Results | `merit-worker` | 1 | A finished draft is left alone |
| `notify.broadcast` | `ContinueBroadcast {examId, done}` | Notifications | Notifications | 1 | `done` must match the saved progress |
| `notify.sms`, `notify.whatsapp` | `SendMessage {deliveryId}` | Notifications | `sms-worker`, `whatsapp-worker` | 5 SMS, 60 WhatsApp | "Sending" is saved before the call. A repeat after that never sends again on that channel |
| `notify.sms.urgent`, `notify.whatsapp.urgent` | the same | Notifications: seat changes, refunds | the same workers | 4 SMS, 20 WhatsApp | the same |

"Urgent" has its own queue, and for cards its own worker, so a person whose centre closed is not stuck behind nine lakh others.

SMS copies share one allowance in Redis (90 a second), so adding copies does not send faster. One copy holds at most 9 messages, so even after a stall it stays under the vendor's 100. With several copies a burst could briefly go over; refused messages are tried again. If Redis is down, SMS waits instead of guessing.

## Retries and dead letters

- A failed message waits in a delay queue, then returns: after **1 s, 10 s, 60 s and 5 minutes**. Others continue meanwhile.
- Merit building waits 0.5 s, 1 s, 2 s, 5 s, 15 s, 60 s, 5 min, because it often only needs the last scores to arrive.
- Message sending waits 1 s, 5 s, 15 s, 30 s, then uses the other channel.
- After the last try, or at once if the message can never succeed (not JSON, unknown version), it goes to `<queue>.dlq`, and a **staff alert** is raised with the cause and the message.
- After fixing the cause, a controller sends them through again: `POST /api/<service>/ops/dead-letters/<queue>/replay`.
- If a worker dies, RabbitMQ gives its unfinished messages to another copy.
- If RabbitMQ is down, messages wait in the outbox; people can still apply and pay.

A corrupt answer sheet is *not* a failed message. It goes to a person and the job is finished, so it cannot block a queue.

## Changing an event's shape

`SeatAssigned` has been through this once, and scenario 17 runs both versions side by side.

1. **Only add.** Version 2 added `venue` and kept the version 1 fields. Readers that know only version 1 carry on.
2. **Upgrade the readers**, in any order. A new reader turns version 1 into version 2 as it arrives, so old messages in queues or history still work.
3. **Upgrade the writer.**
4. **Remove the old fields** only when every reader understands version 2. `GET /api/allocation/exams/{examId}/seat-event-versions` shows what is still being sent.

`SEAT_EVENT_WRITES=1` or `SEAT_EVENT_READS=1` on a container makes it behave like the old version.

## Department notifications: how to verify one

When a result is published, and again when a correction affects you, we send an HTTPS `POST` to your address:

```
POST <your address>
content-type: application/json
x-timestamp: 1797843600
x-signature: 5b2c…64 hex characters
```
```json
{
  "id": "13b1377a-d0f6-42ec-98dc-1808fea7e952",
  "type": "selection.announced",
  "examId": "d20df885-…",
  "department": "REV",
  "revision": 2,
  "reason": "Objections upheld on four questions",
  "selected": [ { "applicationNo": "SRB204337", "post": "P1", "marks": "118.13", "rank": 2 } ],
  "added":    [ ],
  "removed":  [ ],
  "changed":  [ ]
}
```

`selected` is always your **complete** list. `added`, `removed` and `changed` compare it with the previous revision.

**Check it in this order:**

1. Take the **raw bytes** of the body. Do not parse and re-write the JSON first.
2. Compute HMAC-SHA256 of `x-timestamp` + `.` + body, with your department's secret, as lower-case hex.
3. Compare with `x-signature` using a constant-time comparison. If it differs, answer 401.
4. Refuse an `x-timestamp` (Unix seconds) more than 5 minutes from your clock. Each try is signed again, so a genuine late delivery has a fresh timestamp.
5. If you have already processed this `id`, answer 200 and stop.
6. If `revision` is **lower** than the newest you have for this `examId`, keep it for your records but do not apply it. Alerts may arrive out of order.
7. Save it, then answer 200 within 5 seconds.

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function isGenuine(secret, rawBody, headers) {
  const expected = createHmac('sha256', secret).update(headers['x-timestamp'] + '.').update(rawBody).digest();
  const given = Buffer.from(headers['x-signature'] ?? '', 'hex');
  const fresh = Math.abs(Date.now() / 1000 - Number(headers['x-timestamp'])) < 300;
  return fresh && given.length === expected.length && timingSafeEqual(given, expected);
}
```

To try it: for this demo, the secret of department `REV` is `demo-only-department-secret-REV`. The department simulator does steps 1 to 3 and 5. It skips step 4, because the scenarios move the system clock by hours.

**If your server is down**, we try again after 1, 5 and 15 minutes, then every hour for as long as it takes, always with the same `id`. Our staff are alerted after the fourth try. To see everything we have sent you, call `GET /api/notifications/departments/me/alerts`.

## Calls we receive from vendors

Signed the same way (HMAC over `timestamp.body`), each with its own secret.

| Call | From | Meaning |
|---|---|---|
| `POST /api/payments/gateway/callback` | Payment gateway | An order succeeded or failed. May come twice, late or never |
| `POST /api/notifications/vendors/receipts` | SMS and WhatsApp vendors | A message reached the phone. No receipt after 3 minutes (SMS) or 6 minutes (WhatsApp) means we use the other channel |
