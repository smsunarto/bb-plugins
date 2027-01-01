import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";

export type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** Statements prepared once each, and the id a thread's Captain rows are kept under. */
export function sqlOps(db: Database) {
  const stmts = new Map<string, ReturnType<Database["prepare"]>>();
  const stmt = (sql: string) => {
    let s = stmts.get(sql);
    if (!s) stmts.set(sql, (s = db.prepare<unknown[], unknown>(sql)));
    return s as unknown as {
      run: (...p: unknown[]) => { changes: number; lastInsertRowid: number | bigint };
      get: (...p: unknown[]) => unknown;
      all: (...p: unknown[]) => unknown[];
    };
  };
  const get = <R = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    stmt(sql).get(...params) as R | undefined;
  return {
    run: (sql: string, params: unknown[] = []) => stmt(sql).run(...params),
    get,
    all: <R = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
      stmt(sql).all(...params) as R[],
    /**
     * The `captain_id` for a thread. A Captain's id never changes, and everything
     * outside the store names it by the thread it runs on now, so each query maps
     * the one to the other here and back in `activeThread`.
     *
     * A thread that is no Captain's active one stands for itself: rows can come
     * before their Captain has its own row, and a former thread's belong to nobody.
     * Null, which matches nothing, for a `captain_id`: no caller may name one.
     */
    owner(threadId: string | null): string | null {
      if (threadId === null) return null;
      const row = get<{ captain_id: string }>(
        "SELECT captain_id FROM captains WHERE active_thread_id = ?",
        [threadId],
      );
      return row?.captain_id ?? (threadId.startsWith("cap_") ? null : threadId);
    },
  };
}

/** SQL for the thread that the Captain of a row of `table` runs on now; see `owner`. */
export const activeThread = (table: string): string =>
  `COALESCE((SELECT active_thread_id FROM captains WHERE captains.captain_id = ${table}.captain_id), ${table}.captain_id)`;

export const IN_IDS = "IN (SELECT value FROM json_each(?))";

/** Ids as one JSON parameter for `IN (SELECT value FROM json_each(?))`: one statement for any count. */
export const idList = (ids: readonly string[]): string => JSON.stringify([...new Set(ids)]);

export function parseColumn<T>(raw: string | null, schema: z.ZodType<T>): T | null {
  if (raw === null) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * SQL for the rows Captain shows. A row an earlier build left on a task that
 * never went to Linear keeps its old key and an archive locator; it stays in
 * the database, and out of every read.
 */
export const visibleReference =
  "(excluded_archive_locator IS NULL AND (linear_issue_id IS NOT NULL OR task_key IS NULL))";
