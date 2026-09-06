/**
 * A recording stand-in for `pg.Pool` / `pg.PoolClient`.
 * Every statement that reaches the driver is captured, so tests can assert on
 * exactly what SQL would have hit a real PostgreSQL server.
 */
export interface RecordedQuery {
  sql: string;
  params: any[];
}

export class FakeClient {
  constructor(private readonly pool: FakePool) {}
  released = false;

  async query(sql: string, params: any[] = []): Promise<any> {
    return this.pool.record(sql, params);
  }

  release(): void {
    this.released = true;
    this.pool.releases++;
  }
}

// The registry lives on globalThis so it survives jest.resetModules(): the
// module under test and the test file otherwise get separate class objects.
function registry(): FakePool[] {
  const g = globalThis as any;
  if (!g.__fakePools) g.__fakePools = [];
  return g.__fakePools;
}

export class FakePool {
  static get instances(): FakePool[] {
    return registry();
  }
  queries: RecordedQuery[] = [];
  releases = 0;
  clients: FakeClient[] = [];
  /** sql-substring -> canned result. First match wins. */
  responders: Array<{ match: (sql: string) => boolean; rows: any[]; rowCount?: number }> = [];
  /** sql-substring -> error to throw. */
  failures: Array<{ match: (sql: string) => boolean; error: Error }> = [];

  constructor(public readonly options: any = {}) {
    registry().push(this);
  }

  static reset(): void {
    registry().length = 0;
  }

  static get last(): FakePool {
    const all = registry();
    const p = all[all.length - 1];
    if (!p) throw new Error("no FakePool was constructed");
    return p;
  }

  on(): this {
    return this;
  }

  /**
   * @param rowCount overrides the reported rows-affected, which for a write is
   * not the same thing as the number of rows returned.
   */
  respond(match: string | ((sql: string) => boolean), rows: any[], rowCount?: number): this {
    const fn = typeof match === "string" ? (s: string) => s.includes(match) : match;
    this.responders.push({ match: fn, rows, rowCount });
    return this;
  }

  fail(match: string | ((sql: string) => boolean), error: Error): this {
    const fn = typeof match === "string" ? (s: string) => s.includes(match) : match;
    this.failures.push({ match: fn, error });
    return this;
  }

  record(sql: string, params: any[] = []): any {
    this.queries.push({ sql, params });
    for (const f of this.failures) if (f.match(sql)) throw f.error;
    for (const r of this.responders) {
      if (r.match(sql)) return { rows: r.rows, rowCount: r.rowCount ?? r.rows.length };
    }
    return { rows: [], rowCount: 0 };
  }

  /** SQL texts sent to the driver, in order. */
  get sent(): string[] {
    return this.queries.map((q) => q.sql);
  }

  async connect(): Promise<FakeClient> {
    const c = new FakeClient(this);
    this.clients.push(c);
    return c;
  }

  async query(sql: string, params: any[] = []): Promise<any> {
    return this.record(sql, params);
  }

  async end(): Promise<void> {}
}
