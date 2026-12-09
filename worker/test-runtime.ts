/**
 * Test stand-ins for the Workers runtime: the `DurableObject` base class from `cloudflare:workers`, and
 * Durable Object SQL storage backed by Node's built-in SQLite.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

export class DurableObject<Env = unknown> {
  constructor(
    protected ctx: unknown,
    protected env: Env,
  ) {}
}

/** SQL storage with the subset of the Durable Object API the state object uses. */
export function testStorage() {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...params: SQLInputValue[]) {
      // Several statements without parameters (the schema) run as one script.
      if (!params.length && query.trim().replace(/;\s*$/, "").includes(";")) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const statement = db.prepare(query);
      const rows = statement.columns().length ? statement.all(...params) : (statement.run(...params), []);
      return { toArray: () => rows };
    },
  };
  return {
    sql: sql as unknown as SqlStorage,
    transactionSync<T>(closure: () => T): T {
      db.exec("BEGIN");
      try {
        const result = closure();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
