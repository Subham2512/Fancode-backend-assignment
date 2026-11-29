# Live Match Aggregator

A backend that takes live cricket data from two providers, one that pushes and one that is polled, and serves one set of read APIs.

There are two ways to run it: with [Docker](#run-with-docker-recommended) (recommended) or with [Node.js](#run-without-docker).

[Assumptions and key design decisions](#assumptions-and-key-design-decisions) are summarised below. [DESIGN.md](DESIGN.md) has the full design and its limits.

## Run with Docker (recommended)

You need Docker with Compose v2 (the `docker compose` command), for example Docker Desktop. The first build needs internet access to download the base image and packages. You do not need Node.js on your computer, a database server or provider credentials.

Run these from the project folder, with ports 3000 and 4000 free. On Windows PowerShell, type `curl.exe` instead of `curl`.

**1. Build and run the tests**

```bash
docker compose build
docker compose run --rm tests
docker compose run --rm tests npm run typecheck
```

All tests and the type check should pass. Run `docker compose build` again after changing any code.

**2. Start the aggregator and the poll mock (Provider B)**

```bash
docker compose up -d
```

**3. Send Provider A's events**

```bash
docker compose run --rm push-mock
```

This waits for the aggregator to be healthy, sends the six steps and exits.

**4. Check the result**

```bash
curl http://127.0.0.1:3000/matches/match-1/score
curl http://127.0.0.1:3000/matches/match-1/commentary
```

Starting from an empty database, the score is **10/1** after **1.1** overs, with balls `b1` to `b4` in order, and `b2` reads `out, review stays out`.

**5. Check that Provider B is saved**

The read API shows only Provider A by default, and successful polls are not logged. This command reads the saved scores of both providers from the database:

```bash
docker compose exec app node -e "const D=require('better-sqlite3');console.log(new D('/data/matches.db',{readonly:true}).prepare('select provider,sequence,runs,wickets from scores').all())"
```

On a fresh start, B shows 98 runs and 2 wickets. Move the poll mock forward, wait about 3 seconds, and run the command again:

```bash
curl -X POST http://127.0.0.1:4000/control/advance
```

The [poll mock steps](#poll-mock-provider-b) list what to expect. Advance one step at a time.

**6. Check that data survives a restart**

```bash
docker compose down
docker compose up -d
docker compose ps
```

When `app` shows `healthy`, request the score again. It is unchanged.

The poll mock keeps its step in memory, so this also returns it to step 0. B's older scores are then ignored as stale until the mock passes the saved version.

**Logs, stopping and starting again**

```bash
docker compose logs -f app    # Ctrl+C stops following
docker compose down           # stop and keep the data
docker compose down -v        # stop and delete the data
```

For a fresh demo, run `docker compose down -v` and start from step 2. Without it, a second push run reports only duplicates. The health check requests `GET /matches` every 5 seconds, so those requests appear in the log.

The published ports accept connections from your computer only. `compose.yaml` sets the container addresses. A `.env` file or a variable in your terminal does not change them. To send the push mock somewhere else, override its URL:

```bash
docker compose run --rm -e WEBHOOK_URL=http://app:3000/webhooks/provider-a push-mock
```

## Run without Docker

### Requirements

- Node.js **22.14 or newer** on the 22 line, or **Node.js 24**. Older Node 22 versions may crash when loading SQLite.
- npm

No database server or provider credentials are needed. SQLite creates a local file.

### Setup

```bash
npm ci
npm run typecheck
npm test
```

You do not need to start anything before running the tests.

The project's `.npmrc` turns off install scripts. `better-sqlite3` ships ready-built binaries, but some npm versions still try to compile it, which needs build tools ([reported issue](https://github.com/WiseLibs/better-sqlite3/issues/1516)). Keep this file. If you later add a dependency that needs an install script, revisit this setting.

### Run the sample match

Open three terminals in the project folder. On Windows PowerShell, type `curl.exe` instead of `curl`.

**Terminal 1: poll mock (Provider B), port 4000**

```bash
npm run mock:poll
```

**Terminal 2: aggregator, port 3000**

```bash
npm start
```

**Terminal 3: push mock (Provider A)**

```bash
npm run mock:push
curl http://127.0.0.1:3000/matches/match-1/score
curl http://127.0.0.1:3000/matches/match-1/commentary
```

Expected: the score is **10/1** after **1.1** overs, with balls `b1` to `b4` in order, and `b2` reads `out, review stays out`.

Press Ctrl+C to stop a running process.

### Start again from empty

The database remembers earlier runs, so a second push run reports only duplicates. For a fresh demo, stop the aggregator, restart the poll mock, and start the aggregator with a database file that does not exist yet.

```bash
# macOS or Linux
DB_PATH=demo-2.db npm start
```

```powershell
# Windows PowerShell (the setting stays until you close the terminal)
$env:DB_PATH = "demo-2.db"
npm start
```

## Push mock (Provider A)

`npm run mock:push` sends a fixed timeline (`mocks/push/timeline.ts`). Nothing is random.

| Step | Delivery | Scenario                                | Score afterwards |
| ---- | -------- | --------------------------------------- | ---------------- |
| 1    | `d1`     | ordered delivery                        | 4/0              |
| 2    | `d2`     | ordered delivery                        | 4/1              |
| 3    | `d2`     | repeated `deliveryId`                   | 4/1              |
| 4    | `d4`     | ball 4 arrives before ball 3            | 10/1             |
| 5    | `d3`     | delayed older score, late ball is saved | 10/1             |
| 6    | `d5`     | correction of ball 2                    | 10/1             |

The scores above assume an empty database.

With Docker, use `docker compose run --rm push-mock` in place of the npm command.

The webhook URL comes from `WEBHOOK_URL` (default `http://127.0.0.1:3000/webhooks/provider-a`). The mock makes up to 3 attempts after a timeout, a connection failure or a 5xx reply, using the same `deliveryId`. It stops at the first delivery that fails.

## Poll mock (Provider B)

The aggregator polls it every 2 seconds. It stays on one step until you advance it.

```bash
curl http://127.0.0.1:4000/control/step
curl -X POST http://127.0.0.1:4000/control/advance
curl -X POST http://127.0.0.1:4000/control/reset
curl http://127.0.0.1:4000/provider/matches/b-match-1001/score
curl http://127.0.0.1:4000/provider/matches/b-match-1001/commentary
```

| Step | Scenario                            | B's saved score after a poll |
| ---- | ----------------------------------- | ---------------------------- |
| 0    | first response                      | 98/2                         |
| 1    | unchanged response                  | 98/2                         |
| 2    | newer score                         | 99/2                         |
| 3    | new commentary item                 | 99/2                         |
| 4    | older score with a recent timestamp | 99/2                         |
| 5    | HTTP 503                            | 99/2 (unchanged)             |
| 6    | recovery                            | 103/2                        |

The scores above assume each step is polled in order, starting with no B data. Wait for at least one poll before advancing again.

### See Provider B in the read API

The API shows only the **primary provider**, which is A by default. B's data is saved but not shown.

To show B, set `primaryProvider: 'provider-b'` in `src/config/matches.ts` and restart the aggregator. With Docker, run `docker compose up -d --build` instead. Change it back afterwards (and rebuild if using Docker): the tests and the push example expect A.

## API

The client match id is `match-1`. It maps to `a-match-1001` and `b-match-1001`.

| Request                       | Returns                                                     |
| ----------------------------- | ----------------------------------------------------------- |
| `GET /matches`                | all matches with status and a short score                   |
| `GET /matches/:id`            | one match with status and score                             |
| `GET /matches/:id/score`      | status, innings, runs, wickets, overs                       |
| `GET /matches/:id/commentary` | one entry per ball, in sequence order, with the newest text |
| `POST /webhooks/provider-a`   | receives Provider A events                                  |

```bash
curl http://127.0.0.1:3000/matches
curl http://127.0.0.1:3000/matches/match-1
curl http://127.0.0.1:3000/matches/match-1/score
curl http://127.0.0.1:3000/matches/match-1/commentary
curl -i http://127.0.0.1:3000/matches/unknown
```

Example reply from `/matches/match-1/score`:

```json
{
  "matchId": "match-1",
  "score": {
    "status": "live",
    "innings": 1,
    "runs": 10,
    "wickets": 1,
    "overs": "1.1",
    "scoreUpdatedAt": "2026-11-28T08:00:00.000Z"
  }
}
```

- Before the primary provider sends a score, `status` and `score` are `null`.
- Before any ball is saved, commentary `items` is `[]`.
- `scoreUpdatedAt` is when the aggregator saved the latest applied score. It is not the event time or a provider health check.
- An unknown match id returns 404.

### Send a webhook by hand

After the push mock has run, this corrects the score to 11/1 by raising the snapshot revision.

macOS or Linux:

```bash
curl -X POST http://127.0.0.1:3000/webhooks/provider-a \
  -H 'content-type: application/json' \
  -d '{"provider":"provider-a","deliveryId":"manual-1","occurredAt":"2026-10-22T14:03:00.000Z","providerMatchId":"a-match-1001","snapshot":{"sequence":4,"revision":2,"status":"live","innings":1,"runs":11,"wickets":1,"overs":"1.1"}}'
```

Windows PowerShell:

```powershell
$body = @{
  provider = "provider-a"
  deliveryId = "manual-1"
  occurredAt = "2026-10-22T14:03:00.000Z"
  providerMatchId = "a-match-1001"
  snapshot = @{ sequence = 4; revision = 2; status = "live"; innings = 1; runs = 11; wickets = 1; overs = "1.1" }
} | ConvertTo-Json -Depth 3

Invoke-RestMethod -Method Post -Uri http://127.0.0.1:3000/webhooks/provider-a -ContentType "application/json" -Body $body
```

## Webhook replies

| Status   | Meaning                                                                                                    | What the provider should do                   |
| -------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| 200      | Processing finished, and anything that needed saving is committed. Also sent for duplicate and stale data. | Stop retrying                                 |
| 400      | Invalid JSON or payload                                                                                    | Fix the request                               |
| 413, 415 | Body too large, or unsupported content type                                                                | Fix the request                               |
| 422      | Unknown provider match id                                                                                  | Fix the id, or add the mapping and send again |
| 5xx      | Processing failed                                                                                          | Retry with the same `deliveryId`              |
| No reply | Unknown whether the update was saved                                                                       | Retry with the same `deliveryId`              |

If the aggregator crashes before the commit, nothing from that update is saved and the retry applies it. If it crashes after the commit but before replying, the retry is recognised as a duplicate.

The 200 body shows what happened:

```json
{ "duplicate": false, "scoreApplied": false, "ballsApplied": 1 }
```

## Settings

All are optional. These are the defaults without Docker. The Docker setup sets `HOST` and `MOCK_HOST` to `0.0.0.0`, `DB_PATH` to `/data/matches.db`, and both URLs to the Compose service names.

| Variable           | Default                                     | Used by                            |
| ------------------ | ------------------------------------------- | ---------------------------------- |
| `HOST`             | `127.0.0.1`                                 | aggregator                         |
| `PORT`             | `3000`                                      | aggregator                         |
| `DB_PATH`          | `matches.db`                                | aggregator (the folder must exist) |
| `PROVIDER_B_URL`   | `http://127.0.0.1:4000`                     | aggregator                         |
| `POLL_INTERVAL_MS` | `2000` (100 to 60000)                       | aggregator                         |
| `LOG_LEVEL`        | `info`                                      | aggregator                         |
| `WEBHOOK_URL`      | `http://127.0.0.1:3000/webhooks/provider-a` | push mock                          |
| `MOCK_HOST`        | `127.0.0.1`                                 | poll mock                          |
| `MOCK_PORT`        | `4000`                                      | poll mock                          |

A `.env` file is **not** loaded automatically. To use one, copy `.env.example` to `.env`, edit it, and run:

```bash
npx tsx --env-file=.env src/server.ts
npx tsx --env-file=.env mocks/poll/run.ts
npx tsx --env-file=.env mocks/push/run.ts
```

A variable already set in the terminal wins over the file. If you change `PORT`, update `WEBHOOK_URL`. If you change `MOCK_PORT`, update `PROVIDER_B_URL`.

## Tests

```bash
docker compose run --rm tests    # with Docker
npm test                         # without Docker
```

You do not need to start anything first.

### Scenarios required by the assignment

| Scenario                                             | Test name (file)                                                           |
| ---------------------------------------------------- | -------------------------------------------------------------------------- |
| Ordered ingestion                                    | `follows the worked example step by step` (ingest)                         |
| Duplicate push delivery                              | `a repeated deliveryId leaves stored rows unchanged` (ingest)              |
| Older snapshot after a newer one, late ball in order | `a stale score is ignored, but its late ball is saved in order` (ingest)   |
| Commentary correction                                | `keeps the newer score and orders a late ball and a correction` (api)      |
| Repeated identical polls                             | `repeated identical polls leave stored rows unchanged` (poll)              |
| Stale poll                                           | `a stale poll with a recent timestamp changes nothing` (poll)              |
| Provider error keeps the last good state             | `a provider error keeps the last good state, then polling recovers` (poll) |
| Restart on the same database                         | `stored data and processed deliveries survive a process restart` (restart) |

### All test files

| File                        | Covers                                                                        |
| --------------------------- | ----------------------------------------------------------------------------- |
| `tests/ingest.test.ts`      | version rules, duplicates, rollback, arrival order                            |
| `tests/api.test.ts`         | webhook replies and read APIs, including ordering, late balls and corrections |
| `tests/poll.test.ts`        | repeated and stale polls, provider errors, timeouts, stopping                 |
| `tests/restart.test.ts`     | the real server is force-stopped and restarted on the same database           |
| `tests/concurrency.test.ts` | simultaneous webhook requests to one instance                                 |

## Assumptions and key design decisions

[DESIGN.md](DESIGN.md) explains the reasons and trade-offs.

**Key decisions**

- **One internal shape, one save path.** Push and poll data are validated, converted to the same shape and saved by the same `ingest()` function.
- **SQLite.** No database server to run, with transactions and unique keys.
- **Newer data only.** A score applies only if `(sequence, revision)` is greater for the same provider. A ball changes only for a greater `revision`. The database checks this as part of the write.
- **Score and balls are separate.** A stale score can still deliver a useful late ball.
- **Safe push retries.** The `deliveryId` and its data are saved in one transaction.
- **Configured primary provider.** The read API shows only that provider (A by default). Providers are never merged, and their sequences are never compared. There is no automatic failover.

**Assumptions and limits**

- One running aggregator instance. Running several is not tested.
- If a provider sends different data under the same version, the first saved copy is kept and a warning is logged.
- A ball correction replaces only its `text` and `revision`.
- Any newer status is accepted. Cricket values are not checked for sense, and `overs` is stored unchanged.
- There is no webhook authentication, caching, poll backoff or database migration.

## Project layout

```
src/
  config/      settings and match mappings
  domain/      validation schemas and types
  adapters/    provider payloads to one internal shape
  db/          connection, schema, seed, queries
  ingestion/   saving rules and poller
  api/         app, routes, error handling
  server.ts    startup and shutdown
mocks/         push and poll providers
tests/
Dockerfile     one image for the app, mocks and tests
compose.yaml   how the containers run and connect
```

## Troubleshooting

| Problem                                                                             | Fix                                                                                                            |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Tests or app crash at startup (Windows exit code 3221225477)                        | Check `node -v` against the requirement above, then run `npm ci` again                                         |
| `EADDRINUSE`                                                                        | Another process is using the port. Stop it or change the port.                                                 |
| `poll failed` warnings                                                              | Start the poll mock. The aggregator keeps serving saved data.                                                  |
| Push mock reports only duplicates                                                   | Use a new database file                                                                                        |
| Poll mock restarted but B's score does not change                                   | Its older scores are stale for the saved database. Use a new database file (Docker: `docker compose down -v`). |
| Docker reports that a port is already in use                                        | Stop any local app or mock using port 3000 or 4000                                                             |
| Docker cannot find the `live-match-aggregator` image, or code changes do not appear | Run `docker compose build`                                                                                     |
