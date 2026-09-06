import { PermissionTier } from "./types.js";
import { isWord, LexError, tokenize, Token } from "./sql-lexer.js";
import { isRegisteredInternalStatement } from "./internal-sql.js";

export class ValidationError extends Error {
  constructor(
    message: string,
    readonly rule: string
  ) {
    super(message);
    this.name = "ValidationError";
  }
}

export type StatementKind =
  | "READ" // plain SELECT / VALUES / table-returning read
  | "WRITE" // INSERT / UPDATE / DELETE / MERGE, or a locking read
  | "DDL" // CREATE / ALTER / DROP / SELECT INTO
  | "EXPLAIN"
  | "UTILITY"; // anything else: SET, COPY, GRANT, DO, CALL, VACUUM, ...

export interface TableRef {
  schema: string;
  table: string;
  /** As written, for audit output. */
  qualified: string;
}

/**
 * Provenance of a statement.
 * - `client`  : text supplied by the MCP client. Fully validated and tiered.
 * - `internal`: one of the fixed introspection statements shipped with the
 *               server. Never contains client text; values are always bound.
 */
export type Provenance = "client" | "internal";

const BRAND: unique symbol = Symbol("mcp-server-postgres/validated");
const CONSTRUCT: unique symbol = Symbol("mcp-server-postgres/construct");

/**
 * Proof that a statement passed the validator.
 *
 * The executor in `gateway.ts` accepts nothing else, and this class cannot be
 * constructed outside this module: TypeScript blocks it at compile time via the
 * private constructor, and the `CONSTRUCT` guard blocks it at run time for
 * plain-JavaScript callers. That is what makes "every path to the database goes
 * through the validator" a structural property rather than a convention.
 */
export class ValidatedStatement {
  readonly [BRAND] = true;

  private constructor(
    guard: symbol,
    readonly sql: string,
    readonly params: readonly unknown[],
    readonly kind: StatementKind,
    readonly tables: readonly TableRef[],
    readonly provenance: Provenance,
    readonly tier: PermissionTier,
    readonly hasOrderBy: boolean
  ) {
    if (guard !== CONSTRUCT) {
      throw new ValidationError(
        "ValidatedStatement cannot be constructed directly; use SQLValidator.",
        "RULE-00",
      );
    }
  }

  get tableNames(): string[] {
    return this.tables.map((t) => t.qualified);
  }
}

function make(
  sql: string,
  params: readonly unknown[],
  kind: StatementKind,
  tables: readonly TableRef[],
  provenance: Provenance,
  tier: PermissionTier,
  hasOrderBy: boolean
): ValidatedStatement {
  return new (ValidatedStatement as any)(
    CONSTRUCT,
    sql,
    params,
    kind,
    tables,
    provenance,
    tier,
    hasOrderBy
  );
}

/**
 * Run-time guard for the executor. TypeScript alone is not enough: a compiled
 * JavaScript consumer could hand over any object.
 */
export function assertValidated(value: unknown): asserts value is ValidatedStatement {
  if (!(value instanceof ValidatedStatement) || (value as any)[BRAND] !== true) {
    throw new ValidationError(
      "Refusing to execute: statement did not come from the validator.",
      "RULE-00"
    );
  }
}

/** Keywords that introduce a table reference. */
const TABLE_INTRODUCERS = ["FROM", "JOIN", "UPDATE", "INTO", "TABLE"];

/**
 * Words that may follow a table introducer without being a table name.
 * `FROM ONLY t`, `FROM LATERAL (...)`, `INSERT INTO` handled by the caller.
 */
const NON_TABLE_FOLLOWERS = [
  "ONLY",
  "LATERAL",
  "SELECT",
  "VALUES",
  "UNNEST",
  "GENERATE_SERIES",
  "JSON_TABLE",
  "ROWS",
  "SET",
];

/**
 * Functions that read or write outside the database. Restricted to ADMIN.
 * This list is a denylist and is therefore not exhaustive — see README.
 */
const DANGEROUS_FUNCTIONS = [
  "PG_READ_FILE",
  "PG_READ_BINARY_FILE",
  "PG_LS_DIR",
  "PG_STAT_FILE",
  "LO_IMPORT",
  "LO_EXPORT",
  "DBLINK",
  "DBLINK_EXEC",
  "PG_TERMINATE_BACKEND",
  "PG_CANCEL_BACKEND",
  "PG_RELOAD_CONF",
];

/** Statements that manipulate transaction state; the gateway owns those. */
const TRANSACTION_CONTROL = [
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
  "START",
  "END",
  "ABORT",
  "PREPARE",
  "DEALLOCATE",
  "DISCARD",
  "LISTEN",
  "UNLISTEN",
  "NOTIFY",
];

const WRITE_KEYWORDS = ["INSERT", "UPDATE", "DELETE", "MERGE"];
const DDL_KEYWORDS = [
  "CREATE",
  "ALTER",
  "DROP",
  "REINDEX",
  "CLUSTER",
  "COMMENT",
  "SECURITY",
  "REFRESH",
];

export interface ValidateOptions {
  /** Allow EXPLAIN ANALYZE, which actually executes the statement. */
  allowExplainAnalyze?: boolean;
}

export class SQLValidator {
  readonly tier: PermissionTier;

  constructor(tier: PermissionTier) {
    if (!Object.values(PermissionTier).includes(tier)) {
      // Fail closed: an unrecognised tier previously disabled every tier check.
      throw new ValidationError(
        `Unknown PERMISSION_TIER '${String(tier)}'. Expected one of: ${Object.values(
          PermissionTier
        ).join(", ")}.`,
        "RULE-00"
      );
    }
    this.tier = tier;
  }

  /**
   * Validate client-supplied SQL. Throws `ValidationError` on any violation;
   * otherwise returns the only object the executor will accept.
   */
  validate(sql: string, params: readonly unknown[] = []): ValidatedStatement {
    const trimmed = sql.trim();
    if (trimmed.length === 0) {
      throw new ValidationError("Empty statement.", "RULE-02");
    }

    let tokens: Token[];
    try {
      tokens = tokenize(trimmed);
    } catch (e) {
      const message = e instanceof LexError ? e.message : String(e);
      throw new ValidationError(`Unparseable SQL: ${message}`, "RULE-02");
    }

    if (tokens.length === 0) {
      throw new ValidationError("Statement contains no SQL (comments only).", "RULE-02");
    }

    this.rejectStatementStacking(tokens);
    const body = tokens[tokens.length - 1].kind === "semi" ? tokens.slice(0, -1) : tokens;

    this.rejectStarSelection(body);
    const tables = this.collectTableRefs(body);
    const kind = this.classify(body);

    this.rejectTruncate(body);
    this.rejectTransactionControl(body);
    this.rejectDangerousFunctions(body);
    this.enforceSchemaQualification(body, tables);
    this.enforceCatalogAccess(tables);
    this.enforceBoundedWrites(body, kind);
    this.enforceParameterBinding(body, params);
    this.enforceTier(kind);

    const normalized = trimmed.replace(/;\s*$/, "");
    return make(normalized, [...params], kind, tables, "client", this.tier, hasOrderBy(body));
  }

  /**
   * Produce a `ValidatedStatement` for one of the server's own introspection
   * statements. Only strings registered in `internal-sql.ts` are accepted, so
   * client text can never travel this path.
   */
  trustInternal(sql: string, params: readonly unknown[], tables: string[]): ValidatedStatement {
    if (!isRegisteredInternalStatement(sql)) {
      throw new ValidationError(
        "Refusing to trust a statement that is not a registered internal statement.",
        "RULE-00"
      );
    }
    const refs: TableRef[] = tables.map((qualified) => {
      const [schema, table] = qualified.split(".");
      return { schema, table, qualified };
    });
    return make(sql, [...params], "READ", refs, "internal", this.tier, false);
  }

  // ---------------------------------------------------------------- rules ---

  /** RULE-02: exactly one statement per request. */
  private rejectStatementStacking(tokens: Token[]): void {
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].kind === "semi" && i !== tokens.length - 1) {
        throw new ValidationError(
          "Only a single statement may be submitted per call; statement stacking is rejected.",
          "RULE-02"
        );
      }
    }
  }

  /** Standard #2: explicit column selection. */
  private rejectStarSelection(tokens: Token[]): void {
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].kind !== "star") continue;
      const prev = tokens[i - 1];
      // COUNT(*) and similar: a star immediately inside a call's parentheses.
      if (!prev || prev.kind === "lparen") continue;
      // `a * b` arithmetic: preceded by a value.
      if (prev.kind === "word" && !isWord(prev, "SELECT", "DISTINCT", "ALL")) continue;
      if (prev.kind === "number" || prev.kind === "rparen" || prev.kind === "qident") continue;
      throw new ValidationError(
        "Explicit column selection REQUIRED. 'SELECT *' is strictly prohibited.",
        "STANDARD-02"
      );
    }
  }

  /** RULE-04: TRUNCATE is never allowed, at any tier. */
  private rejectTruncate(tokens: Token[]): void {
    if (tokens.some((t) => isWord(t, "TRUNCATE"))) {
      throw new ValidationError(
        "TRUNCATE is a high-risk operation and is rejected at every tier.",
        "RULE-04"
      );
    }
  }

  /** The gateway owns BEGIN/COMMIT; client SQL may not touch transaction state. */
  private rejectTransactionControl(tokens: Token[]): void {
    const head = tokens[0];
    if (head && head.kind === "word" && TRANSACTION_CONTROL.includes(head.text.toUpperCase())) {
      throw new ValidationError(
        `Transaction and session control statements are managed by the server; '${head.text.toUpperCase()}' is rejected.`,
        "RULE-05"
      );
    }
  }

  private rejectDangerousFunctions(tokens: Token[]): void {
    if (this.tier === PermissionTier.ADMIN) return;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.kind !== "word" || tokens[i + 1]?.kind !== "lparen") continue;
      if (DANGEROUS_FUNCTIONS.includes(t.text.toUpperCase())) {
        throw new ValidationError(
          `Function '${t.text}' reaches outside the database and is restricted to the ADMIN tier.`,
          "RULE-06"
        );
      }
    }
  }

  /** Standard #2: every table reference must name its schema. */
  private enforceSchemaQualification(tokens: Token[], tables: TableRef[]): void {
    const ctes = collectCteNames(tokens);
    for (const ref of tables) {
      if (ref.schema === "") {
        if (ctes.has(ref.table.toLowerCase())) continue;
        throw new ValidationError(
          `Schema qualification REQUIRED for object '${ref.table}'. Use format: schema_name.table_name`,
          "STANDARD-02"
        );
      }
    }
  }

  private enforceCatalogAccess(tables: TableRef[]): void {
    if (this.tier === PermissionTier.ADMIN) return;
    for (const ref of tables) {
      if (ref.schema.toLowerCase() === "pg_catalog") {
        throw new ValidationError(
          "Access to system catalog 'pg_catalog' is restricted to ADMIN tier.",
          "RULE-03"
        );
      }
    }
  }

  /** RULE-01: no unbounded writes. */
  private enforceBoundedWrites(tokens: Token[], kind: StatementKind): void {
    if (kind !== "WRITE") return;
    const head = leadingKeyword(tokens);

    if (head === "UPDATE" || head === "DELETE") {
      // Top-level form: the WHERE must be at the top level too, so a WHERE
      // belonging to a subquery does not satisfy the rule.
      let depth = 0;
      for (const t of tokens) {
        if (t.kind === "lparen") depth++;
        else if (t.kind === "rparen") depth--;
        else if (depth === 0 && isWord(t, "WHERE")) return;
      }
      throw new ValidationError(
        "UNBOUNDED WRITE REJECTED: UPDATE/DELETE must include a WHERE clause for safety.",
        "RULE-01"
      );
    }

    // A data-modifying CTE puts the UPDATE/DELETE at some nesting depth, so the
    // top-level test does not apply. Require a WHERE somewhere rather than
    // letting `WITH x AS (...) DELETE FROM t` through unbounded.
    const mutates = tokens.some((t) => isWord(t, "UPDATE", "DELETE"));
    if (mutates && !tokens.some((t) => isWord(t, "WHERE"))) {
      throw new ValidationError(
        "UNBOUNDED WRITE REJECTED: UPDATE/DELETE must include a WHERE clause for safety.",
        "RULE-01"
      );
    }
  }

  private enforceParameterBinding(tokens: Token[], params: readonly unknown[]): void {
    const used = new Set<number>();
    for (const t of tokens) {
      if (t.kind === "param") used.add(Number(t.text.slice(1)));
    }
    if (used.size !== params.length) {
      throw new ValidationError(
        `Parameter mismatch: statement uses ${used.size} distinct placeholder(s), received ${params.length} parameter(s).`,
        "RULE-02"
      );
    }
    for (let i = 1; i <= used.size; i++) {
      if (!used.has(i)) {
        throw new ValidationError(
          `Parameter placeholders must be contiguous from $1; $${i} is missing.`,
          "RULE-02"
        );
      }
    }
  }

  private enforceTier(kind: StatementKind): void {
    const allowed: Record<PermissionTier, StatementKind[]> = {
      [PermissionTier.READ_ONLY]: ["READ", "EXPLAIN"],
      [PermissionTier.READ_WRITE]: ["READ", "EXPLAIN", "WRITE"],
      [PermissionTier.DDL_ALLOWED]: ["READ", "EXPLAIN", "WRITE", "DDL"],
      [PermissionTier.ADMIN]: ["READ", "EXPLAIN", "WRITE", "DDL", "UTILITY"],
    };
    if (!allowed[this.tier].includes(kind)) {
      throw new ValidationError(
        `Insufficient Privileges: ${this.tier} cannot perform ${kind} operations.`,
        "RULE-TIER"
      );
    }
  }

  // ----------------------------------------------------------- inspection ---

  /**
   * Classify the statement. Ambiguity resolves to the more privileged kind, so
   * a misjudgement rejects rather than admits.
   */
  private classify(tokens: Token[]): StatementKind {
    const head = leadingKeyword(tokens);
    if (head === null) return "UTILITY";

    if (DDL_KEYWORDS.includes(head)) return "DDL";
    if (WRITE_KEYWORDS.includes(head)) return "WRITE";
    if (head === "EXPLAIN") return "EXPLAIN";

    if (head === "SELECT" || head === "VALUES" || head === "TABLE" || head === "WITH") {
      // A data-modifying CTE is a write however it starts.
      for (const t of tokens) {
        if (t.kind !== "word") continue;
        const w = t.text.toUpperCase();
        if (DDL_KEYWORDS.includes(w)) return "DDL";
        if (WRITE_KEYWORDS.includes(w)) return "WRITE";
      }
      // SELECT ... INTO new_table creates a table.
      if (head !== "WITH" && tokens.some((t) => isWord(t, "INTO"))) return "DDL";
      // SELECT ... FOR UPDATE / FOR SHARE takes row locks.
      for (let i = 0; i < tokens.length; i++) {
        if (isWord(tokens[i], "FOR") && isWord(tokens[i + 1], "UPDATE", "SHARE", "KEY", "NO")) {
          return "WRITE";
        }
      }
      return "READ";
    }

    return "UTILITY";
  }

  /**
   * Find every table reference. Unlike the original regex this walks tokens, so
   * `public.users` is read as one qualified name instead of stopping at the dot.
   */
  private collectTableRefs(tokens: Token[]): TableRef[] {
    const refs: TableRef[] = [];
    const seen = new Set<string>();

    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.kind !== "word" || !TABLE_INTRODUCERS.includes(t.text.toUpperCase())) continue;
      // `INSERT INTO` / `DELETE FROM`: the introducer we care about is the one
      // immediately before the name, which is this token.
      let j = i + 1;
      while (isWord(tokens[j], "ONLY")) j++;
      const next = tokens[j];
      if (!next) continue;
      if (next.kind === "lparen") continue; // derived table / VALUES list
      if (next.kind !== "word" && next.kind !== "qident") continue;
      if (next.kind === "word" && NON_TABLE_FOLLOWERS.includes(next.text.toUpperCase())) continue;
      if (tokens[j + 1]?.kind === "lparen") continue; // set-returning function call

      const parts: string[] = [next.text];
      let k = j + 1;
      while (tokens[k]?.kind === "dot" && (tokens[k + 1]?.kind === "word" || tokens[k + 1]?.kind === "qident")) {
        parts.push(tokens[k + 1].text);
        k += 2;
      }

      const table = parts[parts.length - 1];
      const schema = parts.length >= 2 ? parts[parts.length - 2] : "";
      const qualified = parts.join(".");
      if (!seen.has(qualified.toLowerCase())) {
        seen.add(qualified.toLowerCase());
        refs.push({ schema, table, qualified });
      }

      // `FROM a.b, c.d` — the tables after the comma have no introducer of
      // their own, so walk the list here or they escape the qualification rule.
      if (isWord(t, "FROM", "JOIN", "INTO", "UPDATE")) {
        k = this.collectCommaList(tokens, k, refs, seen);
      }
      i = k - 1;
    }
    return refs;
  }

  /**
   * From just after a table name, skip its alias and pick up any further
   * comma-separated table references. Returns the index to continue from.
   */
  private collectCommaList(
    tokens: Token[],
    from: number,
    refs: TableRef[],
    seen: Set<string>
  ): number {
    let k = from;
    for (;;) {
      // optional alias: [AS] name [(col, ...)]
      if (isWord(tokens[k], "AS")) k++;
      if (
        (tokens[k]?.kind === "word" || tokens[k]?.kind === "qident") &&
        !isReservedAfterTable(tokens[k])
      ) {
        k++;
      }
      if (tokens[k]?.kind !== "comma") return k;
      k++;
      const next = tokens[k];
      if (!next || (next.kind !== "word" && next.kind !== "qident")) return k;
      if (tokens[k + 1]?.kind === "lparen") return k; // function call
      const parts: string[] = [next.text];
      k++;
      while (
        tokens[k]?.kind === "dot" &&
        (tokens[k + 1]?.kind === "word" || tokens[k + 1]?.kind === "qident")
      ) {
        parts.push(tokens[k + 1].text);
        k += 2;
      }
      const qualified = parts.join(".");
      if (!seen.has(qualified.toLowerCase())) {
        seen.add(qualified.toLowerCase());
        refs.push({
          schema: parts.length >= 2 ? parts[parts.length - 2] : "",
          table: parts[parts.length - 1],
          qualified,
        });
      }
    }
  }
}

/** Keywords that end a FROM-list item rather than aliasing it. */
const CLAUSE_KEYWORDS = [
  "WHERE",
  "GROUP",
  "ORDER",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "CROSS",
  "NATURAL",
  "ON",
  "USING",
  "SET",
  "RETURNING",
  "WINDOW",
  "FETCH",
  "FOR",
];

function isReservedAfterTable(tok: Token | undefined): boolean {
  return isWord(tok, ...CLAUSE_KEYWORDS);
}

function leadingKeyword(tokens: Token[]): string | null {
  // Skip leading parentheses: `(SELECT ...) UNION (SELECT ...)`
  let i = 0;
  while (tokens[i]?.kind === "lparen") i++;
  const t = tokens[i];
  return t && t.kind === "word" ? t.text.toUpperCase() : null;
}

/** Names bound by a WITH clause; they are legitimately unqualified. */
function collectCteNames(tokens: Token[]): Set<string> {
  const names = new Set<string>();
  for (let i = 0; i < tokens.length - 2; i++) {
    const name = tokens[i];
    if (name.kind !== "word" && name.kind !== "qident") continue;
    if (!isWord(tokens[i + 1], "AS")) continue;
    let j = i + 2;
    if (isWord(tokens[j], "MATERIALIZED") || isWord(tokens[j], "NOT")) {
      while (tokens[j] && tokens[j].kind === "word") j++;
    }
    if (tokens[j]?.kind !== "lparen") continue;
    // `x AS (` after SELECT is a column alias over a subquery, not a CTE, but
    // treating it as a CTE name only ever affects the qualification rule for a
    // name that is not a table reference, so it is safe.
    names.add(name.text.toLowerCase());
  }
  return names;
}

function hasOrderBy(tokens: Token[]): boolean {
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === "lparen") depth++;
    else if (t.kind === "rparen") depth--;
    else if (depth === 0 && isWord(t, "ORDER") && isWord(tokens[i + 1], "BY")) return true;
  }
  return false;
}
