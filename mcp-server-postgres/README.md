# mcp-server-postgres

An MCP server that lets a language model run SQL against PostgreSQL through a
single validating choke point, where a per-deployment capability tier decides
which kinds of statement are allowed to pass.

**The full documentation is the [repository README](../README.md)** —
architecture, the signature design idea, the reproduced defect table, the tier
table, the validation rules, the two-phase DDL flow, configuration and the
limitations list. This file is the package-level pointer to it, so there is one
copy to keep honest rather than two.

## Quick start

```bash
npm install
npm run build
DATABASE_URL=postgresql://user:pass@localhost:5432/db npm start
```

## Scripts

| Script | What it does |
|---|---|
| `npm run build` | Compile `src/` to `dist/` |
| `npm start` | Run the compiled server over stdio |
| `npm run dev` | Run from source with reload |
| `npm test` | 182 offline tests in 8 suites: no database, no network, no credentials |
| `npm run typecheck` | Type-check sources and tests; this is also the lint |
| `npm run audit:gate` | Fail on any production advisory not in `audit-allowlist.json` |
| `npm run test:integration` | 13 tests; needs `TEST_DATABASE_URL`, otherwise skips silently |

## Test database

```bash
docker compose -f docker-compose.test.yml up -d --wait
TEST_DATABASE_URL=postgresql://postgres:testpw@127.0.0.1:55432/mcptest \
  npm run test:integration
docker compose -f docker-compose.test.yml down -v
```

This is the only container in the repository. There is no image of the server
itself, and [ADR 0004](../docs/adr/0004-no-server-container-image.md) explains
why one would close nothing here.

## Tools

`query`, `nl_query`, `schema_inspect`, `list_tables`, `describe_table`,
`explain`, `transaction`, `confirm_ddl`.

`nl_query` is **not configured** in this build: no NL-to-SQL provider is
registered and there is no language model integration in this repository, so it
returns an explicit error. See the repository README for the reasoning and the
provider seam.

## Configuration

Copy [`.env.example`](.env.example) to `.env`. Every variable is validated at
startup; an unrecognised `PERMISSION_TIER` stops the server rather than silently
disabling the tier checks.

Set the database role to match the tier — the tier is a guardrail in this
process, not a substitute for database permissions. See the
[threat model](../docs/threat-model.md).

## License

MIT. See [LICENSE](../LICENSE).
