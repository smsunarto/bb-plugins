import { Database, type SQLQueryBindings } from "bun:sqlite";
import { mock } from "bun:test";

/**
 * Stand-in for `better-sqlite3` under `bun test`, backed by `bun:sqlite`.
 *
 * Matches the `better-sqlite3` surface that plugin tests and the SDK's fake
 * host rely on: strict named-parameter binding, `.open`, `.pragma()`, and
 * `statement.get()` returning `undefined` instead of `null` for missing rows.
 */
class TestDatabase extends Database {
  #open = true;

  constructor(filename?: string) {
    super(filename, { strict: true });
  }

  get open(): boolean {
    return this.#open;
  }

  pragma(source: string): unknown[] {
    return this.query(`PRAGMA ${source}`).all();
  }

  override prepare<ReturnType, ParamsType extends SQLQueryBindings | SQLQueryBindings[]>(
    sql: string,
    params?: ParamsType,
  ) {
    const statement = super.prepare<ReturnType, ParamsType>(sql, params);
    const get = statement.get.bind(statement);
    statement.get = (...bindings) =>
      get(...bindings) ?? (undefined as unknown as ReturnType | null);
    return statement;
  }

  override close(throwOnError?: boolean): void {
    super.close(throwOnError);
    this.#open = false;
  }
}

mock.module("better-sqlite3", () => ({ default: TestDatabase }));
