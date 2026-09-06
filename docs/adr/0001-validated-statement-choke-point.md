# ADR 0001: Make "everything is validated" a type, not a rule

- Status: accepted
- Date: 2026-09-06
- Applies to: `src/validation.ts`, `src/gateway.ts`, `src/internal-sql.ts`

## Context

The server's entire security claim is that no SQL reaches PostgreSQL without
passing the validator. In the audited code that claim was false, and it was
false in the most ordinary way possible: the validator existed, it was decent,
and three of the code paths simply did not call it.

The original source contained exactly one call to `validator.validate()`, in the
`query` tool handler at `src/index.ts:144`. `Database.executeTransaction()`
passed `op.sql` straight to `client.query()`. Reproduced against PostgreSQL
16.15 with `PERMISSION_TIER=READ_ONLY`:

```
victims table exists before: 1
executeTransaction returned normally
victims table exists after:  0
```

A read-only deployment dropped a table. Nothing was subverted; the tool just
never asked. The same shape of gap existed in the explain path.

The obvious repair is to add the two missing `validate()` calls. That restores
correctness today and does nothing about the cause, which is that "remember to
validate" is a rule living in a developer's head. The next tool handler someone
adds has the same opportunity to forget, and the tests that would catch it are
tests nobody has written yet because the handler does not exist yet.

## Decision

Remove the opportunity to forget by removing the thing that could be forgotten.

`SQLValidator.validate()` does not return a boolean. It returns a
`ValidatedStatement`: a class in `validation.ts` with a private constructor and
a module-private `Symbol` brand, so it cannot be constructed anywhere else.
TypeScript blocks it at compile time; the brand check blocks a compiled
JavaScript caller at run time.

`SqlGateway.dispatch()` is the only function in the codebase that calls the
`pg` driver. It accepts a `ValidatedStatement` and nothing else, and re-asserts
the brand with `assertValidated()` before the call. There is no method anywhere
that takes a raw string and executes it.

Everything funnels through that one call site: pagination wrappers, `EXPLAIN`
prefixes, `BEGIN`/`COMMIT`/`ROLLBACK`, and the server's own introspection
queries. The last of those needs statements the validator would otherwise
reject — they read `pg_catalog` — so `trustInternal()` exists, but it accepts
only strings already present in a frozen registry in `internal-sql.ts`. It
cannot be handed caller text.

Because there is one call site, the cross-cutting concerns live there too:
auditing, column masking and the unconditional row bound are applied by
construction rather than by each handler remembering.

`tests/architecture.test.ts` asserts the invariant against the source: exactly
one `client.query(` in `gateway.ts`, `assertValidated` before it, no driver
calls in any other file.

## Alternatives

**Add the missing `validate()` calls.** Smallest possible diff, fixes the
reproduced bypass. Rejected: it re-establishes the same invariant by convention,
and the audit found three separate places that had already failed to honour it.
The defect rate on that convention was measured, and it was 3 out of 4 paths.

**Keep a boolean validator, add a code-review checklist or a lint rule.** A lint
rule banning `pool.query` outside `gateway.ts` would catch the new-handler case.
Rejected as the primary mechanism because it enforces the shape of the code
rather than the flow of the data: it cannot express "this string was checked",
only "this file may call the driver". The structural test in
`architecture.test.ts` does keep this as a second line of defence, which is
cheap once the primary mechanism exists.

**A runtime interceptor around the pool** that validates every statement on its
way out. Attractive because it needs no cooperation from callers. Rejected
because by then the useful context is gone: the interceptor sees
`SELECT * FROM (…) AS mcp_page LIMIT $2 OFFSET $3` and cannot tell the caller's
statement from the server's wrapper, cannot know the caller's parameters from
the pagination parameters, and would have to re-parse to recover what the
validator already knew. It also cannot distinguish an internal catalog query
from a caller trying to read `pg_catalog`.

**Rely on PostgreSQL roles alone.** This is the strongest actual control and the
README says so. Rejected as a *replacement* because it cannot express the rules
that motivated this server — no `SELECT *`, schema-qualified names, a `WHERE` on
every `DELETE`, one statement per call, a bounded result set. Roles and this
gateway are complementary, and the README recommends using both.

## Consequences

Good:

- A new tool handler cannot execute unvalidated SQL, because there is no API
  that would let it. The failure mode is a compile error, not an incident.
- Auditing, masking and the row bound cannot be skipped by a path that forgets
  them; they are properties of the one call site.
- The invariant is machine-checked. Opening a second door fails
  `tests/architecture.test.ts`.

Costs, accepted knowingly:

- `ValidatedStatement` is unusual TypeScript. The private constructor plus
  symbol brand plus the internal `make()` helper is ceremony that a reader has
  to absorb before `validation.ts` makes sense.
- `trustInternal()` is a deliberate hole in the wall. It is narrowed to a frozen
  registry of exact strings, but it is still the one place where something skips
  the rules, and it must stay that way — if it ever accepts constructed text,
  the whole argument collapses.
- Every statement the server issues has to be routed through `dispatch`,
  including `BEGIN` and `COMMIT`, which reads oddly the first time.
- The single call site is a single point of failure in the ordinary sense: a bug
  in `dispatch` is a bug in everything. It is short, and heavily covered, for
  that reason.
