# ParikshaHub

An exam platform for a recruitment board with 9 lakh applicants: application and fee, seats, admit cards, answer sheet scanning, scoring, objections, results, and messages to candidates and departments.

It is built around one rule: **any step may crash, repeat, arrive late or arrive out of order, and the data must still be right.**

| | |
|---|---|
| Live URL | Not deployed. We were told a deployment is not needed; everything runs locally |
| Walkthrough video | _link to be added_ |

## Start it

You need Docker with Compose v2.24 or newer, and about 5 GB of free memory. Nothing else.

```sh
git clone https://github.com/OmBhandwaldar/pariksha-hub.git && cd pariksha-hub
docker compose up --build -d --wait
```

Open **http://localhost:8080**. The first build takes a few minutes.

This starts 8 services, 9 kinds of worker, 5 simulators and every data store. It also loads two demo exams through the real system: one with results out, one open for applications. The loader needs about a minute after start-up and then prints **application numbers and dates of birth you can log in with**:

```sh
docker compose logs demo
```

Port 8080 or 8333 in use? `WEB_PORT=9090 docker compose up …` changes the first. 8333 serves files; change it in `docker-compose.yml` together with `S3_PUBLIC_ENDPOINT`.

### Demo logins

The password is `demo1234` for everyone.

| Username | Role |
|---|---|
| `controller` | Exams, centres, seats, admit cards, proposing results, the system clock |
| `approver` | The second person, who approves results and exclusions |
| `expert` | Answer keys and objections |
| `reviewer` | Sheets a machine could not read |
| `scanner` | Uploads and attendance |
| `finance` | Payments and refunds |
| `helpdesk` | "Where is my admit card?", people no message reached |
| `dept-REV`, `dept-EDU`, `dept-HEALTH` | Recruiting departments |

Candidates log in with an application number and date of birth.

## Test it

```sh
docker compose run --rm tests                              # the whole test suite
docker compose run --rm scenarios run all --seed 42        # scenarios 1 to 18, each followed by the invariant checks
docker compose run --rm scenarios run 4                    # one scenario
docker compose run --rm scenarios run 3,9,14 --seed 7      # several, with another seed
docker compose run --rm scenarios run 2 --scale 3          # three times as many people
docker compose run --rm scenarios run hostile              # failures the brief does not list
docker compose run --rm load                               # result lookups, with 9 lakh results in the database
```

Each scenario makes its own exam, injects its faults into the **running** system, and then checks the invariants. The runner is the only container with the Docker socket, because it has to kill other containers. Scenarios move the system clock forward, so run them one command at a time.

The latest results are in [docs/solution.md](docs/solution.md#which-scenarios-pass).

## Break it

```sh
docker compose up -d --no-recreate --scale scoring-worker=3     # more copies of any worker or service
docker compose kill scoring-worker                              # kill one kind of worker
docker compose up -d --no-recreate scoring-worker               # bring it back
docker compose stop scoring results payments                    # lookups still work
```

**Faults.** Each simulator has switches, for example an SMS vendor that loses half of everything:

```sh
curl -X PUT localhost:8080/sim/sms/faults -H 'content-type: application/json' -d '{"dropRate":0.5}'
curl -X PUT localhost:8080/sim/sms/faults -H 'content-type: application/json' -d '{}'      # back to normal
```

**Time.** The system clock can be moved forward, never back:

```sh
TOKEN=$(curl -s localhost:8080/api/applications/login -H 'content-type: application/json' \
  -d '{"username":"controller","password":"demo1234"}' | sed 's/.*"token":"\([^"]*\)".*/\1/')
curl -X POST localhost:8080/api/lookup/clock/advance -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"byMs":3600000}'
```

All switches are listed under *Clock and faults* in [docs/openapi.yaml](docs/openapi.yaml).

**Follow one request.** Every response has an `x-trace-id`. This prints everything it caused, across all services:

```sh
docker compose run --rm scenarios trace <trace id>
```

**Start over:** `docker compose down -v`

## Documents

| Document | What is in it |
|---|---|
| [docs/solution.md](docs/solution.md) | Requirements, conflicts and decisions, architecture, results per scenario, known limits, use of AI |
| [docs/openapi.yaml](docs/openapi.yaml) | Every endpoint, the clock and the fault switches |
| [docs/events.md](docs/events.md) | Every event and queue, retries, and how a department verifies a notification |
| [docs/operations.md](docs/operations.md) | Admit card release and result day: numbers, limits, monitoring and cost |
| [PLAN.md](PLAN.md) | The plan written before the first line of code |

## Where things are

```
src/shared/          outbox, inbox, broker, clock, tracing, audit, login: used by every service
src/services/<name>/ one folder per service: schema, migrations, domain, api, consumers
src/workers/         one entry point per kind of worker
src/simulators/      gateway, SMS, WhatsApp, scanning hub, departments
web/                 React interface and the nginx front door
scenarios/           scenario runner, invariant checks, demo data
tests/               calculations, service APIs, messaging, random sequences
load/                load test
```

### Working on the code

With Node 24: `npm ci && cp .env.example .env`, then add this line to `.env` so that tests outside Docker can reach the data stores:

```sh
COMPOSE_FILE=docker-compose.yml:docker-compose.dev.yml
```

`docker compose up --build -d --wait`, then `npm test` and `npm run typecheck`.
