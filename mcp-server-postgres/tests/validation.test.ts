import { SQLValidator } from "../src/validation.js";
import { PermissionTier } from "../src/types.js";

const ro = () => new SQLValidator(PermissionTier.READ_ONLY);
const rw = () => new SQLValidator(PermissionTier.READ_WRITE);
const ddl = () => new SQLValidator(PermissionTier.DDL_ALLOWED);
const admin = () => new SQLValidator(PermissionTier.ADMIN);

describe("schema qualification (DEFECT 1)", () => {
  it("accepts a correctly schema-qualified SELECT", () => {
    expect(() => ro().validate("SELECT id FROM public.users", [])).not.toThrow();
  });

  it("accepts qualified JOINs and aliases", () => {
    expect(() =>
      ro().validate(
        "SELECT u.id, o.total FROM public.users u JOIN sales.orders o ON o.user_id = u.id",
        []
      )
    ).not.toThrow();
  });

  it("still rejects an unqualified table reference", () => {
    expect(() => ro().validate("SELECT id FROM users", [])).toThrow(/Schema qualification/i);
  });

  it("does not demand qualification for CTE names defined in the same statement", () => {
    expect(() =>
      ro().validate(
        "WITH recent AS (SELECT id FROM public.orders WHERE created_at > now()) SELECT id FROM recent",
        []
      )
    ).not.toThrow();
  });

  it("does not treat a table alias as an unqualified table", () => {
    expect(() => ro().validate("SELECT t.id FROM public.things AS t", [])).not.toThrow();
  });
});

describe("explicit column selection", () => {
  it("rejects SELECT *", () => {
    expect(() => ro().validate("SELECT * FROM public.users", [])).toThrow(/SELECT \*/i);
  });

  it("allows COUNT(*)", () => {
    expect(() => ro().validate("SELECT COUNT(*) FROM public.users", [])).not.toThrow();
  });

  it("does not reject a string literal that merely contains 'select *'", () => {
    expect(() =>
      ro().validate("SELECT note FROM public.logs WHERE note = 'select * from x'", [])
    ).not.toThrow();
  });
});

describe("RULE-01 unbounded writes", () => {
  it("rejects DELETE without WHERE", () => {
    expect(() => rw().validate("DELETE FROM public.users", [])).toThrow(/UNBOUNDED WRITE/i);
  });

  it("rejects UPDATE without WHERE", () => {
    expect(() => rw().validate("UPDATE public.users SET name = $1", ["x"])).toThrow(
      /UNBOUNDED WRITE/i
    );
  });

  it("allows DELETE with WHERE", () => {
    expect(() => rw().validate("DELETE FROM public.users WHERE id = $1", [1])).not.toThrow();
  });

  it("rejects a DELETE hidden behind a leading comment (NEW DEFECT: startsWith evasion)", () => {
    expect(() => rw().validate("/* harmless */ DELETE FROM public.users", [])).toThrow(
      /UNBOUNDED WRITE/i
    );
  });

  it("rejects a DELETE hidden behind a leading line comment", () => {
    expect(() => rw().validate("-- report\nDELETE FROM public.users", [])).toThrow(
      /UNBOUNDED WRITE/i
    );
  });

  it("does not count the word WHERE inside a string literal as a WHERE clause", () => {
    expect(() => rw().validate("DELETE FROM public.users -- WHERE id = 1", [])).toThrow(
      /UNBOUNDED WRITE/i
    );
  });
});

describe("tier enforcement", () => {
  it("READ_ONLY rejects INSERT", () => {
    expect(() => ro().validate("INSERT INTO public.users (id) VALUES ($1)", [1])).toThrow(
      /Insufficient Privileges/i
    );
  });

  it("READ_ONLY rejects DROP", () => {
    expect(() => ro().validate("DROP TABLE public.users", [])).toThrow(/Insufficient Privileges/i);
  });

  it("READ_WRITE rejects DDL", () => {
    expect(() => rw().validate("CREATE TABLE public.t (id int)", [])).toThrow(
      /Insufficient Privileges/i
    );
  });

  it("DDL_ALLOWED permits CREATE TABLE", () => {
    expect(() => ddl().validate("CREATE TABLE public.t (id int)", [])).not.toThrow();
  });

  it("READ_ONLY rejects a data-modifying CTE (NEW DEFECT: WITH is not always a read)", () => {
    expect(() =>
      ro().validate(
        "WITH gone AS (DELETE FROM public.users WHERE id = $1 RETURNING id) SELECT id FROM gone",
        [1]
      )
    ).toThrow(/Insufficient Privileges/i);
  });

  it("READ_ONLY rejects SELECT ... FOR UPDATE (NEW DEFECT: locking read)", () => {
    expect(() => ro().validate("SELECT id FROM public.users WHERE id = $1 FOR UPDATE", [1])).toThrow(
      /Insufficient Privileges/i
    );
  });

  it("READ_ONLY rejects SELECT INTO (NEW DEFECT: creates a table)", () => {
    expect(() => ro().validate("SELECT id INTO public.copy FROM public.users", [])).toThrow(
      /Insufficient Privileges/i
    );
  });
});

describe("statement stacking (NEW DEFECT)", () => {
  it("rejects a stacked DDL statement at READ_ONLY", () => {
    expect(() => ro().validate("SELECT 1 LIMIT 1; CREATE SCHEMA evil", [])).toThrow(
      /single statement|multiple statements/i
    );
  });

  it("rejects a stacked DROP after a legitimate read", () => {
    expect(() => ro().validate("SELECT id FROM public.users; DROP TABLE public.users", [])).toThrow(
      /single statement|multiple statements/i
    );
  });

  it("allows a single trailing semicolon", () => {
    expect(() => ro().validate("SELECT id FROM public.users;", [])).not.toThrow();
  });

  it("does not mistake a semicolon inside a string literal for stacking", () => {
    expect(() =>
      ro().validate("SELECT id FROM public.users WHERE note = 'a;b'", [])
    ).not.toThrow();
  });
});

describe("high-risk operations", () => {
  it("rejects TRUNCATE at every tier including ADMIN", () => {
    for (const v of [ro(), rw(), ddl(), admin()]) {
      expect(() => v.validate("TRUNCATE public.users", [])).toThrow(/TRUNCATE/i);
    }
  });

  it("does not reject a query that merely mentions truncate in a literal (NEW DEFECT: substring scan)", () => {
    expect(() =>
      ro().validate("SELECT id FROM public.audit WHERE action = 'truncate'", [])
    ).not.toThrow();
  });

  it("restricts pg_catalog to ADMIN", () => {
    expect(() => ro().validate("SELECT relname FROM pg_catalog.pg_class", [])).toThrow(
      /pg_catalog/i
    );
    expect(() => admin().validate("SELECT relname FROM pg_catalog.pg_class", [])).not.toThrow();
  });

  it("does not reject a literal that merely mentions pg_catalog (NEW DEFECT: substring scan)", () => {
    expect(() =>
      ro().validate("SELECT id FROM public.notes WHERE body = 'pg_catalog'", [])
    ).not.toThrow();
  });
});

describe("parameter binding", () => {
  it("rejects fewer params than placeholders", () => {
    expect(() => ro().validate("SELECT id FROM public.users WHERE id = $1", [])).toThrow(
      /Parameter mismatch/i
    );
  });

  it("rejects more params than placeholders (NEW DEFECT: only under-supply was checked)", () => {
    expect(() => ro().validate("SELECT id FROM public.users WHERE id = $1", [1, 2])).toThrow(
      /Parameter mismatch/i
    );
  });

  it("accepts an exact match with repeated placeholders", () => {
    expect(() =>
      ro().validate("SELECT id FROM public.users WHERE id = $1 OR parent = $1", [1])
    ).not.toThrow();
  });
});

describe("tier configuration fails closed (NEW DEFECT)", () => {
  it("refuses to construct a validator for an unknown tier", () => {
    expect(() => new SQLValidator("READONLY" as PermissionTier)).toThrow();
  });

  it("an unknown tier must never behave more permissively than READ_ONLY", () => {
    let validator: SQLValidator;
    try {
      validator = new SQLValidator("SUPERUSER" as any);
    } catch {
      return; // constructing threw: fail-closed, which is the desired behaviour
    }
    expect(() => validator.validate("DROP TABLE public.users", [])).toThrow();
  });
});

describe("comma-separated FROM lists (NEW DEFECT: only the first table was checked)", () => {
  it("rejects an unqualified table after a comma", () => {
    expect(() => ro().validate("SELECT a.id FROM public.t a, others o", [])).toThrow(
      /Schema qualification/i
    );
  });

  it("accepts a fully qualified comma list with aliases", () => {
    expect(() =>
      ro().validate("SELECT a.id FROM public.t AS a, other.u AS b WHERE a.id = b.id", [])
    ).not.toThrow();
  });

  it("collects every table in the list for the audit trail", () => {
    const stmt = ro().validate("SELECT a.id FROM public.t a, other.u b WHERE a.id = b.id", []);
    expect(stmt.tableNames).toEqual(["public.t", "other.u"]);
  });
});

describe("data-modifying CTEs are still bounded (NEW DEFECT)", () => {
  it("rejects an unbounded DELETE hidden behind a WITH clause", () => {
    expect(() =>
      rw().validate("WITH ids AS (SELECT 1 AS id) DELETE FROM public.users", [])
    ).toThrow(/UNBOUNDED WRITE/i);
  });

  it("rejects an unbounded DELETE inside the CTE itself", () => {
    expect(() =>
      rw().validate("WITH gone AS (DELETE FROM public.users RETURNING id) SELECT id FROM gone", [])
    ).toThrow(/UNBOUNDED WRITE/i);
  });

  it("accepts a bounded one", () => {
    expect(() =>
      rw().validate(
        "WITH gone AS (DELETE FROM public.users WHERE id = $1 RETURNING id) SELECT id FROM gone",
        [1]
      )
    ).not.toThrow();
  });

  it("a subquery's WHERE does not satisfy a top-level DELETE", () => {
    expect(() =>
      rw().validate("DELETE FROM public.users USING (SELECT id FROM public.t WHERE x = 1) s", [])
    ).toThrow(/UNBOUNDED WRITE/i);
  });
});
