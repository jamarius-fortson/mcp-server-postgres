# mcp-server-postgres

A capability-tiered SQL gateway that puts PostgreSQL behind a Model Context Protocol server. Every
path to the database goes through one validator, and there is no second path.

**The full documentation is the [repository README](../README.md)** — architecture, the tier table,
the validation rules, the two-phase DDL flow, configuration, and the limitations list. This file is
the package-level pointer to it, so there is one copy to keep honest rather than two.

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
| `npm test` | 182 offline tests: no database, no network, no credentials |
| `npm run typecheck` | Type-check sources and tests |
| `npm run test:integration` | Integration tests; needs `TEST_DATABASE_URL`, otherwise skips |

## Tools

`query`, `nl_query`, `schema_inspect`, `list_tables`, `describe_table`, `explain`, `transaction`,
`confirm_ddl`.

`nl_query` is **not configured** in this build: there is no NL-to-SQL provider registered and no
language model integration in this repository, so it returns an explicit error. See the repository
README for the reasoning and the provider seam.

## Configuration

Copy [`.env.example`](.env.example) to `.env`. Every variable is validated at startup; an
unrecognised `PERMISSION_TIER` stops the server rather than silently disabling the tier checks.

## License

MIT. See [LICENSE](../LICENSE).
