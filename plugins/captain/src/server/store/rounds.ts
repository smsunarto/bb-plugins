import { sqlOps, type Database } from "./sql.ts";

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
  const { all, run, owner } = sqlOps(db);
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
      [owner(captainId), taskId, repo ?? null, repo ?? null, limit],
    ).map((row) => Object.assign(JSON.parse(row.data), { captainId, taskId }));
  }
  return {
    roundHistory,
    reviewRound: (captainId: string, taskId: string, repo?: string): Round | null =>
      roundHistory(captainId, taskId, repo, 1)[0] ?? null,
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
          owner(r.captainId),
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
      return next;
    },
  };
}
