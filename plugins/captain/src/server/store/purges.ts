import { sqlOps, type Database } from "./sql.ts";

/** When each Drive's next daily purge is due. Keyed by the Drive's thread id. */
export function purgeTables(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS drive_purges (
    thread_id TEXT PRIMARY KEY, due_at INTEGER NOT NULL)`);
  const { run, get } = sqlOps(db);
  return {
    purgeDueAt: (threadId: string): number | null =>
      get<{ due: number }>("SELECT due_at AS due FROM drive_purges WHERE thread_id = ?", [threadId])
        ?.due ?? null,
    setPurgeDue: (threadId: string, at: number): void => {
      run(
        `INSERT INTO drive_purges (thread_id, due_at) VALUES (?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET due_at = excluded.due_at`,
        [threadId, at],
      );
    },
  };
}
