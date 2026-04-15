import { PermissionTier } from "./types.js";

export class SQLValidator {
  private tier: PermissionTier;

  constructor(tier: PermissionTier) {
    this.tier = tier;
  }

  validate(sql: string, params: any[]): void {
    const cleanSql = sql.trim();
    const upperSql = cleanSql.toUpperCase();

    // Standard #2: Explicit column selection
    if (upperSql.includes("SELECT *") || upperSql.includes("SELECT  *") || upperSql.match(/SELECT\s+\*/i)) {
      throw new Error("Explicit column selection REQUIRED. 'SELECT *' is strictly prohibited.");
    }

    // Standard #2: Schema qualification (simplified check)
    // Every table reference (after FROM, JOIN, UPDATE, INTO) should have a dot '.' or be a CTE.
    // This is a partial check as full AST is needed, but we look for common patterns.
    const tableRefs = cleanSql.match(/(?:FROM|JOIN|UPDATE|INTO|TABLE)\s+([a-zA-Z0-9_]+)/gi);
    if (tableRefs) {
      for (const ref of tableRefs) {
        const table = ref.split(/\s+/)[1];
        if (table && !table.includes(".") && !this.isCommonKeyword(table)) {
          throw new Error(`Schema qualification REQUIRED for object '${table}'. Use format: schema_name.table_name`);
        }
      }
    }

    // RULE-01: No Unbounded Writes
    if (this.isWriteOperation(upperSql)) {
      if (!upperSql.includes("WHERE")) {
        throw new Error("UNBOUNDED WRITE REJECTED: UPDATE/DELETE must include a WHERE clause for safety.");
      }
    }

    // RULE-02: Injection Prevention
    const placeholdersCount = (sql.match(/\$\d+/g) || []).length;
    // Check for unique placeholders to be more accurate
    const uniquePlaceholders = new Set(sql.match(/\$\d+/g) || []);
    if (params.length < uniquePlaceholders.size) {
      throw new Error(`Parameter mismatch: Expected at least ${uniquePlaceholders.size} unique parameters, received ${params.length}.`);
    }

    // Tier-based checks
    this.enforceTier(upperSql);

    // Safety Scan (Rule-04)
    if (upperSql.includes("TRUNCATE")) {
      throw new Error("TRUNCATE is a high-risk operation and requires ADMIN/explicit handling.");
    }
    
    if (upperSql.includes("PG_CATALOG") && this.tier !== PermissionTier.ADMIN) {
      throw new Error("Access to system catalog 'pg_catalog' is restricted to ADMIN tier.");
    }
  }

  private isCommonKeyword(word: string): boolean {
    return ["JSON_BUILD_OBJECT", "VALUES", "LATERAL", "UNNEST"].includes(word.toUpperCase());
  }

  private enforceTier(sql: string): void {
    if (this.tier === PermissionTier.READ_ONLY && !this.isReadOperation(sql)) {
      throw new Error(`Insufficient Privileges: ${this.tier} cannot perform write/DDL operations.`);
    }

    if (this.tier === PermissionTier.READ_WRITE && this.isDDLOperation(sql)) {
      throw new Error(`Insufficient Privileges: ${this.tier} cannot perform schema mutations (DDL).`);
    }
  }

  private isReadOperation(sql: string): boolean {
    return sql.startsWith("SELECT") || sql.startsWith("EXPLAIN") || sql.startsWith("WITH");
  }

  private isWriteOperation(sql: string): boolean {
    return sql.startsWith("INSERT") || sql.startsWith("UPDATE") || sql.startsWith("DELETE");
  }

  private isDDLOperation(sql: string): boolean {
    return sql.startsWith("CREATE") || sql.startsWith("ALTER") || sql.startsWith("DROP");
  }
}
