/**
 * Test stand-in for the D1 binding, backed by Node's built-in SQLite. It covers what the Worker uses:
 * `prepare().bind()`, `run()`, and `batch()` run as one transaction.
 */
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

class Statement {
  constructor(
    private readonly db: DatabaseSync,
    readonly sql: string,
    readonly params: SQLInputValue[] = [],
  ) {}
  bind(...params: SQLInputValue[]): Statement {
    return new Statement(this.db, this.sql, params);
  }
  execute() {
    const statement = this.db.prepare(this.sql);
    if (statement.columns().length)
      return { results: statement.all(...this.params), success: true, meta: {} };
    const info = statement.run(...this.params);
    return { results: [], success: true, meta: { changes: Number(info.changes) } };
  }
  run() {
    return Promise.resolve(this.execute());
  }
}

export function testD1(migrations: string[]): { binding: D1Database; db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  for (const file of migrations) db.exec(readFileSync(file, "utf8"));
  const binding = {
    prepare: (sql: string) => new Statement(db, sql),
    batch: (statements: Statement[]) => {
      db.exec("BEGIN");
      try {
        const results = statements.map((s) => s.execute());
        db.exec("COMMIT");
        return Promise.resolve(results);
      } catch (error) {
        db.exec("ROLLBACK");
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
  };
  return { binding: binding as unknown as D1Database, db };
}
