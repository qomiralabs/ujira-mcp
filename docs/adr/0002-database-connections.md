# ADR 0002: how the services connect to Render Postgres

- Status: accepted
- Date: 2026-12-04
- Issue: #89
- Scope: the connection paths, the pool sizes and the idle rules of `src/db`, for the Railway service `ujira-mcp` and the Render Postgres `ujira-db`
- Builds on: [ADR 0001](0001-product-base.md) section 17 (the database host is Render Postgres) and the spike in [`docs/spikes/render-postgres.md`](../spikes/render-postgres.md)

## 1. Problem

The service on Railway talks to a Render Postgres in the same metro. Three questions were open:

1. Should the app keep going through Render's PgBouncer, or connect directly like the worker and the migrator?
2. Are the pool sizes right for the plan's connection limit?
3. What does the tenant transaction, the unit every request pays, cost from the app's own host, and does it cross the 20 ms p50 revisit signal of ADR 0001 section 16?

## 2. Options

| Option                                                                       | For                                                                                                                                                                   | Against                                                                                                                                                                                         |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. App through PgBouncer on 6432, worker and migrator direct on 5432 (today) | The pooler caps the server backends the app can take, whatever the instance count. No measurable latency cost. Nothing in the app's path needs a session (section 6). | Two paths to reason about. A client connection to the pooler still costs a TLS handshake and a login, so the pool must keep its connections (section 3).                                        |
| B. Every login direct on 5432                                                | One path. Session features available everywhere.                                                                                                                      | Every app connection of every instance is a server backend on a 256 MB instance with 100 connections. A second instance during a deploy doubles it. No latency gain was measured to pay for it. |
| C. Every login through PgBouncer                                             | One path, the fewest backends.                                                                                                                                        | Impossible: Graphile Worker's LISTEN is not delivered through it (measured) and the migration tool's session advisory lock cannot be held through it.                                           |

## 3. Decision

- Keep option A. `UJIRA_DB_APP_URL` (and the reader, which falls back to it) on PgBouncer, port 6432. `UJIRA_DB_WORKER_URL` and `UJIRA_DB_MIGRATOR_URL` direct, port 5432. `src/db/config.ts` already refuses 6432 and 6543 for the worker and the migrator.
- Keep `UJIRA_DB_POOL_SIZE` at its default of 5 and `UJIRA_WORKER_CONCURRENCY` at 4. The measured use is 12 connections of 103, and the worst case below stays under the limit with a second instance running.
- Change how long pools keep idle connections. pg closes one after 10 s by default, and from Railway the next transaction then pays about 220 ms to open a new one. Every pool now keeps an idle connection for 60 s, the app pool keeps one connection open however quiet it gets, and every connection has TCP keepalive after 30 s. This ships in the same pull request (`poolSettings` in `src/db/database.ts`).
- Do not move either host. The tenant transaction from Railway, derived from the in container probe, is about 18 ms p50, under the 20 ms signal (section 9). The margin is thin, so the in container spike is still to be run (section 11).

## 4. Interfaces

- `poolSettings(role, connection)` in `src/db/database.ts` returns `max`, `min`, `idleTimeoutMillis`, `keepAlive` and `keepAliveInitialDelayMillis` for one role. `min` is 1 for `app` and 0 for the others. `IDLE_TIMEOUT_MS` is 60000 and `KEEP_ALIVE_DELAY_MS` is 30000.
- `node dist/db/spike-cli.js [--samples N]` now also prints, per path, the time to open a fresh connection (`spike: connect`), whether two client connections land on one server backend (`spike: sharing`, true only through a transaction pooler), and the server's connection limit with the connections each of our logins holds (`spike: connections`; any other login is summed into `other` and never named).
- No variable is added or renamed.

## 5. Failure modes

| Failure                                                        | What happens                                                                                                                                                                        |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The pooler or a network device drops a kept idle connection    | pg emits the error on the pool, the existing listener counts it, the pool drops the connection and the next transaction opens a new one. Keepalive makes a silent drop less likely. |
| Render restarts or fails over the database                     | As before: in flight transactions fail as `unavailable`, kept connections are dropped and replaced on demand.                                                                       |
| PgBouncer's own pool for `ujira_app` is full                   | Transactions wait in PgBouncer, then the pool's acquire or the statement timeout answers 503. Its size is Render's and not visible to us; the observed server connections were 2.   |
| A session level statement reaches the app path                 | Refused before it is sent by the guard in `src/db/session-state.ts`, as before. On this path it would reach another client: the spike measured two clients sharing one backend.     |
| A process holds more connections than the budget check counted | No longer: the check counts every pool the configured roles open, as server backends (section 7).                                                                                   |

## 6. What PgBouncer in transaction mode breaks, and where the code stands

Render reports the pooler as `pgbouncer` for this instance (API, `connectionPool`). Its mode is not exposed, so it was measured: two client connections on 6432, one statement each in turn, were served by the same backend, which only a transaction or statement pooler does; and the tenant transaction (three statements) worked through it, which a statement pooler refuses. So it is transaction mode.

| Feature                        | In the code                                                                                                                                                                                                                                  | Under transaction mode   |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| Session level `SET`            | None. Tenant settings and timeouts are `set_config(..., true)`, transaction local. `assertNoSessionState` refuses anything else. The `ujira_app` role defaults (`alter role ... set`) apply at backend login, and PgBouncer pools per login. | safe                     |
| LISTEN                         | Graphile Worker only, on the worker's direct connection. The config refuses a pooler port for the worker.                                                                                                                                    | breaks, not used on 6432 |
| NOTIFY                         | Sent inside transactions (Graphile's job insert trigger). Delivered at commit through the pooler: measured 284 ms from the laptop.                                                                                                           | safe                     |
| Named prepared statements      | None on the app path: pg sends unnamed statements unless a query is given a name, and Kysely never names one. Graphile Worker names its statements, on 5432 only.                                                                            | safe on 6432             |
| Advisory locks                 | App code uses only `pg_advisory_xact_lock` (`repositories/entry-points.ts`, twice in `repositories/tenancy.ts`), released at commit. The migration tool's session lock runs on 5432.                                                         | safe                     |
| Cursors held across statements | `streamQuery` throws. No `WITH HOLD` cursor, no temporary table.                                                                                                                                                                             | safe                     |

## 7. Pool sizes against `max_connections`

The instance reports `max_connections` 103: the plan's 100 plus Render's reserved. `CONNECTION_BUDGET` gives this deployment 30.

What one container opens today, with the defaults and `UJIRA_ROLES` unset (web and worker in one process). Pools open connections only when used, so these are ceilings.

| Opened by                              | App pool, 6432 | Reader pool, 6432 | Worker pool, 5432 | Total |
| -------------------------------------- | -------------- | ----------------- | ----------------- | ----- |
| Web role database                      | 5              | 2                 | 5                 | 12    |
| Deep health probe database             | 5              | 2                 | 5                 | 12    |
| Worker role database                   | 5              | 2                 | 5                 | 12    |
| Graphile Worker (concurrency 4 plus 2) |                |                   | 6                 | 6     |
| Per container                          | 15             | 6                 | 21                | 42    |

- Server backends: the 21 direct ones, plus whatever PgBouncer opens for `ujira_app`, which is bounded by its own pool and not by ours.
- During a deploy two containers overlap: 42 direct, plus the migration step (1 for the migrator, 2 for the queue install), plus Render's own (7 observed), plus PgBouncer's. About 52 before PgBouncer's share, under 100.
- Measured now (2026-12-04 08:59 UTC): 12 in use. `ujira_app` 2 (PgBouncer's server connections), `ujira_worker` 2, `ujira_migrator` 1 (the spike itself), other 7.
- The startup check (`src/server/connection-budget.ts`, before the migrations run) counts server backends for every pool the configured roles open: each database's pools that reach the server directly, the job runner's pool, and the migration step's 1. With the defaults that is 5 + 5 + 5 + 6 + 1 = 22 of the 30. A pool on the pooler port counts 0, so an app URL pointed at 5432 counts its app and reader pools too. `UJIRA_DB_POOL_SIZE` 8, or `UJIRA_WORKER_CONCURRENCY` 16 with the default pools, refuses to start, naming each share. A Postgres on loopback is not checked: it has no pooler and limits of its own. The settings loader keeps its own check for one database and the migration step, in the same terms, for the commands that open one database.
- Until one database is shared per container (section 12), the ceiling stays 21 direct plus the migration step; the check now says so rather than undercounting.

## 8. Test strategy

- `src/db/pool-settings.test.ts`: the app pool keeps one connection, every other pool keeps none, every pool keeps idle connections for longer than pg's 10 s and has keepalive, and `min` never exceeds `max`.
- `src/db/spike-cli.test.ts`: the connection sample cap and the connection line, including that a login that is not ours is never named.
- `src/db/spike-run.test.ts`: against the test Postgres, the new lines are printed, and on a plain Postgres two clients never share a backend.
- The existing connection tests (`database-connections.test.ts`) still end real backends under the pools and check the process survives.

## 9. Evidence

All numbers are from 2026-12-04. Nothing here was written to the database: the spike runs reads, LISTEN and NOTIFY on a channel named for the run, and the tenant transaction uses random identifiers and reads its own context back.

From the laptop (WSL, far outside the region), `spike-cli.js --samples 300`, 08:44 to 08:59 UTC:

| Measure                                   | p50                      | p95        | Kind     |
| ----------------------------------------- | ------------------------ | ---------- | -------- |
| `select 1`, app on 6432                   | 192.44 ms                | 269.18 ms  | measured |
| `select 1`, worker on 5432                | 217.58 ms                | 343.29 ms  | measured |
| `select 1`, migrator on 5432              | 214.70 ms                | 618.07 ms  | measured |
| New connection, app on 6432 (n=20)        | 1724.38 ms               | 2664.80 ms | measured |
| New connection, worker on 5432 (n=20)     | 2167.64 ms               | 3370.20 ms | measured |
| New connection, migrator on 5432 (n=20)   | 2516.68 ms               | 4522.10 ms | measured |
| Tenant transaction, app on 6432           | 621.34 ms                | 1197.55 ms | measured |
| Tenant transaction, worker on 5432        | 624.30 ms                | 911.51 ms  | measured |
| LISTEN on the worker, NOTIFY from the app | delivered in 284.52 ms   |            | measured |
| LISTEN through PgBouncer                  | not delivered within 3 s |            | measured |
| Two clients on 6432 share one backend     | yes; on 5432 no          |            | measured |

The tenant transaction is three round trips (`begin` with the context, the read, `commit`) on either path, and PgBouncer adds nothing measurable. Opening a connection costs several round trips more on either path.

From the Railway container itself. `railway ssh` needs an SSH key registered with Railway, and none is, so the spike could not run there. Instead the service's own deep health check was sampled: `/healthz/deep` reports the time of its database probe, an empty transaction on the app pool through PgBouncer, `begin` with the timeouts and then `commit`, which is two round trips. 08:31 to 08:51 UTC:

| Measure                                                                     | p50    | p95    | n   | Kind                               |
| --------------------------------------------------------------------------- | ------ | ------ | --- | ---------------------------------- |
| Probe on a kept connection (sampled every 5.5 s)                            | 12 ms  | 15 ms  | 120 | measured, whole milliseconds       |
| Probe after the pool let its connection go (sampled every 15 s)             | 233 ms | 275 ms | 20  | measured                           |
| Opening a connection to PgBouncer from Railway                              | 220 ms |        |     | derived: the two rows above        |
| Tenant transaction from Railway (three round trips against the probe's two) | 18 ms  | 23 ms  |     | derived, an upper bound: see below |

The probe's time also holds the pool checkout and shares the event loop with the chain RPC probe that runs beside it, so 6 ms a round trip is an upper bound. Region: Railway `us-east4-eqdc4a` and Render `virginia`, both Ashburn. Plan: Render `basic_256mb`, Postgres 17.12.

The idle change, from the laptop with the production logins, an empty transaction on the app pool:

| Transaction           | pg defaults (development) | This change |
| --------------------- | ------------------------- | ----------- |
| First, new connection | 3612 ms                   | 3374 ms     |
| Back to back          | 408 ms                    | 406 ms      |
| After 15 s idle       | 1965 ms                   | 446 ms      |
| After 30 s idle       | 2063 ms                   | 431 ms      |

## 10. Rollout and rollback

- The pool change ships with the next deploy and needs no variable. After it, the 15 s sampling of `/healthz/deep` should read close to the 12 ms of a kept connection rather than 233 ms.
- Rollback is the previous image. No schema, no data and no variable is involved.

## 11. Why the other options lost, and what stays open

- B gains nothing measurable and spends server backends on a 256 MB instance.
- C cannot carry the worker or the migrator.
- Still open: the in container spike, `node dist/db/spike-cli.js --samples 300` through `railway ssh`, to replace the derived 18 ms with a measured number. It needs a person to register an SSH key with Railway.

## 12. Consequences and follow up

- A quiet service no longer pays a new connection on its next request. Each container keeps up to three idle client connections to PgBouncer (one per database it opens), which cost the server nothing, and direct connections stay open up to a minute after use, within the ceilings in section 7.
- Done in #263: the budget check counts server backends (the direct pools and the job runner) for every pool the roles open, rather than one database's pools.
- Follow up, #263: one database per container, shared by the web role, the deep health probe and the worker role, closed once when the process stops. That brings the direct ceiling per container from 21 to 11.

## 13. Revisit when

- the in container tenant transaction p50 exceeds 20 ms: move the database or the app so they share a region, as ADR 0001 section 16 says;
- Render changes the pooler's mode or exposes its pool size;
- the service runs more than one container in steady state: divide the pool sizes, do not add them;
- `spike: connections` shows our logins above 30.
