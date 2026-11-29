# Design

One Node.js process (TypeScript, Fastify, Zod) with one database.

```
A (push) → webhook ┐
                   ├→ validate → adapter → ingest() → SQLite → read API
B (poll) → poller  ┘
```

Both paths convert payloads to one shape, `ProviderUpdate`, and share `ingest()`, so the saving rules exist once.

Besides the four read routes, the only added route is `POST /webhooks/provider-a`, which receives A's events.

## Database choice

SQLite (`better-sqlite3`): no server to run, with the transactions, unique keys and conditional upserts that correctness relies on. It uses WAL mode and `synchronous = FULL`, which syncs each commit so acknowledged writes can survive power loss if the disk honours the sync (not tested). The driver is synchronous: simple, but a slow query or sync blocks the process. For several app servers I would use Postgres.

## Data model

| Table              | Key                      | Holds                        |
| ------------------ | ------------------------ | ---------------------------- |
| `matches`          | match id                 | primary provider             |
| `provider_matches` | provider, their id       | our match id                 |
| `deliveries`       | provider, delivery id    | normalised push payload      |
| `scores`           | match, provider          | latest score and its version |
| `balls`            | match, provider, ball id | latest revision of each ball |

Providers are stored separately and never merged. No version history is kept. Database constraints back up Zod validation. Mappings are seeded from config at startup. The seed may change the primary provider but rejects a changed mapping, because stored versions belong to the old feed.

**Version rules.** A score applies only if `(sequence, revision)` is strictly greater for that provider. A ball changes only for a greater `revision`. The comparison is part of the write (`ON CONFLICT DO UPDATE ... WHERE`), so there is no gap between check and save. Score and balls are checked separately: a stale score can carry a useful late ball. Commentary is ordered by `sequence`, then ball id. Gaps are allowed. `occurredAt` and `asOf` never decide a winner.

## Concurrency

**This assumes one running instance.** `ingest()` is synchronous, so each call finishes before the next starts in that process. Each call is a `BEGIN IMMEDIATE` transaction. Tests send simultaneous requests to one instance; they do not show that several instances are safe.

## Idempotency

For push, one transaction records `(provider, deliveryId)` and applies the data. If either fails, both roll back and a retry can succeed. A repeated id changes nothing. If its stored fields differ, it is still ignored and a warning is logged (dropped fields such as `occurredAt` are not compared). Polls have no delivery id: repeats are safe because equal or older versions change nothing.

## Push and poll paths

|                      | Push (A)                 | Poll (B)                           |
| -------------------- | ------------------------ | ---------------------------------- |
| Initiated by         | provider                 | us, with a 2 s pause between polls |
| Duplicate protection | delivery id and versions | versions                           |
| Transaction          | whole message            | score and commentary separately    |
| Recovery             | provider retries         | next poll                          |

The next poll is scheduled after the previous one ends, with a 3 s timeout per request. Since B's requests are independent, readers may briefly see a new score without its ball, or the reverse.

## Provider precedence and conflicts

The read API takes score and commentary only from the match's **configured primary provider** (A by default). Until it sends data, status and score are `null` and commentary is empty, even if B has data. Sequences are never compared across providers, and balls are not matched between them.

**There is no automatic failover**; switching is a config change and restart. Failover would need health detection (poll errors for B, a heartbeat or health check for A, which the brief does not define), switching score and commentary together, protection against flapping, and handling a score that appears to move backwards.

If a provider sends **different data under the same version**, the first saved copy wins and a warning is logged. Arrival order then affects the result.

## Failure recovery

| Failure                              | Result                                                                      |
| ------------------------------------ | --------------------------------------------------------------------------- |
| Crash before commit                  | That transaction saves nothing. A push retry applies it; B is polled again. |
| Crash after commit, before reply     | The provider should retry the same id, which is a duplicate.                |
| Database error during push           | 500 without internal details; the provider should retry.                    |
| Poll error, timeout or invalid reply | Nothing from it is saved. The last good data stays and polling continues.   |
| Restart on the same database         | Scores, balls and delivery ids remain.                                      |

**A 200 means processing finished and anything needing saving is committed**, not that data changed. After a 5xx or no reply, the provider must retry. On shutdown, the server closes and pollers stop before the database closes.

While the primary is down, its saved data may become old. `scoreUpdatedAt` is when the latest applied score was saved. It is not a health signal, since it also stays unchanged during a break in play.

## Caching

There is none: every read queries SQLite. Under load I would add a cache of about one second for score and commentary, accepting that much extra staleness, plus `ETag`/304 to save bandwidth. An `ETag` saves database work only if its version is cheaper to check than building the reply.

## First bottleneck

I **expect** repeated full-commentary reads: replies grow as a match goes on, and querying and serialising them shares one thread with ingestion. I have not load tested this. I would first measure response time, event-loop delay and database time.

## Scaling to hundreds of matches and heavy reads

None of this is built.

- **Reads:** paginate and cache, then add stateless read servers. Incremental commentary needs a change number that rises on every insert or correction; a cursor on ball `sequence` would miss late balls and corrections.
- **Database:** Postgres with a standby. Retest concurrency, including lock ordering for multi-ball transactions.
- **Push:** run several webhook instances. If bursts exceed write capacity, add a durable queue partitioned by match. A reply would then mean "durably accepted", not "saved".
- **Poll:** lease matches to workers. Leases can overlap after failures, so database rules must still handle duplicate polls. Add backoff with jitter, respect rate limits and stop polling finished matches.
- **Subscribers:** SSE or WebSockets through pub/sub, with catch-up after reconnecting.
- **Operations:** metrics and alerts for feed lag, last successful poll, errors and version conflicts.

## Assumptions and limits

- `sequence` may be 0; ball sequences need not be unique.
- **A ball correction replaces only `text` and `revision`.** Corrections to its sequence, innings, over or ball are not reflected.
- Any newer status is accepted, including `completed` back to `live`.
- Cricket values are not checked for sense; `overs` is stored unchanged.
- Unknown fields are dropped, so a misspelled optional field is ignored if the rest is valid.
- One invalid ball rejects B's whole commentary reply, which can block newer balls until fixed.
- Polling has no backoff, delivery records are never cleaned up (any cleanup must outlast provider retries), and the webhook has no authentication.
- A conflict warning may be logged for a transaction that later rolls back.
- Adding a provider means editing `ProviderUpdate`: I chose stricter type checks for the two fixed providers over easier extension.
- There are no migrations, and removing a match from config does not delete it.
