# ADR 0003: Use `tsc` as the linter; do not adopt ESLint

- Status: accepted
- Date: 2026-09-06
- Applies to: `tsconfig.json`, `.github/workflows/ci.yml`, `package.json`

## Context

The audited `package.json` declared `eslint@^8.57.0` and a script
`"lint": "eslint 'src/**/*.ts'"`. There was no ESLint configuration file in the
repository and no TypeScript parser installed, so `npm run lint` could only
fail. It was removed earlier in this branch along with the other declared
dependencies nothing imported.

That left a gap. CI should have a lint gate, and "we deleted the linter" is a
weak answer on its own. The question is whether re-adding ESLint properly would
do work that `tsc` does not already do here.

## Decision

Do not re-add ESLint. Switch on the four `tsc` flags that a TypeScript ESLint
preset would contribute beyond `strict`, and treat `npm run typecheck` as the
lint step in CI:

```jsonc
"noUnusedLocals": true,
"noUnusedParameters": true,
"noImplicitOverride": true,
"noFallthroughCasesInSwitch": true
```

`typecheck` runs against `tsconfig.test.json`, so it covers the tests as well as
the sources. Sources and tests passed all four flags without a single code
change.

This decision was made from evidence, not preference. ESLint 9 with
`typescript-eslint` 8 was installed and run against `src/` and `tests/` before
deciding:

| Preset | Result |
|---|---|
| `recommendedTypeChecked` | 255 errors |
| `recommended` | 45 errors |

Every one of the 45 was `@typescript-eslint/no-explicit-any` or
`@typescript-eslint/no-require-imports`. The 255 were those plus
`no-unsafe-assignment` / `no-unsafe-member-access` / `no-unsafe-call` cascading
from the same `any` values.

Both rules are firing on deliberate choices:

- `any` appears at the `pg` driver boundary. `QueryResultLike.rows` is
  genuinely untyped — a row's shape depends on the caller's SQL, which is not
  known until run time. Typing it as anything other than `any`/`unknown` would
  be a lie, and `unknown` would push casts into every consumer.
- `require()` appears in the tests on purpose: `tests/architecture.test.ts` and
  `tests/ddl.test.ts` load modules dynamically to make assertions about them.

So adopting ESLint means disabling both rules, after which it reports nothing —
or suppressing 45 to 255 sites, or a refactor of the driver boundary that no
defect motivates. It would be a dependency that costs 78 packages (observed
during the trial install) and finds zero issues on the current code.

The trial installation was removed; `npm install` returns to 366 packages.

## Alternatives

**ESLint with `no-explicit-any` and `no-require-imports` disabled.** Honest
about the codebase and still catches future regressions on the other
`recommended` rules. Rejected on cost-to-value: 78 packages and a config to
maintain, for a rule set whose remaining members overlap heavily with what
`strict` `tsc` already rejects. Worth revisiting if the project grows past its
current size or takes on contributors who need the guardrail.

**ESLint with the type-checked preset and a `no-unsafe-*` refactor.** This would
be real work — introducing a typed row boundary and pushing validation of shapes
outward. Rejected because no defect in the audit traced to the untyped driver
boundary, and the security-critical logic in `validation.ts` and `gateway.ts` is
the last code that should be churned for a lint score.

**Prettier for formatting.** Not adopted. The formatting in the repository is
already consistent, and a formatter's value is mostly in settling arguments
between multiple contributors, which this repository does not currently have.
Low cost to add later.

**No lint step at all.** Rejected: unused locals and unused parameters are
exactly the residue that a refactor of this size leaves behind, and the four
flags catch them for free.

## Consequences

Good:

- A lint gate that runs in CI, covers tests as well as sources, and adds nothing
  to `node_modules`.
- Verified to actually fail. A deliberately introduced unused function, unused
  parameter and unused local produced three `TS6133` errors and exit code 2;
  removing them returned the build to clean.

Costs, accepted knowingly:

- `tsc` will not catch the stylistic and API-misuse classes ESLint covers —
  `no-floating-promises` is the notable absence, since this codebase is full of
  `async` calls, and `@typescript-eslint/no-floating-promises` requires the
  type-checked preset that reports 255 errors today.
- The decision is tied to the codebase staying roughly this size and this
  shape. It should be revisited, not treated as settled, if either changes.
- Anyone expecting `npm run lint` will not find it. The script is
  `npm run typecheck`, and CI names that step "Lint and type-check" so the
  intent is visible in the log.
