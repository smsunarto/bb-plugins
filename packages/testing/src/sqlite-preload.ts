import { Database, type SQLQueryBindings } from "bun:sqlite";
import { mock } from "bun:test";

// bun:sqlite can reuse a previous call's values, or start with NULLs, even
// in strict mode. better-sqlite3 requires a fresh binding for each call.
function requireBindings<Args extends unknown[], Result>(invoke: (...args: Args) => Result) {
  return (...args: Args) => {
    if (!args.length || (args.length === 1 && Array.isArray(args[0]) && !args[0].length)) {
      throw new RangeError("Too few parameter values were provided");
    }
    return invoke(...args);
  };
}

/**
 * Stand-in for `better-sqlite3` under `bun test`, backed by `bun:sqlite`.
 *
 * Matches the `better-sqlite3` surface that plugin tests and the SDK's fake
 * host rely on: strict bindings, foreign keys, `.name`, `.open`, `.pragma()`, and
 * `statement.get()` returning `undefined` instead of `null` for missing rows.
 */
class TestDatabase extends Database {
  #open = true;

  constructor(filename?: string) {
    super(filename, { strict: true });
    this.exec("PRAGMA foreign_keys = ON");
  }

  get name(): string {
    return this.filename;
  }

  get open(): boolean {
    return this.#open;
  }

  pragma(source: string, options?: { simple?: boolean }): unknown {
    const statement = this.query(`PRAGMA ${source}`);
    return options?.simple ? statement.values()[0]?.[0] : statement.all();
  }

  override prepare<ReturnType, ParamsType extends SQLQueryBindings | SQLQueryBindings[]>(
    sql: string,
    params?: ParamsType,
  ) {
    const statement = super.prepare<ReturnType, ParamsType>(sql, params);
    if (statement.paramsCount > 0 && params === undefined) {
      statement.run = requireBindings(statement.run.bind(statement));
      statement.get = requireBindings(statement.get.bind(statement));
      statement.all = requireBindings(statement.all.bind(statement));
      statement.iterate = requireBindings(statement.iterate.bind(statement));
    }
    const get = statement.get.bind(statement);
    statement.get = (...bindings) =>
      get(...bindings) ?? (undefined as unknown as ReturnType | null);
    // Cached statements can only be reused with their original connection.
    return Object.assign(statement, { database: this });
  }

  override close(throwOnError?: boolean): void {
    super.close(throwOnError);
    this.#open = false;
  }
}

mock.module("better-sqlite3", () => ({ default: TestDatabase }));
