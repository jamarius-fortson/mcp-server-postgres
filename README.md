# mcp-server-postgres

[![CI](https://github.com/jamarius-fortson/mcp-server-postgres/actions/workflows/ci.yml/badge.svg?branch=production-readiness)](https://github.com/jamarius-fortson/mcp-server-postgres/actions/workflows/ci.yml)

An MCP server that lets a language model run SQL against PostgreSQL through a
single validating choke point, where a per-deployment capability tier decides
which kinds of statement are allowed to pass.

There is one function in this codebase that calls the database driver, it
accepts nothing but a statement object the validator alone can construct, and
every tool — reads, writes, transactions, `EXPLAIN`, DDL and the server's own
introspection — goes through it. That is the whole design, and the rest of this
page is what follows from it.

---

## Contents

- [Architecture](#architecture)
- [The idea: make the invariant a type](#the-idea-make-the-invariant-a-type)
- [What was fixed](#what-was-fixed)
- [Capability tiers](#capability-tiers)
- [Validation rules](#validation-rules)
- [Bounded reads](#bounded-reads)
- [Two-phase DDL](#two-phase-ddl)
- [Auditing](#auditing)
- [Tools](#tools)
- [Configuration](#configuration)
- [Getting started](#getting-started)
- [Tests](#tests)
- [Limitations](#limitations)
- [Design records](#design-records)

---

## Architecture

Every arrow into PostgreSQL passes through `dispatch`. There is no second one.

```mermaid
flowchart TD
    client["MCP client (a language model)"]
    entry["index.ts - StdioServerTransport<br/>the only file importing the MCP SDK"]
    tools["tools.ts - tool dispatch<br/>zod argument schemas only<br/>no SQL knowledge, no driver access"]
    nl["nl.ts - provider seam<br/>no provider registered: returns an error"]

    client -->|"JSON-RPC over stdio"| entry
    entry --> tools
    tools -->|"nl_query"| nl
    nl -.->|"if one is ever registered, its SQL<br/>re-enters here as caller text"| validate
    tools -->|"caller SQL"| validate
    tools -->|"schema_inspect / list_tables / describe_table"| trust

    subgraph V ["validation.ts - the only producer of ValidatedStatement"]
        validate["SQLValidator.validate()"]
        lexer["sql-lexer.ts: tokenize<br/>comments dropped, literal bodies discarded"]
        rules["classify READ / WRITE / DDL / UTILITY<br/>then RULE-01..06 and the tier check"]
        trust["trustInternal()<br/>accepts only strings already in the<br/>frozen INTERNAL_SQL registry"]
        validate --> lexer
        lexer --> rules
    end

    err["ValidationError - nothing is sent"]
    vs["ValidatedStatement<br/>private constructor + symbol brand<br/>cannot be built outside validation.ts"]

    rules -->|"refused"| err
    rules -->|"accepted"| vs
    trust --> vs
    vs --> dispatch

    subgraph G ["gateway.ts"]
        dispatch["SqlGateway.dispatch()<br/>1. assertValidated - re-checks the brand<br/>2. wrap read in a bounded subquery, or prefix EXPLAIN<br/>3. client.query() - the one driver call site<br/>4. mask configured columns<br/>5. emit the audit record, success or error"]
    end

    replica[("read replica")]
    primary[("primary")]
    audit["audit.ts - pino, stdout"]

    dispatch -->|"reads, when a replica is configured"| replica
    dispatch -->|"writes, transactions, DDL,<br/>and reads otherwise"| primary
    dispatch --> audit

    classDef choke fill:#0b3d2c,stroke:#10b981,stroke-width:2px,color:#ecfdf5
    classDef refuse fill:#3d0b0b,stroke:#ef4444,stroke-width:1px,color:#fef2f2
    class vs,dispatch choke
    class err refuse
```

`tests/architecture.test.ts` checks this picture against the source rather than
trusting it: exactly one `client.query(` in `gateway.ts`, `assertValidated`
before it, no driver call in any other file, `pg` imported only by `pool.ts`,
and the MCP SDK imported only by `index.ts`. Add a second door and that suite
goes red.

---

## The idea: make the invariant a type

The interesting part of this repository is not the rule list. It is that
"everything is validated" stopped being a rule.

The audited version had a reasonable validator and called it from exactly one
place — `src/index.ts:144`, the `query` tool. `executeTransaction` passed
`op.sql` straight to `client.query`. So on a `READ_ONLY` deployment:

```
victims table exists before: 1
executeTransaction returned normally
victims table exists after:  0
```

That is real output from the original code against PostgreSQL 16.15. Nothing
clever happened; the transaction tool just never asked the validator.

The small fix is to add the two missing `validate()` calls. That leaves the
cause in place: "remember to validate" is a rule in a person's head, and this
codebase had already forgotten it in three of four paths.

So the fix is shaped differently:

- `validate()` does not return a boolean. It returns a **`ValidatedStatement`** —
  a class with a **private constructor** and a module-private **`Symbol` brand**.
  TypeScript stops you constructing one elsewhere; the brand stops a compiled
  JavaScript caller doing it at run time.
- **`dispatch()` accepts a `ValidatedStatement` and nothing else**, and calls
  `assertValidated()` before it touches the driver.
- **No method anywhere takes a raw string and executes it.** A new tool handler
  cannot forget to validate, because there is nothing to forget with. The
  failure mode is a compile error.

Two consequences fall out of the shape rather than being remembered separately:

- The server's own catalog queries need statements the validator would refuse —
  they read `pg_catalog`. `trustInternal()` handles that, but it accepts only
  strings already present in a **frozen registry** in `internal-sql.ts`, so
  "trusted" provenance can never be granted to caller text. `BEGIN`, `COMMIT`
  and `ROLLBACK` travel that same path, which is why there is one call site and
  not two.
- Auditing, column masking and the unconditional row bound live **at** the choke
  point. They are properties of the architecture, not things each handler
  remembers to do.

The reasoning, and what it costs, is in [ADR 0001](docs/adr/0001-validated-statement-choke-point.md).

---

## What was fixed

Sixteen defects, each reproduced on the original code before it was changed.
The reproduction is the point: a fix with no failing test in front of it is a
claim, not a repair.

| # | Defect | Reproduced as | Now pinned by |
|---|---|---|---|
| 1 | Schema-qualification regex used `[a-zA-Z0-9_]+`, which stops at the dot, so `FROM public.users` captured only `public` and failed the rule's own `.includes(".")` test. **Every table-referencing statement was rejected — the server had never been run.** | `Schema qualification REQUIRED for object 'public'` on a correct query; `30 failed, 4 passed` on first run | `tests/validation.test.ts` (schema qualification), `tests/lexer.test.ts` |
| 2 | **`transaction` and `explain` never called the validator.** A `READ_ONLY` deployment could `DELETE`, `DROP` or `TRUNCATE` through the transaction tool. | Unit: `Expected pattern: not /DROP TABLE/i` / `Received: "BEGIN \| DROP TABLE public.users \| COMMIT"`. Live: table `exists before: 1` → `exists after: 0` | `tests/bypass.test.ts`, `tests/architecture.test.ts`, 3 live re-attempts |
| 3 | **Statement stacking reached PostgreSQL.** `SELECT 1 LIMIT 1; CREATE SCHEMA evil` passed at `READ_ONLY`, skipped pagination (its text contains `LIMIT`) and went raw to the simple query protocol, which ran both statements — twice. | Live: `validator verdict: ACCEPTED`, then `schema "evil" already exists` (proving a second execution), `schema 'evil' exists after: 1` | `tests/validation.test.ts` (stacking), `tests/bypass.test.ts`, live |
| 4 | `nl_query`, the headline pitch, was a **hardcoded string returned as success**. No NL-to-SQL code existed. | Original returned `isError: undefined` with `"Natural Language feature requires LLM integration…"` | `tests/tools.test.ts` (5 tests) |
| 5 | `pg-query-emscripten` was declared and imported by nothing, while the diagram claimed an "AST/Pattern Scan". | `every runtime dependency is imported by the sources` failed, listing `pg-query-emscripten` and `uuid` | `tests/architecture.test.ts` (3 tests) |
| 6 | **Every read ran three times**: `EXPLAIN`, the execution, and an unbounded `SELECT COUNT(*) FROM (<user sql>)`. | `expect(received).toHaveLength(1)` / `received.length: 3` | `tests/gateway.test.ts` (pagination), live |
| 7 | A read whose text merely **contained the substring `LIMIT`** (e.g. a `credit_limit` column) skipped pagination and returned unbounded. This is also what made defect 3 reachable. | Driver received `SELECT 1 AS credit_limit` with no `LIMIT` at all | `tests/bypass.test.ts`, live |
| 8 | `describe_table` advertised foreign keys and index columns; **`foreign_keys` was hardcoded `[]`** and every index's `columns` was `[]`. | `expect(def.foreign_keys.length).toBeGreaterThan(0)` received `0` | `tests/gateway.test.ts`, live against a real composite index and FK |
| 9 | `logAudit` ran only inside `query()`. Transactions, DDL, introspection and **all failures** emitted nothing. | Four failures, each `Number of calls: 0` | `tests/gateway.test.ts` (7 tests) |
| 10 | `explain` parsed an `analyze` flag and ignored it, and nested `EXPLAIN` inside `EXPLAIN` — invalid SQL, swallowed by a `try`/`catch`, so the plan was always empty. | Driver received `EXPLAIN (FORMAT JSON) EXPLAIN (FORMAT JSON) SELECT …` | `tests/bypass.test.ts` (5 tests), live |
| 11 | **An unrecognised `PERMISSION_TIER` failed open.** `READONLY` matched neither branch of `enforceTier()`, so every tier check became a no-op. | `refuses to construct a validator for an unknown tier` — `Received function did not throw` | `tests/config.test.ts` (16 tests), `tests/validation.test.ts` |
| 12 | **Data-modifying CTEs and locking reads counted as reads.** `WITH gone AS (DELETE … RETURNING id) SELECT …` passed `READ_ONLY`, because `isReadOperation()` only tested `startsWith("WITH")`. | `READ_ONLY rejects a data-modifying CTE` and `… rejects SELECT … FOR UPDATE` — neither threw | `tests/validation.test.ts` (7 + 4 tests) |
| 13 | Substring scans were confusable both ways: `/* harmless */ DELETE …` skipped the unbounded-write rule, while `truncate` or `pg_catalog` **inside a string literal** caused false rejections. Parameter checks caught under-supply only. | Six failures, including `rejects a DELETE hidden behind a leading comment` and `does not reject a literal that merely mentions pg_catalog` | `tests/validation.test.ts` (16 tests), `tests/lexer.test.ts` (20) |
| 14 | **Column masking applied only in `query()`**, so configured PII came back in the clear through the transaction tool. `MASKED_COLUMNS=""` produced a list containing one empty string. | Response body contained `123-45-6789` | `tests/bypass.test.ts`, `tests/gateway.test.ts`, live |
| 15 | DDL tokens were **8 hex characters sliced from a UUID (32 bits)**, never swept, unbounded in number, and **still valid after a failed execution**, so they could be replayed. The stored statement was never re-validated. | `expect(8).toBeGreaterThanOrEqual(16)`; a second confirm after a failure did not throw | `tests/ddl.test.ts` (14 tests, injected clock), live |
| 16 | No `LICENSE` despite an MIT badge, no `.env.example` despite a six-row env table, and **zero test files** against a configured jest toolchain. | `npm test` → `No tests found, exiting with code 1` | `tests/architecture.test.ts` (5 hygiene tests) |

### How the headline defects were reproduced

Against the original code (branch `main`, compiled) and a real
`postgres:16-alpine`, tier `READ_ONLY`:

```
--- DEFECT 2: transaction tool bypasses the validator ---
victims table exists before: 1
executeTransaction returned normally
victims table exists after:  0

--- NEW: statement stacking through the query tool ---
validator verdict: ACCEPTED
db.query threw: schema "evil" already exists
schema 'evil' exists after: 1

--- DEFECT 1: schema-qualified SELECT is rejected ---
REJECTED: Schema qualification REQUIRED for object 'public'.
          Use format: schema_name.table_name

--- DEFECT 5 + LIMIT substring: statements actually sent ---
statements the driver received for ONE read: 3
  [1] EXPLAIN (FORMAT JSON) SELECT 1 AS credit_limit
  [2] SELECT 1 AS credit_limit
  [3] SELECT COUNT(*) FROM (SELECT 1 AS credit_limit) AS count_query
```

Two details worth keeping honest. The `schema "evil" already exists` error is
not a failure of the exploit — it is the proof that the text ran twice, once in
the `EXPLAIN` step and once in execution. And defect 11 could not be shown at
run time on the original at all, because defect 1 rejected the `DROP` first, for
the wrong reason; it was confirmed by reading `enforceTier()`, whose two
branches both test for an exact tier value and so match nothing when the value
is misspelled.

---

## Capability tiers

`PERMISSION_TIER` selects what the deployment may do. Anything outside these
four values is a **startup error**, not a fallback.

| Tier | SELECT / EXPLAIN | INSERT / UPDATE / DELETE | CREATE / ALTER / DROP | utility statements, `pg_catalog`, filesystem functions |
|---|---|---|---|---|
| `READ_ONLY` (default) | yes | no | no | no |
| `READ_WRITE` | yes | yes | no | no |
| `DDL_ALLOWED` | yes | yes | via `confirm_ddl` | no |
| `ADMIN` | yes | yes | via `confirm_ddl` | yes |

Classification is by statement, not by leading keyword, and ambiguity resolves
upward:

- `WITH x AS (DELETE …) SELECT …` is a **write**, not a read.
- `SELECT … FOR UPDATE` is a **write**; it takes row locks.
- `SELECT … INTO new_table` is **DDL**; it creates a table.
- Anything unrecognised is `UTILITY`, which only `ADMIN` may run.
- `TRUNCATE` is refused at **every** tier, `ADMIN` included.

---

## Validation rules

| Rule | Rejects |
|---|---|
| Single statement | `SELECT 1; DROP TABLE public.t` — at any tier |
| Explicit columns | `SELECT *` and `SELECT t.*`; `COUNT(*)` is fine |
| Schema qualification | `FROM users`; requires `FROM public.users`. CTE names are exempt |
| Bounded writes | `UPDATE`/`DELETE` with no `WHERE`, including inside a data-modifying CTE |
| Parameter binding | A placeholder count that does not match the supplied parameters exactly; placeholders must run contiguously from `$1` |
| Transaction control | `BEGIN`, `COMMIT`, `SET`, `DISCARD` — the gateway owns transaction state |
| Catalog access | `pg_catalog.*` below `ADMIN` |
| Filesystem functions | `pg_read_file`, `lo_import`, `dblink`, … below `ADMIN` (a denylist — see Limitations) |

Everything runs on **tokens**, not text. Comments are dropped and string literal
bodies discarded before any rule executes, so a semicolon, the word `TRUNCATE`
or the text `pg_catalog` inside a literal is data, and a leading comment cannot
hide the real leading keyword. Why a tokenizer and not a parser is
[ADR 0002](docs/adr/0002-tokenizer-not-parser.md).

---

## Bounded reads

Every read is wrapped, unconditionally:

```sql
SELECT * FROM (<your validated statement>) AS mcp_page LIMIT $n OFFSET $n+1
```

A caller's own `LIMIT` still applies inside the subquery but cannot remove the
server's bound, a column called `credit_limit` cannot disable it, and
`page_size` is clamped to `MAX_ROWS`. Limit and offset are bound parameters,
never interpolated.

One read is one round trip — `has_more` comes from fetching one row more than
the page needs. That is asserted by a test counting the statements handed to the
driver, not by a benchmark; no timing claim is made anywhere in this repository.

`total_count` is `null` unless you pass `include_total_count: true`, which costs
a second full scan and says so in `warnings`. A paginated read with no top-level
`ORDER BY` also gets a warning, because its page boundaries are not stable
between calls.

---

## Two-phase DDL

`query` never executes DDL. It validates the statement, parks it, and returns a
token:

```json
{
  "status": "confirmation_required",
  "token": "T1jK…",
  "expires_at": "2026-09-06T12:10:00.000Z",
  "sql": "CREATE TABLE public.reports (id int)"
}
```

`confirm_ddl` executes it. The token is 24 random bytes from `node:crypto`,
compared in constant time, **consumed before execution** so it is single-use
even when the DDL fails, swept on expiry (`DDL_TOKEN_TTL_MS`), capped in number
(`MAX_PENDING_DDL`), and the stored statement is **re-validated against the
current tier** before it runs.

---

## Auditing

One record per statement that reaches PostgreSQL — reads, writes, transactions,
DDL, `EXPLAIN`, introspection, and failures. Emitted via `pino` to stdout; the
sink is injectable, which is how the tests assert on it.

```json
{
  "level": "INFO",
  "module": "audit",
  "timestamp": "2026-09-06T12:00:00.000Z",
  "session_id": "0f1e…",
  "operation_type": "QUERY",
  "provenance": "client",
  "permission_tier": "READ_ONLY",
  "affected_tables": ["public.users", "sales.orders"],
  "row_count": 8,
  "execution_ms": 12.4,
  "agent_identity": "mcp-server-postgres",
  "outcome": "SUCCESS"
}
```

`provenance` separates caller SQL from the server's own introspection
statements. There is no sink beyond stdout — see Limitations.

---

## Tools

| Tool | Behaviour |
|---|---|
| `query(sql, params, page, page_size, include_total_count)` | Executes one validated statement. DDL returns a confirmation token instead of executing. |
| `nl_query(request, context)` | **Not configured in this build.** Returns an error. See below. |
| `schema_inspect(schema, table)` | Lists tables, or describes one table in full. |
| `list_tables(schema)` | Base tables in a schema. |
| `describe_table(schema, table)` | Columns, indexes with ordered column lists, foreign keys with referenced columns. |
| `explain(sql, params, analyze)` | `EXPLAIN (FORMAT JSON)`. `analyze` is honoured, and refused for non-reads because `EXPLAIN ANALYZE` executes. |
| `transaction(operations)` | One `BEGIN`/`COMMIT` block. Every statement is validated before `BEGIN` is issued. |
| `confirm_ddl(token)` | Executes a prepared DDL statement. |

### nl_query is not implemented

The original README described this project as translating natural language into
SQL. It never did: the handler returned a fixed string and reported success.
There is no way to do that without a language model, and this repository ships
none.

The tool is now an explicit seam. `NlToSqlProvider` in `src/nl.ts` defines the
interface; no provider is registered, so `nl_query` returns:

```
NlProviderNotConfiguredError: nl_query is not configured: no NL->SQL provider is registered.
```

The tool description says the same, so a model is told before it tries. If a
provider is ever registered, its output is treated as caller input — same
validator, same tier, no extra trust. `tests/tools.test.ts` proves that with a
stub provider that tries to return `DROP TABLE public.users` at `READ_ONLY`.

---

## Configuration

All of it is validated at startup; see [`.env.example`](mcp-server-postgres/.env.example).

| Variable | Description | Default |
|---|---|---|
| `DATABASE_URL` | Primary connection string | **required** |
| `PERMISSION_TIER` | `READ_ONLY` \| `READ_WRITE` \| `DDL_ALLOWED` \| `ADMIN` | `READ_ONLY` |
| `READ_REPLICA_URL` | Validated reads route here; writes, transactions and DDL never do | none |
| `DEFAULT_SCHEMA` | Schema assumed when a call omits one | `public` |
| `MAX_ROWS` | Hard upper bound per page; a larger `page_size` is clamped | `100` |
| `MASKED_COLUMNS` | Columns replaced with `[REDACTED]` in result rows | none |
| `SLOW_QUERY_THRESHOLD_MS` | Adds a warning above this duration | `500` |
| `DDL_TOKEN_TTL_MS` / `MAX_PENDING_DDL` | Confirmation token lifetime and cap | `600000` / `16` |
| `DB_POOL_MIN` / `DB_POOL_MAX` | Pool bounds | `2` / `10` |
| `STATEMENT_TIMEOUT_MS` | Applied per connection; `0` disables | `30000` |
| `LOG_LEVEL` | pino level | `info` |

**Set the database role to match the tier.** The tier is a guardrail in this
process; the privileges of the `DATABASE_URL` role are the control that actually
holds. See [the threat model](docs/threat-model.md).

---

## Getting started

```bash
cd mcp-server-postgres
npm install
npm run build
DATABASE_URL=postgresql://user:pass@localhost:5432/db npm start
```

Claude Desktop, in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "postgres": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-server-postgres/dist/index.js"],
      "env": {
        "DATABASE_URL": "postgresql://user:pass@localhost:5432/db",
        "PERMISSION_TIER": "READ_ONLY"
      }
    }
  }
}
```

The server speaks stdio and listens on no port. There is no container image, and
[ADR 0004](docs/adr/0004-no-server-container-image.md) explains why one would
close nothing here.

---

## Tests

```bash
cd mcp-server-postgres
npm test          # 182 tests, 8 suites, fully offline
npm run typecheck # types for sources and tests; this is also the lint
npm run audit:gate # dependency advisories against a dated allowlist
```

`npm test` produces:

```
Test Suites: 8 passed, 8 total
Tests:       182 passed, 182 total
```

Offline means offline: no database, no network, no credentials, no live model
calls. The suites cover the lexer, the validator and tier logic, configuration,
the DDL token flow, audit emission, pagination, masking, tool dispatch, and the
bypass attempts. `pg.Pool` is replaced by a recording stand-in, so the
assertions are about the exact SQL that would have reached the server.

Integration tests need a throwaway PostgreSQL and are **not** part of `npm test`:

```bash
docker compose -f docker-compose.test.yml up -d --wait

TEST_DATABASE_URL=postgresql://postgres:testpw@127.0.0.1:55432/mcptest \
  npm run test:integration

docker compose -f docker-compose.test.yml down -v
```

which produces:

```
Test Suites: 1 passed, 1 total
Tests:       13 passed, 13 total
```

They exist because the `pg_catalog` queries behind `describe_table` are the kind
of SQL that type-checks perfectly and fails at run time. **Without
`TEST_DATABASE_URL` they skip silently** — 13 skipped, exit 0 — so CI sets it
from a service container and fails the job if any test was skipped.

CI (`.github/workflows/ci.yml`) runs three jobs: types + build + offline tests,
the audit gate, and the integration suite against `postgres:16-alpine`. Every
step in it was run locally before it was written.

---

## Limitations

Written down rather than papered over. Several of these are the reason the
threat model calls the database role, not this server, the control that holds.

- **The validator is a tokenizer, not a parser.** It finds token boundaries; it
  does not build a syntax tree. Classification and table extraction are
  keyword-driven, so exotic syntax can be misread. The bias is toward rejection
  — an unrecognised statement is `UTILITY`, which only `ADMIN` may run — but
  **"rejects valid SQL" is a real cost** and some legitimate statements will be
  refused. `libpg_query` would fix this properly; `pg-query-emscripten` was
  removed rather than adopted, because wiring in a multi-megabyte WASM parser
  was a bigger change than could be validated in this pass ([ADR 0002](docs/adr/0002-tokenizer-not-parser.md)).
- **The dangerous-function restriction is a denylist** (`pg_read_file`,
  `lo_import`, `dblink` and a handful more). Denylists are never complete. The
  honest mitigation is a PostgreSQL role scoped to the tier.
- **`TRUNCATE` and transaction-control detection are keyword-based**, so a
  column or CTE named `truncate` is rejected. A false positive, not a false
  negative, but a real usability cost.
- **Masking is by column name on returned rows.** It does not follow a masked
  column through an expression: `SELECT substr(ssn,1,3) AS x` returns unmasked
  data under a different name. It is a convenience against accidental exposure,
  not a security control. **`EXPLAIN` plans are not masked at all** and can
  contain literal values from the query.
- **`information_schema` is not restricted**, only `pg_catalog` is. Any tier can
  enumerate table and column names, and the introspection tools expose that by
  design.
- **No row-level or column-level access control.** Tiers are per-deployment, not
  per-caller. There is no notion of an end user, so nothing here can express
  "this caller may read these rows".
- **Pagination is `LIMIT`/`OFFSET`**, so deep pages get slower, and without a
  top-level `ORDER BY` page boundaries are not stable. The response warns; it
  does not fix it.
- **No performance measurements exist.** "One round trip per read" is asserted
  by a test that counts statements sent to the driver. No latency, throughput or
  concurrency number is claimed anywhere, and no load test has been run.
- **No rate limiting or per-caller concurrency budget.** `STATEMENT_TIMEOUT_MS`
  and `DB_POOL_MAX` are the only backpressure.
- **Audit records go to stdout via `pino`.** No separate sink, no shipping, no
  retention, no tamper-evidence. The old `AUDIT_LOG_PATH` setting was deleted
  rather than implemented, because nothing ever wrote to it.
- **Only exercised against PostgreSQL 16** (`postgres:16-alpine`, 16.15) **and
  Node 24.18.0.** The catalog queries need 9.4+ for `unnest(…) WITH ORDINALITY`;
  `engines` claims Node >=18. Neither wider claim is tested.
- **One open advisory.** `@modelcontextprotocol/sdk` stays pinned at 0.6.x, and
  GHSA-w48q-cv73-mx4w applies to versions below 1.24. It concerns DNS rebinding
  against the SDK's HTTP and SSE transports; this server connects only
  `StdioServerTransport` and listens on no socket. Recorded with that reasoning,
  its residual risk and a review date in
  [`audit-allowlist.json`](mcp-server-postgres/audit-allowlist.json) rather than
  ignored. The server exposes tools only — no resources, no prompts.
- **The default test run does not touch a database.** A regression in the
  `pg_catalog` SQL would pass `npm test` locally. CI catches it; a developer
  running only the offline suite would not.
- **The repository layout is odd** — the package lives in
  `mcp-server-postgres/` inside the repository root. Moving it would produce a
  large, review-hostile diff with no functional benefit. This README is
  canonical; the package README points here, so there is one copy to keep
  honest.
- **Prompt injection is not addressed and cannot be here.** A model persuaded by
  content it read issues a destructive statement that looks entirely legitimate
  at the boundary. The tier is the only thing in the way, which is the argument
  for running at the lowest one that does the job.

---

## Design records

- [ADR 0001 — Make "everything is validated" a type, not a rule](docs/adr/0001-validated-statement-choke-point.md)
- [ADR 0002 — Tokenize the SQL; do not parse it, and do not ship a WASM parser](docs/adr/0002-tokenizer-not-parser.md)
- [ADR 0003 — Use `tsc` as the linter; do not adopt ESLint](docs/adr/0003-tsc-as-the-linter.md)
- [ADR 0004 — Do not ship a container image of the server](docs/adr/0004-no-server-container-image.md)
- [Threat model](docs/threat-model.md) — assets, trust boundaries, 18 threats with what was open before and what remains open

---

## License

MIT. See [LICENSE](LICENSE).
