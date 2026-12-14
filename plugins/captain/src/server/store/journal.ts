import type { Database } from "./migrations.ts";
export type Intent = {
  operation_id: string;
  logical_key: string;
  kind: string;
  captain_id: string;
  organization_id: string;
  team_id: string;
  issue_id: string | null;
  sender_thread_id: string;
  sender_role: string | null;
  author_name: string;
  payload_json: string;
  payload_fingerprint: string;
  created_at: number;
  status: string;
  quarantine_reason?: string | null;
};
type Evidence = {
  id: string;
  threadId: string;
  authorName: string;
  kind: string;
  firstLine: string;
  field: string | null;
  value: string | null;
  head: string | null;
  role: string | null;
  captainId: string;
};
export function journal(db: Database) {
  const committed = db.prepare<[string], Intent>(
    "SELECT * FROM write_intents WHERE logical_key=? AND status='committed' LIMIT 1",
  );
  const active = db.prepare<[string], Intent>(
    "SELECT * FROM write_intents WHERE logical_key=? AND status IN ('pending','quarantined')",
  );
  return {
    answerScopes(captainId: string, issueId: string, askId: string) {
      return db
        .prepare<
          string[],
          { organizationId: string; teamId: string }
        >(`SELECT organization_id AS organizationId,team_id AS teamId FROM captain_comments
 WHERE captain_id=? AND issue_id=? AND kind='asked'
 UNION SELECT organization_id,team_id FROM write_intents WHERE captain_id=? AND issue_id=? AND logical_key=?
 UNION SELECT organization_id,team_id FROM crew_reports WHERE captain_id=? AND linear_issue_id=? AND organization_id IS NOT NULL AND team_id IS NOT NULL`)
        .all(captainId, issueId, captainId, issueId, "comment_asked:" + askId, captainId, issueId);
    },
    ownsAnswer: (id: string) =>
      !!(active.get("comment_answered:" + id) ?? committed.get("comment_answered:" + id)),
    reserveIntent: db.transaction((i: Intent, once: boolean) => {
      // Ownership changes in the same transaction as the reservation, even after a crash.
      if (i.kind === "comment_answered")
        db.prepare("DELETE FROM held_answer_comments WHERE id=?").run(
          i.logical_key.slice("comment_answered:".length),
        );
      const prior = active.get(i.logical_key) ?? (once ? committed.get(i.logical_key) : undefined);
      if (prior) return prior;
      db.prepare(`INSERT INTO write_intents(operation_id,logical_key,kind,captain_id,organization_id,team_id,issue_id,sender_thread_id,sender_role,author_name,payload_json,payload_fingerprint,created_at,updated_at,status)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')`).run(
        i.operation_id,
        i.logical_key,
        i.kind,
        i.captain_id,
        i.organization_id,
        i.team_id,
        i.issue_id,
        i.sender_thread_id,
        i.sender_role,
        i.author_name,
        i.payload_json,
        i.payload_fingerprint,
        i.created_at,
        i.created_at,
      );
      return i;
    }),
    hasAskIntent: (kind: "asked" | "answered", id: string) =>
      !!active.get("comment_" + kind + ":" + id),
    isPending: (id: string) =>
      !!db.prepare("SELECT 1 FROM write_intents WHERE operation_id=? AND status='pending'").get(id),
    pendingIntents: () =>
      db
        .prepare<[], Intent & { updated_at: number }>(
          `SELECT *,row_number() OVER (PARTITION BY captain_id ORDER BY updated_at,rowid) AS turn
 FROM write_intents WHERE status='pending' ORDER BY turn,updated_at,rowid LIMIT 20`,
        )
        .all(),
    finishIntent: db.transaction(
      (
        i: Intent,
        status: "committed" | "quarantined" | "abandoned" | "pending",
        note: string | null,
        at: number,
        commit?: () => void,
      ) => {
        const changed = db
          .prepare(
            "UPDATE write_intents SET status=?,warning=?,quarantine_reason=?,updated_at=? WHERE operation_id=? AND status='pending'",
          )
          .run(
            status,
            status === "committed" ? note : null,
            status === "quarantined" ? note : null,
            at,
            i.operation_id,
          );
        if (changed.changes) commit?.();
      },
    ),
    recordCaptainComment(
      i: Intent,
      line: string,
      field: string | null,
      value: string | null,
      head: string | null,
    ) {
      db.prepare("INSERT INTO captain_comments VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
        i.operation_id,
        i.captain_id,
        i.organization_id,
        i.team_id,
        i.issue_id,
        i.kind.slice(8),
        i.sender_thread_id,
        i.author_name,
        line,
        field,
        value,
        head,
        i.created_at,
      );
    },
    recordProvenance(i: Intent) {
      db.prepare(
        "UPDATE crew_reports SET captain_id=?,author_name=?,role=?,organization_id=?,team_id=? WHERE linear_comment_id=?",
      ).run(
        i.captain_id,
        i.author_name,
        i.sender_role,
        i.organization_id,
        i.team_id,
        i.operation_id,
      );
    },
    evidence(org: string, team: string, issue: string) {
      return db
        .prepare<
          string[],
          Evidence
        >(`SELECT comment_id AS id,thread_id AS threadId,author_name AS authorName,kind,first_line AS firstLine,verdict_field AS field,verdict_value AS value,verdict_head AS head,NULL AS role,captain_id AS captainId FROM captain_comments WHERE organization_id=? AND team_id=? AND issue_id=?
 UNION ALL SELECT linear_comment_id,thread_id,author_name,CASE WHEN notify=1 THEN 'report' ELSE 'milestone' END,first_line,NULL,NULL,NULL,role,captain_id FROM crew_reports WHERE organization_id=? AND team_id=? AND linear_issue_id=? AND author_name IS NOT NULL`)
        .all(org, team, issue, org, team, issue);
    },
    reportForComment(id: string) {
      return db
        .prepare<[string], { id: number }>("SELECT id FROM crew_reports WHERE linear_comment_id=?")
        .get(id)?.id;
    },
  };
}
