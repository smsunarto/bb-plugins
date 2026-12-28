import type { Database } from "./migrations.ts";

/** Columns only a Captain on the old local Tasks filled in. */
const LOCAL_COLUMNS = [
  ["captain_repos", "tasks_project_key"],
  ["task_owners", "task_id"],
  ["issue_threads", "task_id"],
  ["crew_reports", "task_id"],
  ["asks", "task_key"],
  ["notes", "task_key"],
] as const;

/**
 * Whether this database belongs to an install whose Captains still keep their
 * tasks in local Tasks. Read before any migration, on whatever schema an older
 * build left, and writes nothing.
 */
export function onLocalTasks(db: Database): boolean {
  const has = (table: string, column: string) =>
    db
      .prepare<[string, string], unknown>("SELECT 1 FROM pragma_table_info(?) WHERE name=?")
      .get(table, column) !== undefined;
  if (
    has("cutover_state", "tasksMode") &&
    db.prepare("SELECT 1 FROM cutover_state WHERE tasksMode='v2'").get() !== undefined
  )
    return false;
  return LOCAL_COLUMNS.some(
    ([table, column]) =>
      has(table, column) &&
      db.prepare(`SELECT 1 FROM ${table} WHERE ${column} IS NOT NULL LIMIT 1`).get() !== undefined,
  );
}
