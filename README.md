# mcp-server-postgres

A capability-tiered SQL gateway that puts PostgreSQL behind a Model Context Protocol server.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Every path to the database goes through one validator, and there is no second path. That is the
whole design. A tool handler cannot forget to validate a statement because it has no way to execute
an unvalidated one.

---

## The choke point

```
MCP client
    |  JSON-RPC over stdio
    v
tools.ts ......... argument schemas, no SQL knowledge, no database access
    |
    v
SQLValidator ..... tokenize -> classify -> apply rules -> ValidatedStatement
    |                                                     (or throw)
    v
SqlGateway.dispatch ...... the only function that calls the pg driver
    |  asserts the statement came from the validator
    |  wraps reads in a bounded subquery
    |  masks configured columns
    |  writes the audit record
    v
pg.Pool -> PostgreSQL
```

`dispatch` accepts a `ValidatedStatement` and nothing else. That class has a private constructor and
a run-time brand check, so it cannot be built outside `validation.ts` — not by a new tool handler, not
by a JavaScript consumer that ignores the types. `tests/architecture.test.ts` asserts against the
source that there is exactly one driver call site and that `assertValidated` runs before it.

This mattered. Before this branch, the `transaction` and `explain` handlers never called the
validator at all, so a `READ_ONLY` deployment could drop a table by routing the SQL through the
transaction tool. Reproduced against PostgreSQL 16 before the fix:

```
tier: READ_ONLY
table public.victims exists before: 1
calling the transaction tool path: db.executeTransaction([DROP TABLE public.victims])
executeTransaction returned normally
table public.victims exists after: 0
```

`tests/bypass.test.ts` now attacks each of those routes and asserts nothing reaches the driver.

---

## Capability tiers

`PERMISSION_TIER` selects what the deployment may do. Anything outside the four values below is a
startup error, not a fallback — an unrecognised tier used to match no branch and disable every check.

| Tier | SELECT / EXPLAIN | INSERT / UPDATE / DELETE | CREATE / ALTER / DROP | utility statements, `pg_catalog`, filesystem functions |
|---|---|---|---|---|
| `READ_ONLY` (default) | yes | no | no | no |
| `READ_WRITE` | yes | yes | no | no |
| `DDL_ALLOWED` | yes | yes | via `confirm_ddl` | no |
| `ADMIN` | yes | yes | via `confirm_ddl` | yes |

Classification is by statement, not by leading keyword, and ambiguity resolves upward:

- `WITH x AS (DELETE ...) SELECT ...` is a write, not a read.
- `SELECT ... FOR UPDATE` is a write; it takes row locks.
- `SELECT ... INTO new_table` is DDL; it creates a table.
- `TRUNCATE` is refused at **every** tier, including `ADMIN`.

---

## What the validator rejects

| Rule | Rejects |
|---|---|
| Single statement | `SELECT 1; DROP TABLE public.t` — statement stacking, at any tier |
| Explicit columns | `SELECT *` and `SELECT t.*`; `COUNT(*)` is fine |
| Schema qualification | `FROM users`; requires `FROM public.users`. CTE names are exempt |
| Bounded writes | `UPDATE`/`DELETE` with no `WHERE`, including inside a data-modifying CTE |
| Parameter binding | A placeholder count that does not match the supplied parameters exactly |
| Transaction control | `BEGIN`, `COMMIT`, `SET`, `DISCARD` — the gateway owns transaction state |
| Catalog access | `pg_catalog.*` below `ADMIN` |
| Filesystem functions | `pg_read_file`, `lo_import`, `dblink`, … below `ADMIN` (a denylist; see Limitations) |

The validator tokenizes before it applies any of this, so a semicolon, the word `TRUNCATE`, or the
text `pg_catalog` inside a string literal is data, and a leading comment cannot hide the real leading
keyword.

---

## Bounded reads

Every read is wrapped:

```sql
SELECT * FROM (<your validated statement>) AS mcp_page LIMIT $n OFFSET $n+1
```

The bound is unconditional, so a caller's own `LIMIT` — or a column called `credit_limit` — cannot
remove it, and `page_size` is clamped to `MAX_ROWS`. Limit and offset are bound parameters, never
interpolated.

One read is one round trip. `has_more` comes from fetching one row more than the page needs.
`total_count` is `null` unless you pass `include_total_count: true`, which costs a second full scan
of your query and says so in `warnings`. A paginated read with no top-level `ORDER BY` also gets a
warning, because its page boundaries are not stable between calls.

---

## Two-phase DDL

`query` never executes DDL. It validates the statement, parks it, and returns a token:

```json
{
  "status": "confirmation_required",
  "token": "T1jK...",
  "expires_at": "2024-05-01T12:10:00.000Z",
  "sql": "CREATE TABLE public.reports (id int)"
}
```

`confirm_ddl` executes it. The token is 24 random bytes from `node:crypto`, consumed before
execution so it is single-use even if the DDL fails, compared in constant time, swept on expiry
(`DDL_TOKEN_TTL_MS`, default 10 minutes), capped in number (`MAX_PENDING_DDL`), and the stored
statement is re-validated against the current tier before it runs.

---

## Auditing

One record per statement that reaches PostgreSQL — reads, writes, transactions, DDL, EXPLAIN,
introspection, and failures. Emitted via `pino`; the sink is injectable, which is how the tests
assert on it.

```json
{
  "level": "INFO",
  "module": "audit",
  "timestamp": "2024-05-01T12:00:00.000Z",
  "session_id": "0f1e...",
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

`provenance` separates caller SQL from the server's own introspection statements.

---

## Tools

| Tool | Behaviour |
|---|---|
| `query(sql, params, page, page_size, include_total_count)` | Executes one validated statement. DDL returns a confirmation token instead of executing. |
| `nl_query(request, context)` | **Not configured in this build.** Returns an error. See below. |
| `schema_inspect(schema, table)` | Lists tables, or describes one table in full. |
| `list_tables(schema)` | Base tables in a schema. |
| `describe_table(schema, table)` | Columns, indexes with their ordered column lists, foreign keys with their referenced columns. |
| `explain(sql, params, analyze)` | `EXPLAIN (FORMAT JSON)`. `analyze` is honoured and refused for non-reads, because `EXPLAIN ANALYZE` executes. |
| `transaction(operations)` | One `BEGIN`/`COMMIT` block. Every statement is validated before `BEGIN` is issued. |
| `confirm_ddl(token)` | Executes a prepared DDL statement. |

### nl_query is not implemented

The previous README described this project as translating natural language into SQL. It never did:
the handler returned a fixed string and reported success. There is no way to do that without a
language model, and this repository ships none.

The tool is now an explicit seam. `NlToSqlProvider` in `src/nl.ts` defines the interface; no provider
is registered, so `nl_query` returns:

```
NlProviderNotConfiguredError: nl_query is not configured: no NL->SQL provider is registered.
```

The tool description says the same thing, so a model calling the server is told before it tries. If a
provider is ever registered, its output is treated as caller input: it goes through the same
validator, at the same tier, with no extra trust. `tests/tools.test.ts` proves that with a stub
provider that tries to return `DROP TABLE public.users` at `READ_ONLY`.

---

## Configuration

All of it is validated at startup; see [`.env.example`](mcp-server-postgres/.env.example).

| Variable | Description | Default |
|---|---|---|
| `DATABASE_URL` | Primary connection string | **required** |
| `PERMISSION_TIER` | `READ_ONLY` \| `READ_WRITE` \| `DDL_ALLOWED` \| `ADMIN` | `READ_ONLY` |
| `READ_REPLICA_URL` | Validated reads route here; writes, transactions and DDL never do | none |
| `DEFAULT_SCHEMA` | Schema assumed when a call omits one | `public` |
| `MAX_ROWS` | Hard upper bound per page; larger `page_size` is clamped | `100` |
| `MASKED_COLUMNS` | Columns replaced with `[REDACTED]` in every result set | none |
| `SLOW_QUERY_THRESHOLD_MS` | Adds a warning above this duration | `500` |
| `DDL_TOKEN_TTL_MS` / `MAX_PENDING_DDL` | Confirmation token lifetime and cap | `600000` / `16` |
| `DB_POOL_MIN` / `DB_POOL_MAX` | Pool bounds | `2` / `10` |
| `STATEMENT_TIMEOUT_MS` | Applied per connection; `0` disables | `30000` |
| `LOG_LEVEL` | pino level | `info` |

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

---

## Tests

```bash
npm test          # 182 tests, 8 suites, fully offline: no database, no network, no credentials
npm run typecheck # type-checks sources and tests
```

The offline suite covers the validator and its lexer, the tier logic, the DDL token flow, audit
emission, pagination, masking, tool dispatch, and the bypass attempts. It uses a recording stand-in
for `pg.Pool`, so the assertions are about the exact SQL that would have reached the server.

Integration tests need a throwaway PostgreSQL and are not part of `npm test`:

```bash
docker run -d --name mcp-pg-test -e POSTGRES_PASSWORD=testpw \
  -e POSTGRES_DB=mcptest -p 55432:5432 postgres:16-alpine

TEST_DATABASE_URL=postgresql://postgres:testpw@127.0.0.1:55432/mcptest \
  npm run test:integration          # 13 tests

docker rm -f mcp-pg-test
```

They skip themselves when `TEST_DATABASE_URL` is unset. They exist because the catalog queries behind
`describe_table` are the kind of SQL that type-checks perfectly and fails at run time.

---

## Limitations

Written down rather than papered over.

- **The validator is a tokenizer, not a parser.** It knows where tokens begin and end; it does not
  build a syntax tree. Classification and table extraction are keyword-driven, so exotic syntax can
  be misread. The failure mode is chosen to be rejection rather than admission — an unrecognised
  statement is `UTILITY`, which only `ADMIN` may run — but "rejects valid SQL" is a real cost, and
  some legitimate statements will be refused. A real parse (`libpg_query`) would fix this properly.
- **The dangerous-function list is a denylist.** `pg_read_file`, `lo_import`, `dblink` and a handful
  of others are restricted below `ADMIN`. Denylists are never complete. Below `ADMIN` the schema
  qualification and `pg_catalog` rules do most of the work, but the right answer is a PostgreSQL role
  with the privileges the tier needs and nothing more. **Set the connection's database role to match
  the tier.** This server is a guardrail, not a substitute for database permissions.
- **`TRUNCATE` and transaction-control detection are keyword-based.** A column or CTE named
  `truncate` will be rejected. False positive, not false negative.
- **Masking is by column name on returned rows.** It does not follow a masked column through an
  expression: `SELECT substr(ssn, 1, 3) AS x` returns unmasked data under a different name. Masking
  is a convenience against accidental exposure, not a security control.
- **No row-level or column-level access control.** Tiers are per-deployment, not per-caller. There is
  no notion of an end user, so nothing here can express "this caller may read these rows".
- **Pagination is `LIMIT`/`OFFSET`.** Deep pages get slower, and without a top-level `ORDER BY` the
  page boundaries are not stable — the response warns when that applies, but it does not fix it.
- **No performance measurements are published.** "One round trip per read" is asserted by a test that
  counts statements sent to the driver. Nothing here has been benchmarked, and no latency or
  throughput number is claimed.
- **`explain` returns the plan verbatim.** Plans can contain literal values from the query; the
  masking rules do not apply to them.
- **The audit log goes to stdout via `pino`.** There is no separate sink, no shipping, no retention,
  and `AUDIT_LOG_PATH` from the old configuration no longer exists because nothing ever wrote to it.
- **Untested against PostgreSQL versions other than 16.** The integration suite runs
  `postgres:16-alpine`. The catalog queries use `unnest(...) WITH ORDINALITY`, which needs 9.4 or
  later, but nothing older has been exercised.
- **The MCP SDK is pinned at 0.6.x** and the server exposes tools only — no resources, no prompts.

---

## License

MIT. See [LICENSE](LICENSE).
