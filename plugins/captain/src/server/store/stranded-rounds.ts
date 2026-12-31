import { sqlOps, type Database } from "./sql.ts";

/**
 * Give rounds that older `switch-model` moves left on a former Captain id to the
 * Captain that owns that id now. A former id without exactly one owner is left alone.
 *
 * Rows keep their rowid, so the newest round recorded stays the one read. A successor
 * that reviewed the same task again restarted at version 1; its rows are renumbered to
 * follow the older ones, so no round is dropped and the next save cannot collide.
 */
export function adoptStrandedRounds(db: Database): void {
  const { all, get, run } = sqlOps(db);
  const owners = `WITH owners AS (SELECT former_id, captain_id AS owner
    FROM captain_predecessors GROUP BY former_id HAVING COUNT(*) = 1)`;
  if (!get(`${owners} SELECT 1 FROM owners JOIN review_rounds ON captain_id = former_id LIMIT 1`))
    return;
  db.transaction(() => {
    const rows = all<{
      id: number;
      captain: string;
      owner: string;
      issue: string;
      version: number;
    }>(
      `${owners} SELECT r.rowid AS id, r.captain_id AS captain, COALESCE(o.owner, r.captain_id) AS owner,
        json_array(COALESCE(o.owner, r.captain_id), r.task_id, r.linear_issue_id) AS issue, r.version
       FROM review_rounds r LEFT JOIN owners o ON o.former_id = r.captain_id
       WHERE COALESCE(o.owner, r.captain_id) IN (SELECT owner FROM owners) ORDER BY r.rowid`,
    );
    const latest = new Map<string, number>();
    const moved = rows.flatMap((row) => {
      const version = Math.max(row.version, (latest.get(row.issue) ?? 0) + 1);
      latest.set(row.issue, version);
      return row.owner === row.captain && row.version === version ? [] : [{ ...row, version }];
    });
    // Newest first: each version is free by the time an older row could need it.
    for (const { id, owner, version } of moved.reverse())
      run("UPDATE review_rounds SET captain_id = ?, version = ? WHERE rowid = ?", [
        owner,
        version,
        id,
      ]);
  })();
}
