# ADR 0004: Do not ship a container image of the server

- Status: accepted
- Date: 2026-09-06
- Applies to: `docker-compose.test.yml`, `.github/workflows/ci.yml`

## Context

Publishing a `Dockerfile` is close to reflexive for a server project, and the
question was asked directly. It deserves an answer specific to this server
rather than a default.

Two facts about this system decide it.

**It is a stdio subprocess, not a service.** `src/index.ts` connects a
`StdioServerTransport` and nothing else. It listens on no port. The deployment
model is an entry in an MCP client's configuration:

```json
{ "command": "node", "args": ["/path/to/dist/index.js"], "env": { "DATABASE_URL": "…" } }
```

The client spawns one process per session and speaks JSON-RPC over its stdin and
stdout.

**The risks it guards against do not live in this process.** The threat model
(`docs/threat-model.md`) is about which SQL reaches PostgreSQL and with what
privileges. The filesystem functions on the denylist — `pg_read_file`,
`lo_import`, `pg_ls_dir` — execute inside the *PostgreSQL server*, under the
database server's account, on the database server's disk. Nothing about
sandboxing the MCP process constrains them.

## Decision

Ship no image of the server.

Ship one container that does do work: `docker-compose.test.yml`, pinning the
throwaway `postgres:16-alpine` the integration suite runs against, matching the
service container in CI.

## Alternatives

**A `Dockerfile` for the server, invoked as `docker run -i --rm …`.** This works
— stdio passes through `-i` — and it would pin the Node version and give the
process a filesystem of its own. Rejected because the costs are concrete and the
benefit is not:

- It breaks the most common configuration. `DATABASE_URL` pointing at
  `localhost` is the normal case for someone connecting a local database, and
  inside a container `localhost` is the container. Every user would need
  `--network host` or `host.docker.internal`, which is a platform-specific
  footgun in a config file that is already fiddly to write.
- It moves the database credential onto a `docker run` command line, where it is
  visible in the host process list, rather than in the client's config file.
- It adds container startup to every session the MCP client opens.
- It closes nothing in the threat model. The confidentiality risk is a caller
  reading rows it should not; the integrity risk is a caller writing or dropping
  what it should not. Both are decided by the validator, the tier and the
  database role. An image changes none of them.

**A distroless or non-root image for supply-chain hardening.** The real
supply-chain surface here is the 366 npm packages, which the image would
contain either way. That surface is addressed by the audit gate
(`npm run audit:gate`) and the lockfile, not by the base image.

**Kubernetes manifests, a Helm chart.** Rejected outright. There is nothing to
orchestrate: no port, no replicas, no service discovery. A process the client
forks is not a workload.

**An image built only to pin the Node version.** Reasonable in isolation, but
`engines: ">=18"` and a lockfile already express the constraint, and the
constraint is weakly held: only Node 24.18.0 has actually been exercised, which
is recorded as a limitation rather than hidden behind an image tag.

## Consequences

Good:

- No image to build, scan, version, publish or keep patched, and no second set
  of instructions that can drift from the README.
- No misleading impression that running in a container mitigates the risks this
  server exists to manage. Those are mitigated by the tier and by a scoped
  PostgreSQL role.
- The one container present is used on every integration run and in CI, so it
  cannot rot unnoticed.

Costs, accepted knowingly:

- Anyone whose deployment standard is "everything ships as an image" has to
  write their own. It is a short `Dockerfile` over `node:24-alpine` with
  `npm ci --omit=dev && npm run build`, but it is not provided or tested here.
- The Node runtime is not pinned for users. A future Node release that breaks
  the server would not be caught until someone hit it, since CI exercises one
  version.

## Verification

`docker-compose.test.yml` was brought up and used rather than merely written:

- `docker compose -f docker-compose.test.yml up -d --wait` reported
  `Container mcp-pg-test Healthy`.
- `select version()` returned
  `PostgreSQL 16.15 on x86_64-pc-linux-musl, compiled by gcc (Alpine 15.2.0) 15.2.0, 64-bit`.
- `df -h /var/lib/postgresql/data` confirmed the data directory is the declared
  tmpfs.
- The integration suite against it: `Tests: 13 passed, 13 total`.
- `docker compose -f docker-compose.test.yml down -v` removed the container and
  its network.
