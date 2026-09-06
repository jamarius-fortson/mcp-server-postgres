/**
 * The server's own introspection statements.
 *
 * These are the only strings `SQLValidator.trustInternal` will accept. They are
 * module constants, they never interpolate client text, and every value they
 * take is bound as a parameter. Registering them here — rather than letting the
 * gateway mark any string as trusted — is what stops the "internal" provenance
 * from becoming a second, unguarded way into the database.
 */

export const INTERNAL_SQL = Object.freeze({
  LIST_TABLES: `SELECT table_name
      FROM information_schema.tables
     WHERE table_schema = $1
       AND table_type = 'BASE TABLE'
     ORDER BY table_name`,

  LIST_SCHEMAS: `SELECT schema_name
      FROM information_schema.schemata
     ORDER BY schema_name`,

  COLUMNS: `SELECT column_name, data_type, is_nullable, column_default
      FROM information_schema.columns
     WHERE table_schema = $1
       AND table_name = $2
     ORDER BY ordinal_position`,

  /**
   * Index name, uniqueness, primary-key flag and the ordered column list.
   * `describe_table` previously reported every index with an empty column list.
   */
  INDEXES: `SELECT i.relname       AS index_name,
                   ix.indisunique  AS is_unique,
                   ix.indisprimary AS is_primary,
                   k.ord           AS ordinal,
                   a.attname       AS column_name
      FROM pg_catalog.pg_class t
      JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
      JOIN pg_catalog.pg_index ix ON ix.indrelid = t.oid
      JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
      JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
      LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
     WHERE n.nspname = $1
       AND t.relname = $2
     ORDER BY i.relname, k.ord`,

  /**
   * Foreign keys with their referenced table and column, position by position.
   * `describe_table` previously hardcoded an empty array here.
   */
  FOREIGN_KEYS: `SELECT c.conname                AS constraint_name,
                   src.attname               AS column_name,
                   fn.nspname                AS referenced_schema,
                   f.relname                 AS referenced_table,
                   tgt.attname               AS referenced_column,
                   k.ord                     AS ordinal
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
      JOIN pg_catalog.pg_class f ON f.oid = c.confrelid
      JOIN pg_catalog.pg_namespace fn ON fn.oid = f.relnamespace
      JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(src_attnum, tgt_attnum, ord) ON true
      JOIN pg_catalog.pg_attribute src ON src.attrelid = t.oid AND src.attnum = k.src_attnum
      JOIN pg_catalog.pg_attribute tgt ON tgt.attrelid = f.oid AND tgt.attnum = k.tgt_attnum
     WHERE c.contype = 'f'
       AND n.nspname = $1
       AND t.relname = $2
     ORDER BY c.conname, k.ord`,

  /**
   * Transaction boundaries. These live here so that the gateway has exactly one
   * function in the whole codebase that calls the driver: BEGIN/COMMIT/ROLLBACK
   * travel the same validated path as everything else.
   */
  TX_BEGIN: "BEGIN",
  TX_COMMIT: "COMMIT",
  TX_ROLLBACK: "ROLLBACK",
});

export type InternalStatementName = keyof typeof INTERNAL_SQL;

const REGISTERED: ReadonlySet<string> = new Set(Object.values(INTERNAL_SQL));

/** Tables each internal statement touches, for the audit log. */
export const INTERNAL_TABLES: Readonly<Record<InternalStatementName, string[]>> = Object.freeze({
  LIST_TABLES: ["information_schema.tables"],
  LIST_SCHEMAS: ["information_schema.schemata"],
  COLUMNS: ["information_schema.columns"],
  INDEXES: ["pg_catalog.pg_index"],
  FOREIGN_KEYS: ["pg_catalog.pg_constraint"],
  TX_BEGIN: [],
  TX_COMMIT: [],
  TX_ROLLBACK: [],
});

export function isRegisteredInternalStatement(sql: string): boolean {
  return REGISTERED.has(sql);
}
