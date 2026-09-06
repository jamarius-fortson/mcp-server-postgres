# ADR 0002: Tokenize the SQL; do not parse it, and do not ship a WASM parser

- Status: accepted
- Date: 2026-09-06
- Applies to: `src/sql-lexer.ts`, `src/validation.ts`, `package.json`

## Context

The audited validator worked on raw SQL with `String.startsWith`,
`String.includes` and regular expressions. That is confusable in both
directions, and both directions were reachable:

- **False negatives.** `/* harmless */ DELETE FROM public.users` did not start
  with `DELETE`, so the rule requiring a `WHERE` on a `DELETE` never fired.
  `WITH ids AS (…) DELETE FROM public.users` skipped it for the same reason.
  `SELECT 1 LIMIT 1; CREATE SCHEMA evil` was accepted whole, and PostgreSQL's
  simple query protocol ran both statements — confirmed against a live
  PostgreSQL 16.15, where the schema was created and the driver then reported
  `schema "evil" already exists`, proving the text had been executed twice.
- **False positives.** A statement containing the word `truncate` or the text
  `pg_catalog` inside a string literal was rejected, because the check was a
  substring scan over text that included literal bodies.

The schema-qualification rule failed for a third reason: its regex character
class `[a-zA-Z0-9_]+` stops at a dot, so `FROM public.users` captured only
`public`, which failed the rule's own `.includes(".")` test. Every
table-referencing statement was rejected. Confirmed on the original code:

```
REJECTED: Schema qualification REQUIRED for object 'public'.
          Use format: schema_name.table_name
```

Separately, `package.json` declared `pg-query-emscripten`, and the architecture
diagram in the README labelled a step "AST/Pattern Scan". Nothing imported the
package. `validation.ts` conceded in a comment that the check was partial
"as full AST is needed". The manifest was claiming a capability the code did
not have.

So there were two questions: what should the validator operate on, and what
should happen to the unused parser dependency.

## Decision

Operate on tokens. `src/sql-lexer.ts` is a dependency-free lexer (~200 lines)
that understands the token shapes that were causing the confusion: line and
block comments, single-quoted, `E'…'` and dollar-quoted strings, quoted
identifiers, numbers, `$n` parameters, and punctuation. Comments are dropped and
string literal bodies are discarded during tokenization, so no rule downstream
can be fooled by their contents. Every validation rule then walks tokens.

This closes the whole class of confusion rather than the specific instances:
a semicolon inside a literal is not statement stacking, a leading comment cannot
hide the leading keyword, and `truncate` as a column name is a `word` token in
an ordinary position rather than a substring match.

Remove `pg-query-emscripten` rather than wire it up, and write the resulting
limitation into the README instead of implying a capability through a manifest
entry.

## Alternatives

**Wire up `pg-query-emscripten`.** It is the real PostgreSQL grammar compiled to
WebAssembly, and it would make classification and table extraction exact rather
than keyword-driven — which would remove limitation 1 in the README outright.
Rejected for this pass: it is a multi-megabyte WASM artifact loaded into every
server process, its output is PostgreSQL's raw parse tree (which is a large,
version-specific structure that every rule would have to be rewritten against),
and adopting it properly is a bigger change than could be validated here.
Shipping it half-wired — declared but unused, which is what the audit found — is
strictly worse than not shipping it, because the manifest then advertises a
guarantee the code does not provide. This remains the right long-term fix and
the README says so.

**Native `libpg_query` bindings.** Same exactness, better size, but adds a
compiled native dependency, which turns `npm install` into a build and
constrains the platforms the server runs on. The same "rewrite every rule
against a parse tree" cost applies.

**Keep regexes and patch the specific bugs.** Fix the character class to include
`.`, strip comments before the `startsWith` checks, and so on. Rejected: each
patch addresses one confusion. The audit found six distinct ones and there was
no reason to think that was the complete set, because the technique itself —
matching patterns against text whose lexical structure is unknown — generates
them.

**Write a real recursive-descent parser by hand.** Exact, no dependency.
Rejected on effort and risk: PostgreSQL's grammar is very large, and a
hand-written parser that is subtly wrong is more dangerous than a tokenizer that
is honestly incomplete, because it would invite trust it has not earned.

## Consequences

Good:

- Comments and string literals cannot influence any rule. This removed six
  reproduced confusions at once, in both directions.
- No new dependency; the lexer is ~200 lines and directly tested by
  `tests/lexer.test.ts` (20 tests).
- Removing `pg-query-emscripten` (with `uuid` and `eslint`) took the install
  from 429 packages to 366, both figures observed from `npm install` output.

Costs, accepted knowingly:

- **The validator still does not understand SQL.** It knows where tokens begin
  and end, not what they mean. Classification and table extraction remain
  keyword-driven, so unusual syntax can be misread.
- The failure is biased toward rejection — an unrecognised statement is
  classified `UTILITY`, which only `ADMIN` may run — but **"rejects valid SQL"
  is a real cost that users will hit.** A column or CTE named `truncate` is
  refused, and that is a false positive with no workaround short of renaming it.
- The keyword lists (`TABLE_INTRODUCERS`, `NON_TABLE_FOLLOWERS`,
  `DANGEROUS_FUNCTIONS`) are maintained by hand and will drift as PostgreSQL
  adds syntax.
- The denylist of dangerous functions is a denylist, and denylists are never
  complete. This is why the README's mitigation is a scoped PostgreSQL role
  rather than the denylist itself.
