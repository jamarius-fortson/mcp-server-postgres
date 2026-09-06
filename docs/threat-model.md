# Threat model

Scope: `mcp-server-postgres` as it exists on the `production-readiness` branch.
This describes what the server does and does not defend against, in terms of its
actual code paths. Where a threat was open in the audited version, the
reproduction is quoted rather than described — every "before" line below is
output that was observed, most of it against a real PostgreSQL 16.15.

The one-line summary: **this server is a guardrail on top of database
permissions, not a replacement for them.** Several threats below close only
partially, and the mitigation for those is a PostgreSQL role scoped to the tier.

---

## 1. Assets

| Asset | Why it matters |
|---|---|
| Row data in the connected database | The thing the server exists to read. May include whatever the operator has listed in `MASKED_COLUMNS`, which implies they consider it sensitive. |
| Schema and its integrity | Tables can be dropped, altered or truncated. Loss here is not recoverable from within the server. |
| The database credential in `DATABASE_URL` | Grants everything the database role is allowed to do, independent of any tier configured here. |
| The database's availability | A single unbounded query can exhaust memory on the client, the server or PostgreSQL. |
| The audit record | The only evidence of what an agent asked the database to do. |
| DDL confirmation tokens | Each one is a bearer authorisation to execute a specific, already-validated DDL statement. |
| Files readable by the PostgreSQL server process | Reachable through `pg_read_file`, `lo_import` and friends — these run inside PostgreSQL, not inside this process. |

## 2. Trust boundaries

```
     UNTRUSTED                     |  SEMI-TRUSTED         |  TRUSTED
                                   |                       |
  model-authored tool arguments    |   this process        |   PostgreSQL
  (sql, params, page_size, token)  |                       |
                                   |                       |
  ---------- boundary A -----------+---- boundary B -------+
```

**Boundary A — MCP client to server.** The crossing that matters. Everything
arriving over stdio is caller-controlled: `sql`, `params`, `page_size`, `token`,
schema and table names. In practice a language model writes these, possibly
influenced by content it read earlier, so they are not merely untrusted but
*plausibly adversarial while looking entirely reasonable*. There is no
authentication at this boundary and none is possible: the transport is the
stdin/stdout of a process the client forked. Whoever can spawn the process is
already the client.

**Boundary B — server to PostgreSQL.** Crossed at exactly one place,
`SqlGateway.dispatch()`. Everything past it executes with the full privileges of
the `DATABASE_URL` role.

Explicitly **outside** the model:

- The host running the server. If it is compromised, `DATABASE_URL` is
  readable and this server is irrelevant.
- The MCP client itself. A malicious client is the operator.
- PostgreSQL's own security. Assumed to enforce whatever the role grants.
- Transport security to the database — that is `sslmode` in the connection
  string, not something this code manages.

## 3. Threats

Status key: **closed** — structurally prevented here; **partial** — narrowed,
with a residual path named; **open** — not addressed.

| # | Threat | Before (observed) | Now | Mechanism |
|---|---|---|---|---|
| T1 | Caller executes a write or DDL above its tier by routing SQL through a tool that does not validate | READ_ONLY dropped a table via the `transaction` tool. Live: `victims exists before: 1` → `executeTransaction returned normally` → `victims exists after: 0` | **closed** | `dispatch()` accepts only a `ValidatedStatement`; there is no method taking a raw string. Original source had exactly one `validate()` call, at `index.ts:144`. ADR 0001 |
| T2 | Caller smuggles a second statement past the tier check | READ_ONLY created a schema. Live: validator `ACCEPTED` `SELECT 1 LIMIT 1; CREATE SCHEMA evil`; `schema 'evil' exists after: 1`. The driver's error `schema "evil" already exists` proved it ran twice | **closed** | Validator rejects any semicolon that is not the final token; the lexer runs first, so a semicolon inside a literal is not stacking |
| T3 | Caller escalates via a data-modifying CTE or a locking read | `WITH x AS (DELETE … RETURNING id) SELECT …` passed READ_ONLY; `isReadOperation()` only tested `startsWith("WITH")`. `SELECT … FOR UPDATE` also read as a read | **closed** | Classification scans all tokens and resolves upward: any INSERT/UPDATE/DELETE/MERGE ⇒ WRITE, any CREATE/ALTER/DROP ⇒ DDL, `FOR UPDATE` ⇒ WRITE, `SELECT … INTO` ⇒ DDL |
| T4 | Caller hides the leading keyword behind a comment | `/* harmless */ DELETE FROM public.users` was not recognised as a write, so the WHERE requirement never fired | **closed** | Comments are dropped during tokenization; no rule sees them |
| T5 | A single typo in deployment configuration disables every check | `PERMISSION_TIER=READONLY` matched neither tier branch in `enforceTier()`, so no check fired — verified by reading the original `validation.ts`, where both branches test for an exact tier value | **closed** | `loadConfig()` rejects an unrecognised tier at startup; `SQLValidator` rejects one at construction. The server refuses to start |
| T6 | Unbounded result set exhausts memory | A read whose text merely contained `LIMIT` skipped the wrapper. Live, for `SELECT 1 AS credit_limit`, the driver received it raw with no LIMIT — and an unbounded `SELECT COUNT(*) FROM (…)` besides | **closed** | Every read is wrapped unconditionally in `SELECT * FROM (…) AS mcp_page LIMIT $n OFFSET $n+1`; `page_size` is clamped to `MAX_ROWS` |
| T7 | Caller destroys a table with an unbounded write | `WITH ids AS (…) DELETE FROM public.users` skipped the WHERE requirement via `startsWith` | **closed** | The unbounded-write rule walks tokens and covers the CTE form |
| T8 | A DDL confirmation token is guessed, replayed or accumulated | 32 bits of entropy sliced from a UUID, never swept, unbounded in number, and still valid after a failed execution | **closed** | 24 random bytes from `node:crypto`, constant-time compare, consumed *before* execution so it is single-use regardless of outcome, swept on expiry, capped by `MAX_PENDING_DDL`, and re-validated against the current tier at confirmation |
| T9 | Actions reach the database with no record | `logAudit` was called only inside `query()`; transactions, DDL, introspection and *all* failures emitted nothing | **closed** | Auditing happens inside `dispatch()`, so every statement that reaches the driver is recorded, errors included, with provenance and tier |
| T10 | Masked columns leak through a path that does not mask | Configured PII came back in the clear through the `transaction` tool | **partial** | Masking moved into `dispatch()`, so every row-returning path is masked. Residual: masking is by **column name on returned rows** — `SELECT substr(ssn,1,3) AS x` returns unmasked data under a different name, and EXPLAIN output is exempt by design and can contain literal values |
| T11 | `EXPLAIN ANALYZE` used as an execution primitive | The `explain` path never validated, and nested `EXPLAIN` inside `EXPLAIN` — invalid SQL whose error was swallowed, so `analyze` was parsed and ignored | **closed** | `explain` validates like any other statement, and `analyze` is refused for anything that is not a READ, because `EXPLAIN ANALYZE` executes |
| T12 | Caller reads the system catalog to map the database | Substring scan for `pg_catalog`, defeatable and simultaneously prone to false positives on literals | **partial** | Token-based; `pg_catalog` is refused below ADMIN. Residual: `information_schema` is **not** restricted, and the server's own introspection tools expose schema, columns, indexes and foreign keys at every tier by design |
| T13 | Caller reads files on the database server via SQL functions | Substring scan | **partial** | Denylist (`pg_read_file`, `pg_read_binary_file`, `pg_ls_dir`, `pg_stat_file`, `lo_import`, `lo_export`, `dblink`, …) enforced on tokens below ADMIN. **Denylists are never complete.** The real mitigation is the database role — see §4 |
| T14 | SQL injection through the server's own SQL construction | — | **closed** | `dispatch()` interpolates only the validated statement text and placeholder *indices*; parameter values are always bound. `tests/architecture.test.ts` asserts against the source that no other interpolation appears on a SQL-building line |
| T15 | "Internal" provenance used to smuggle caller text past the validator | — | **closed** | `trustInternal()` accepts only strings present in the frozen `INTERNAL_SQL` registry; a constructed string is refused. Values are always bound parameters |
| T16 | A future tool handler forgets to validate | 3 of 4 paths had already forgotten | **closed** | There is no API that executes a string. `tests/architecture.test.ts` fails if a second driver call site appears or if `assertValidated` stops preceding it |
| T17 | Caller exhausts the connection pool or runs a query forever | — | **partial** | `STATEMENT_TIMEOUT_MS` is set as a connection option (default 30s) and the pool is bounded by `DB_POOL_MAX`. Residual: no per-caller rate limiting or concurrency budget of any kind |
| T18 | DNS rebinding against the MCP transport (GHSA-w48q-cv73-mx4w) | — | **closed for this deployment** | The advisory concerns the SDK's HTTP/SSE transports. `index.ts` connects only `StdioServerTransport` and the process listens on no socket; `tests/architecture.test.ts` asserts `index.ts` is the only file importing the SDK. Recorded in `audit-allowlist.json` with a review date, because it applies immediately if the transport ever changes |

## 4. What remains open

These are not oversights; they are the boundary of what this design can do.

**No notion of a caller.** Tiers are per-deployment. There is no end user, no
session identity, no row-level or column-level policy. A deployment cannot
express "this caller may read these rows". Anything needing that must put it in
PostgreSQL with row-level security, or in front of this server.

**The database role is the real control.** Every "partial" above ends at the
same place. A `READ_ONLY` deployment whose `DATABASE_URL` is a superuser is one
validator bug away from an incident, and the validator is a tokenizer that does
not fully understand SQL (ADR 0002). **Grant the connection role only what the
tier needs.** For `READ_ONLY` that means `CONNECT`, `USAGE` and `SELECT`, and no
more — at which point T13 closes properly, because the function is refused by
PostgreSQL rather than by a list maintained here.

**Rejection of valid SQL is the expected failure direction.** An unrecognised
statement is `UTILITY`, which only `ADMIN` may run. This is deliberate, and it
means legitimate queries will sometimes be refused — a column or CTE named
`truncate` is rejected outright.

**Audit records are stdout and nothing more.** Emitted via `pino`. No separate
sink, no shipping, no retention, no tamper-evidence, no integrity protection.
Anything that can write to the process's stdout can forge a record. The
`AUDIT_LOG_PATH` setting the audited version advertised was removed rather than
implemented, because nothing ever wrote to it.

**Prompt injection is not addressed and cannot be here.** If a model is
persuaded by content it read to issue a destructive statement, that statement
arrives at boundary A looking exactly like a legitimate one. The tier is the
only thing standing in the way, which is the argument for running at the lowest
tier that does the job. The two-phase DDL flow is the one place a human is put
back in the loop, and it covers DDL only.

**No performance or load testing.** No latency, throughput or
concurrency figure is claimed anywhere. "One round trip per read" is asserted by
a test that counts statements sent to a fake driver, not by a benchmark.

**One PostgreSQL version, one Node version.** Exercised against
`postgres:16-alpine` (16.15) and Node 24.18.0 only. The catalog queries need
9.4+ for `unnest(…) WITH ORDINALITY`; `engines` claims Node >=18. Neither
broader claim is tested.

**The default test run does not touch a database.** `npm test` is 182 offline
tests; the 13 integration tests skip silently without `TEST_DATABASE_URL`. A
regression in the `pg_catalog` SQL would pass locally. CI closes this by running
them against a service container and failing if any test is skipped
(`scripts/assert-integration-ran.mjs`), but a developer running only `npm test`
is not protected.
