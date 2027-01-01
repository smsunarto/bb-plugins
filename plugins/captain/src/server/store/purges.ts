import type { Database } from "./migrations.ts";
import { sqlOps } from "./references.ts";

/** When each Drive's next daily purge is due. Created on its own, so it takes no numbered migration. */
export function purgeTables(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS drive_purges (
    captain_id TEXT PRIMARY KEY, due_at INTEGER NOT NULL)`);
  const { run, get } = sqlOps(db);
  return {
    purgeDueAt: (captainId: string): number | null =>
      get<{ due: number }>("SELECT due_at AS due FROM drive_purges WHERE captain_id = ?", [
        captainId,
      ])?.due ?? null,
    setPurgeDue: (captainId: string, at: number): void => {
      run(
        `INSERT INTO drive_purges (captain_id, due_at) VALUES (?, ?)
         ON CONFLICT (captain_id) DO UPDATE SET due_at = excluded.due_at`,
        [captainId, at],
      );
    },
  };
}
