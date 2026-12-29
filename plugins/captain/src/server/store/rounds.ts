import { SUPERSEDED_ANSWER } from "../../contract/ship.ts";
import { ensureColumns, type Database } from "./migrations.ts";
import { sqlOps } from "./references.ts";

export type Finding = {
  id: string;
  severity: string;
  blocker: boolean;
  detail: string;
  introduced: number;
  reopened?: number;
};
export type Round = {
  bbProjectId: string | null;
  captainId: string;
  taskId: string;
  repo: string;
  hostId: string | null;
  targetRepo: string;
  branch: string;
  round: number;
  version: number;
  baseRef: string;
  baseSha: string;
  priorSha: string | null;
  priorBase: string | null;
  currentSha: string;
  reviewerThreadId: string;
  sourceReportCommentId: string | null;
  sourceReportToken: string | null;
  /** The newest report handled when the round was last sent or rescoped. Later ones are new. */
  reportFloor: number;
  findings: Finding[];
  // By finding ID, or by token for a report whose findings Captain could not count.
  // Legacy strings have no scope and cannot adjudicate a re-reported finding.
  dispositions: Record<string, string | { reason: string; round: number; head: string }>;
  acceptedDecisions: string[];
  fixtureRefs: string[];
  checkEvidence: string[];
  finalRound: boolean;
  rescopeReason: string | null;
  standaloneBaseline: string | null;
  updatedAt: number;
};

export function roundsTables(db: Database) {
  const { all, run } = sqlOps(db);
  db.exec(`CREATE TABLE IF NOT EXISTS review_rounds (
 captain_id TEXT NOT NULL,task_id TEXT,linear_issue_id TEXT,repo TEXT NOT NULL,
 host_id TEXT,target_repo TEXT NOT NULL,branch TEXT NOT NULL,round INTEGER NOT NULL,version INTEGER NOT NULL,
 base_ref TEXT NOT NULL,base_sha TEXT NOT NULL,prior_sha TEXT,prior_base TEXT,current_sha TEXT NOT NULL,
 reviewer_thread_id TEXT NOT NULL,source_report_comment_id TEXT,source_report_token TEXT,report_floor INTEGER NOT NULL,
 findings_json TEXT NOT NULL,dispositions_json TEXT NOT NULL,accepted_decisions_json TEXT NOT NULL,
 fixture_refs_json TEXT NOT NULL,check_evidence_json TEXT NOT NULL,final_round INTEGER NOT NULL,
 rescope_reason TEXT,standalone_baseline TEXT,updated_at INTEGER NOT NULL,
 CHECK ((task_id IS NULL) != (linear_issue_id IS NULL)),
 UNIQUE(captain_id,task_id,repo,version), UNIQUE(captain_id,linear_issue_id,repo,version))`);
  ensureColumns(db, "review_rounds", ["host_id TEXT", "bb_project_id TEXT"]);
  // Before #628 a replacement Review was saved with floor 0, which forgot what had been handled.
  // Every floor is a report that was there at a send, so the highest one so far still holds.
  const floor = `(SELECT MAX(sent.report_floor) FROM review_rounds sent
 WHERE sent.captain_id=r.captain_id AND sent.linear_issue_id=r.linear_issue_id AND sent.rowid<=r.rowid)`;
  /** Every saved state of a task's round, newest first. */
  function roundHistory(captainId: string, taskId: string, repo?: string, limit = -1): Round[] {
    return all<{ data: string }>(
      `SELECT json_object('bbProjectId',bb_project_id,'repo',repo,'hostId',host_id,'targetRepo',target_repo,'branch',branch,'round',round,'version',version,
 'baseRef',base_ref,'baseSha',base_sha,'priorSha',prior_sha,'priorBase',prior_base,'currentSha',current_sha,
 'reviewerThreadId',reviewer_thread_id,'sourceReportCommentId',source_report_comment_id,'sourceReportToken',source_report_token,
 'reportFloor',${floor},'findings',json(findings_json),'dispositions',json(dispositions_json),
 'acceptedDecisions',json(accepted_decisions_json),'fixtureRefs',json(fixture_refs_json),'checkEvidence',json(check_evidence_json),
 'finalRound',json(iif(final_round,'true','false')),'rescopeReason',rescope_reason,'standaloneBaseline',standalone_baseline,
 'updatedAt',updated_at) data FROM review_rounds r WHERE captain_id=? AND linear_issue_id=? AND (? IS NULL OR LOWER(repo)=LOWER(?)) ORDER BY rowid DESC LIMIT ?`,
      [captainId, taskId, repo ?? null, repo ?? null, limit],
    ).map((row) => Object.assign(JSON.parse(row.data), { captainId, taskId }));
  }
  return {
    roundHistory,
    reviewRound: (captainId: string, taskId: string, repo?: string): Round | null =>
      roundHistory(captainId, taskId, repo, 1)[0] ?? null,
    /** Saves a round, and closes every Captain's open ship question on the task in another repo. */
    saveRound(r: Round, now: number): Round {
      const next = { ...r, version: r.version + 1, updatedAt: now };
      // Append only. The unique version rejects concurrent edits based on the same snapshot.
      run(
        `INSERT INTO review_rounds(bb_project_id,captain_id,linear_issue_id,repo,host_id,target_repo,branch,round,version,base_ref,base_sha,prior_sha,prior_base,current_sha,
 reviewer_thread_id,source_report_comment_id,source_report_token,report_floor,findings_json,dispositions_json,accepted_decisions_json,
 fixture_refs_json,check_evidence_json,final_round,rescope_reason,standalone_baseline,updated_at)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          r.bbProjectId,
          r.captainId,
          r.taskId,
          r.repo,
          r.hostId,
          r.targetRepo,
          r.branch,
          r.round,
          next.version,
          r.baseRef,
          r.baseSha,
          r.priorSha,
          r.priorBase,
          r.currentSha,
          r.reviewerThreadId,
          r.sourceReportCommentId,
          r.sourceReportToken,
          r.reportFloor,
          JSON.stringify(r.findings),
          JSON.stringify(r.dispositions),
          JSON.stringify(r.acceptedDecisions),
          JSON.stringify(r.fixtureRefs),
          JSON.stringify(r.checkEvidence),
          Number(r.finalRound),
          r.rescopeReason,
          r.standaloneBaseline,
          now,
        ],
      );
      // Left undelivered, so the background check tells each Captain.
      if (!r.repo.startsWith("local:"))
        run(
          `UPDATE asks SET answer=?,answered_by='captain',answered_at=? WHERE kind='ship' AND answer IS NULL AND linear_issue_id=?
 AND LOWER(CASE WHEN json_valid(ship_data) THEN json_extract(ship_data,'$.repo') END)<>LOWER(?)`,
          [SUPERSEDED_ANSWER, now, r.taskId, r.targetRepo],
        );
      return next;
    },
  };
}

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
