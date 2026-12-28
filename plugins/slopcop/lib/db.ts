// Persistence. Migrations are append-only by statement index — never reorder
// or edit a shipped statement, only push new ones.
import { createFeedbackStore } from "./feedback-store";
import {
  recordedPrioritySchema,
  runStatusSchema,
  triggerSchema,
  type Rule,
  type Run,
  type RunComment,
  type Condition,
  type Trigger,
  type ThreadRequest,
  type CommentTriggerEvent,
  type TriggerCommentSource,
} from "./types";

// The plugin SDK's database handle is better-sqlite3; typed structurally so
// this module stays unit-testable without importing the driver.
export interface Database {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
}

export const MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS rules (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     repo TEXT NOT NULL,
     enabled INTEGER NOT NULL DEFAULT 1,
     mode TEXT NOT NULL DEFAULT 'shadow',
     triggers TEXT NOT NULL,
     conditions TEXT NOT NULL,
     author_trust TEXT NOT NULL DEFAULT 'write_access',
     prompt TEXT NOT NULL DEFAULT '',
     request TEXT,
     dedupe TEXT NOT NULL DEFAULT 'once_per_pr',
     review_strategy TEXT NOT NULL DEFAULT 'update',
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS runs (
     id TEXT PRIMARY KEY,
     rule_id TEXT NOT NULL,
     rule_name TEXT NOT NULL,
     repo TEXT NOT NULL,
     pr_number INTEGER NOT NULL,
     pr_title TEXT NOT NULL DEFAULT '',
     pr_author TEXT NOT NULL DEFAULT '',
     head_sha TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL,
     mode TEXT NOT NULL DEFAULT 'shadow',
     detail TEXT,
     thread_id TEXT,
     comment_count INTEGER NOT NULL DEFAULT 0,
     started_at INTEGER NOT NULL,
     finished_at INTEGER
   )`,
  `CREATE TABLE IF NOT EXISTS run_comments (
     run_id TEXT NOT NULL,
     github_id TEXT,
     kind TEXT NOT NULL,
     path TEXT,
     line INTEGER,
     url TEXT,
     body_excerpt TEXT NOT NULL DEFAULT '',
     attribution TEXT NOT NULL DEFAULT 'marker'
   )`,
  `CREATE INDEX IF NOT EXISTS idx_runs_rule ON runs(rule_id, started_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_runs_pr ON runs(repo, pr_number)`,
  `CREATE INDEX IF NOT EXISTS idx_comments_run ON run_comments(run_id)`,
  // Seen-PR cursor: distinguishes "newly ready" from "was already ready when
  // the rule was created", so enabling a rule does not review the backlog.
  `CREATE TABLE IF NOT EXISTS seen_prs (
     repo TEXT NOT NULL,
     pr_number INTEGER NOT NULL,
     head_sha TEXT NOT NULL,
     was_draft INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (repo, pr_number)
   )`,
  // APPEND ONLY, and never renumber. Migrations are keyed by statement INDEX,
  // so an inserted statement inherits an already-applied index and is silently
  // skipped — which happened twice while adding `visibility` below. Both slots
  // it briefly occupied are now burned on existing installs, so it lives at the
  // end and everything before it must stay put.
  `CREATE INDEX IF NOT EXISTS idx_rules_repo ON rules(repo)`,
  `ALTER TABLE rules ADD COLUMN visibility TEXT NOT NULL DEFAULT 'visible'`,
  // Per-repo backlog watermark. Without this, "first sighting is not a trigger"
  // cannot distinguish a PR that predates watching from one just opened.
  `CREATE TABLE IF NOT EXISTS watched_repos (
     repo TEXT PRIMARY KEY,
     bootstrapped_at INTEGER NOT NULL
   )`,
  `ALTER TABLE runs ADD COLUMN target_kind TEXT NOT NULL DEFAULT 'pull_request'`,
  `CREATE TABLE IF NOT EXISTS seen_issues (
     repo TEXT NOT NULL,
     issue_number INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (repo, issue_number)
   )`,
  `CREATE TABLE IF NOT EXISTS watched_issue_repos (
     repo TEXT PRIMARY KEY,
     bootstrapped_at INTEGER NOT NULL
   )`,
  `ALTER TABLE runs ADD COLUMN trigger_event_id TEXT`,
  `CREATE TABLE IF NOT EXISTS comment_cursors (
     repo TEXT NOT NULL,
     source TEXT NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (repo, source)
   )`,
  `CREATE TABLE IF NOT EXISTS comment_trigger_events (
     rule_id TEXT NOT NULL,
     source TEXT NOT NULL,
     comment_id TEXT NOT NULL,
     repo TEXT NOT NULL,
     pr_number INTEGER NOT NULL,
     author TEXT NOT NULL DEFAULT '',
     author_association TEXT NOT NULL DEFAULT 'NONE',
     matched_keyword TEXT NOT NULL,
     url TEXT,
     created_at INTEGER NOT NULL,
     status TEXT NOT NULL DEFAULT 'pending',
     detail TEXT,
     PRIMARY KEY (rule_id, source, comment_id)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_comment_events_pending
     ON comment_trigger_events(repo, status, created_at)`,
  `ALTER TABLE rules ADD COLUMN comment_trigger_enabled_at INTEGER`,
  // A finding's P0-P2 priority (P3 before it folded into P2), read from its marker. Null for summaries and
  // for comments recorded before priorities existed.
  `ALTER TABLE run_comments ADD COLUMN priority INTEGER`,
  // One review thread per rule and PR, kept open for follow-up reviews until
  // the PR closes. `settled_at` ends its reuse.
  `CREATE TABLE IF NOT EXISTS review_threads (
     rule_id TEXT NOT NULL,
     repo TEXT NOT NULL,
     pr_number INTEGER NOT NULL,
     thread_id TEXT NOT NULL,
     settled_at INTEGER,
     PRIMARY KEY (rule_id, repo, pr_number)
   )`,
];

function hasColumn(db: Database, table: string, column: string): boolean {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((row) => typeof row === "object" && row !== null && Reflect.get(row, "name") === column);
}

export function repairIssueSchema(db: Database): void {
  if (!hasColumn(db, "runs", "target_kind")) {
    db.exec(`ALTER TABLE runs ADD COLUMN target_kind TEXT NOT NULL DEFAULT 'pull_request'`);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS seen_issues (
     repo TEXT NOT NULL,
     issue_number INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (repo, issue_number)
   )`);
  db.exec(`CREATE TABLE IF NOT EXISTS watched_issue_repos (
     repo TEXT PRIMARY KEY,
     bootstrapped_at INTEGER NOT NULL
   )`);
}

export function repairKeywordSchema(db: Database): void {
  const columns = [
    ["rules", "comment_keywords", `TEXT NOT NULL DEFAULT '[]'`],
    ["rules", "requester_trust", `TEXT NOT NULL DEFAULT 'write_access'`],
    ["runs", "trigger", `TEXT NOT NULL DEFAULT 'manual'`],
    ["runs", "trigger_event_id", `TEXT`],
    ["rules", "comment_trigger_enabled_at", `INTEGER`],
    ["run_comments", "priority", `INTEGER`],
  ] as const;
  for (const [table, column, definition] of columns) {
    if (!hasColumn(db, table, column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS comment_cursors (
     repo TEXT NOT NULL,
     source TEXT NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (repo, source)
   )`);
  db.exec(`CREATE TABLE IF NOT EXISTS comment_trigger_events (
     rule_id TEXT NOT NULL,
     source TEXT NOT NULL,
     comment_id TEXT NOT NULL,
     repo TEXT NOT NULL,
     pr_number INTEGER NOT NULL,
     author TEXT NOT NULL DEFAULT '',
     author_association TEXT NOT NULL DEFAULT 'NONE',
     matched_keyword TEXT NOT NULL,
     url TEXT,
     created_at INTEGER NOT NULL,
     status TEXT NOT NULL DEFAULT 'pending',
     detail TEXT,
     PRIMARY KEY (rule_id, source, comment_id)
   )`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_comment_events_pending
     ON comment_trigger_events(repo, status, created_at)`);
}

type Row = Record<string, unknown>;

function text(row: Row, key: string, fallback = ""): string {
  const value = row[key];
  return typeof value === "string" ? value : fallback;
}
function num(row: Row, key: string, fallback = 0): number {
  const value = row[key];
  return typeof value === "number" ? value : fallback;
}
function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function rowToRule(row: Row): Rule {
  return {
    id: text(row, "id"),
    name: text(row, "name"),
    repo: text(row, "repo"),
    enabled: num(row, "enabled") === 1,
    mode: text(row, "mode", "shadow") === "live" ? "live" : "shadow",
    triggers: parseJson<Trigger[]>(row.triggers, ["ready_for_review"]),
    commentKeywords: parseJson<string[]>(row.comment_keywords, []),
    conditions: parseJson<Condition[]>(row.conditions, []),
    authorTrust: text(row, "author_trust", "write_access") as Rule["authorTrust"],
    requesterTrust: text(row, "requester_trust", "write_access") as Rule["requesterTrust"],
    commentTriggerEnabledAt:
      typeof row.comment_trigger_enabled_at === "number" ? row.comment_trigger_enabled_at : null,
    prompt: text(row, "prompt"),
    request: parseJson<ThreadRequest | null>(row.request, null),
    dedupe: text(row, "dedupe", "once_per_pr") as Rule["dedupe"],
    reviewStrategy: text(row, "review_strategy", "update") as Rule["reviewStrategy"],
    visibility: text(row, "visibility", "visible") === "hidden" ? "hidden" : "visible",
    createdAt: num(row, "created_at"),
    updatedAt: num(row, "updated_at"),
  };
}

export function rowToRun(row: Row): Run {
  return {
    id: text(row, "id"),
    ruleId: text(row, "rule_id"),
    ruleName: text(row, "rule_name"),
    repo: text(row, "repo"),
    targetKind: text(row, "target_kind", "pull_request") === "issue" ? "issue" : "pull_request",
    prNumber: num(row, "pr_number"),
    prTitle: text(row, "pr_title"),
    prAuthor: text(row, "pr_author"),
    headSha: text(row, "head_sha"),
    trigger: triggerSchema.parse(row.trigger),
    triggerEventId: typeof row.trigger_event_id === "string" ? row.trigger_event_id : null,
    status: runStatusSchema.parse(row.status),
    mode: text(row, "mode", "shadow") === "live" ? "live" : "shadow",
    detail: typeof row.detail === "string" ? row.detail : null,
    threadId: typeof row.thread_id === "string" ? row.thread_id : null,
    commentCount: num(row, "comment_count"),
    startedAt: num(row, "started_at"),
    finishedAt: typeof row.finished_at === "number" ? row.finished_at : null,
  };
}

/**
 * For dedupe, every run counts except one the gate skipped or one that failed;
 * those leave the target open for another attempt.
 */
const COUNTS_AS_RUN = `status NOT IN ('skipped', 'failed')`;

/** A run that owns a review thread: every `reviewing` row, and every claimed one. */
export type ThreadRun = Run & { threadId: string };

export function createStore(db: Database) {
  // Slots 20–22 have shipped with different meanings. As with the run
  // indexes, install the optional reader columns by shape on either history.
  for (const column of ["body", "diff_hunk"]) {
    if (!hasColumn(db, "run_comments", column)) {
      db.exec(`ALTER TABLE run_comments ADD COLUMN ${column} TEXT`);
    }
  }
  // Some installations already used migration 20 for lens_models. These
  // optional indexes can be installed on either schema without claiming it.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_runs_thread ON runs(thread_id) WHERE thread_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_runs_reviewing ON runs(started_at) WHERE status = 'reviewing';
    CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started_at DESC);
  `);
  return {
    reviews: createFeedbackStore(db),
    listRules(): Rule[] {
      return (db.prepare(`SELECT * FROM rules ORDER BY name`).all() as Row[]).map(rowToRule);
    },

    getRule(id: string): Rule | null {
      const row = db.prepare(`SELECT * FROM rules WHERE id = ?`).get(id) as Row | undefined;
      return row === undefined ? null : rowToRule(row);
    },

    findRuleByName(name: string): Rule | null {
      const row = db.prepare(`SELECT * FROM rules WHERE name = ?`).get(name) as Row | undefined;
      return row === undefined ? null : rowToRule(row);
    },

    upsertRule(rule: Rule): void {
      db.prepare(
        `INSERT INTO rules (id, name, repo, enabled, mode, triggers,
           comment_keywords, conditions, author_trust, requester_trust,
           comment_trigger_enabled_at, prompt, request, dedupe, review_strategy,
           visibility, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, repo = excluded.repo, enabled = excluded.enabled,
           mode = excluded.mode, triggers = excluded.triggers,
           comment_keywords = excluded.comment_keywords,
           conditions = excluded.conditions, author_trust = excluded.author_trust,
           requester_trust = excluded.requester_trust,
           comment_trigger_enabled_at = excluded.comment_trigger_enabled_at,
           prompt = excluded.prompt, request = excluded.request,
           dedupe = excluded.dedupe, review_strategy = excluded.review_strategy,
           visibility = excluded.visibility, updated_at = excluded.updated_at`,
      ).run(
        rule.id,
        rule.name,
        rule.repo,
        rule.enabled ? 1 : 0,
        rule.mode,
        JSON.stringify(rule.triggers),
        JSON.stringify(rule.commentKeywords),
        JSON.stringify(rule.conditions),
        rule.authorTrust,
        rule.requesterTrust,
        rule.commentTriggerEnabledAt,
        rule.prompt,
        rule.request === null ? null : JSON.stringify(rule.request),
        rule.dedupe,
        rule.reviewStrategy,
        rule.visibility,
        rule.createdAt,
        rule.updatedAt,
      );
    },

    deleteRule(id: string): void {
      db.prepare(`DELETE FROM comment_trigger_events WHERE rule_id = ?`).run(id);
      db.prepare(`DELETE FROM rules WHERE id = ?`).run(id);
    },

    listRuns(options: { ruleId?: string; limit?: number } = {}): Run[] {
      const limit = options.limit ?? 50;
      const rows =
        options.ruleId === undefined
          ? db.prepare(`SELECT * FROM runs ORDER BY started_at DESC LIMIT ?`).all(limit)
          : db
              .prepare(`SELECT * FROM runs WHERE rule_id = ? ORDER BY started_at DESC LIMIT ?`)
              .all(options.ruleId, limit);
      return (rows as Row[]).map(rowToRun);
    },

    getRun(id: string): Run | null {
      const row = db.prepare(`SELECT * FROM runs WHERE id = ?`).get(id) as Row | undefined;
      return row === undefined ? null : rowToRun(row);
    },

    /** The latest run whose review thread is `threadId`. */
    findRunByThread(threadId: string): Run | null {
      const row = db
        .prepare(`SELECT * FROM runs WHERE thread_id = ? ORDER BY started_at DESC LIMIT 1`)
        .get(threadId) as Row | undefined;
      return row === undefined ? null : rowToRun(row);
    },

    insertRun(run: Run): void {
      db.prepare(
        `INSERT INTO runs (id, rule_id, rule_name, repo, target_kind, pr_number,
           pr_title, pr_author, head_sha, trigger, trigger_event_id, status, mode,
           detail, thread_id, comment_count, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        run.id,
        run.ruleId,
        run.ruleName,
        run.repo,
        run.targetKind,
        run.prNumber,
        run.prTitle,
        run.prAuthor,
        run.headSha,
        run.trigger,
        run.triggerEventId,
        run.status,
        run.mode,
        run.detail,
        run.threadId,
        run.commentCount,
        run.startedAt,
        run.finishedAt,
      );
    },

    updateRun(
      id: string,
      patch: Partial<Pick<Run, "status" | "detail" | "threadId" | "commentCount" | "finishedAt">>,
    ): void {
      const sets: string[] = [];
      const params: unknown[] = [];
      if (patch.status !== undefined) {
        sets.push("status = ?");
        params.push(patch.status);
      }
      if (patch.detail !== undefined) {
        sets.push("detail = ?");
        params.push(patch.detail);
      }
      if (patch.threadId !== undefined) {
        sets.push("thread_id = ?");
        params.push(patch.threadId);
      }
      if (patch.commentCount !== undefined) {
        sets.push("comment_count = ?");
        params.push(patch.commentCount);
      }
      if (patch.finishedAt !== undefined) {
        sets.push("finished_at = ?");
        params.push(patch.finishedAt);
      }
      if (sets.length === 0) return;
      params.push(id);
      db.prepare(`UPDATE runs SET ${sets.join(", ")} WHERE id = ?`).run(...params);
    },

    /** Review threads still running, which is what the concurrency cap limits. */
    countReviewing(): number {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS n FROM runs WHERE status = 'reviewing' AND finished_at IS NULL`,
        )
        .get() as { n: number };
      return row.n;
    },

    /**
     * Runs without a recorded outcome, oldest first: the ones still running
     * and the ones claimed by a finish that never completed.
     */
    listReviewing(): ThreadRun[] {
      const rows = db
        .prepare(
          `SELECT * FROM runs WHERE status = 'reviewing' AND thread_id IS NOT NULL
           ORDER BY started_at`,
        )
        .all() as Row[];
      return rows.map((row) => Object.assign(rowToRun(row), { threadId: text(row, "thread_id") }));
    },

    /** Capture the owner before looking up details. Follow-ups reuse thread ids. */
    pendingRun(threadId: string): ThreadRun | null {
      const row = db
        .prepare(
          `SELECT * FROM runs WHERE thread_id = ? AND status = 'reviewing' AND finished_at IS NULL
           ORDER BY started_at, id LIMIT 1`,
        )
        .get(threadId) as Row | undefined;
      return row === undefined ? null : { ...rowToRun(row), threadId };
    },

    /** Only the first finisher of the observed run may decide its outcome. */
    claimFinished(run: ThreadRun, finishedAt: number): ThreadRun | null {
      const claimed = db
        .prepare(
          `UPDATE runs SET finished_at = ? WHERE id = ? AND thread_id = ?
           AND status = 'reviewing' AND finished_at IS NULL RETURNING id`,
        )
        .get(finishedAt, run.id, run.threadId);
      return claimed === undefined ? null : { ...run, finishedAt };
    },

    /** Dedupe: has this rule already run for this target or exact PR commit? */
    hasRunFor(
      ruleId: string,
      repo: string,
      targetKind: Run["targetKind"],
      prNumber: number,
      headSha: string | null,
      triggerEventId: string | null = null,
    ): boolean {
      const row =
        triggerEventId !== null
          ? db
              .prepare(
                `SELECT 1 AS hit FROM runs
                 WHERE rule_id = ? AND trigger_event_id = ?
                   AND ${COUNTS_AS_RUN} LIMIT 1`,
              )
              .get(ruleId, triggerEventId)
          : headSha === null
            ? db
                .prepare(
                  `SELECT 1 AS hit FROM runs
                 WHERE rule_id = ? AND repo = ? AND pr_number = ?
                   AND target_kind = ?
                   AND ${COUNTS_AS_RUN} LIMIT 1`,
                )
                .get(ruleId, repo, prNumber, targetKind)
            : db
                .prepare(
                  `SELECT 1 AS hit FROM runs
                 WHERE rule_id = ? AND repo = ? AND pr_number = ? AND head_sha = ?
                   AND target_kind = ?
                   AND ${COUNTS_AS_RUN} LIMIT 1`,
                )
                .get(ruleId, repo, prNumber, headSha, targetKind);
      return row !== undefined;
    },

    /**
     * A pull request's runs that reached a thread or tried to, newest first.
     * Gate skips are left out: they never reviewed anything.
     */
    listPullRequestRuns(repo: string, prNumber: number, limit = 20): Run[] {
      const rows = db
        .prepare(
          `SELECT * FROM runs
           WHERE repo = ? AND pr_number = ? AND target_kind = 'pull_request'
             AND status != 'skipped'
           ORDER BY started_at DESC LIMIT ?`,
        )
        .all(repo, prNumber, limit) as Row[];
      return rows.map(rowToRun);
    },

    ...createWatcherStore(db),
  };
}

function createWatcherStore(db: Database) {
  // One lookup per open target on every pass. Reuse the statements, never the results.
  const seenPr = db.prepare(
    `SELECT head_sha, was_draft FROM seen_prs WHERE repo = ? AND pr_number = ?`,
  );
  const seenIssue = db.prepare(`SELECT 1 FROM seen_issues WHERE repo = ? AND issue_number = ?`);
  return {
    /** The open review thread a rule keeps for a PR, or null once settled. */
    getOpenReviewThread(ruleId: string, repo: string, prNumber: number): string | null {
      const row = db
        .prepare(
          `SELECT thread_id FROM review_threads
           WHERE rule_id = ? AND repo = ? AND pr_number = ? AND settled_at IS NULL`,
        )
        .get(ruleId, repo, prNumber) as Row | undefined;
      return row === undefined ? null : text(row, "thread_id");
    },

    isOpenReviewThread(threadId: string): boolean {
      return (
        db
          .prepare(`SELECT 1 AS hit FROM review_threads WHERE thread_id = ? AND settled_at IS NULL`)
          .get(threadId) !== undefined
      );
    },

    /** Makes `threadId` the PR's review thread, replacing any earlier one. */
    recordReviewThread(ruleId: string, repo: string, prNumber: number, threadId: string): void {
      db.prepare(
        `INSERT INTO review_threads (rule_id, repo, pr_number, thread_id, settled_at)
         VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT(rule_id, repo, pr_number) DO UPDATE SET
           thread_id = excluded.thread_id, settled_at = NULL`,
      ).run(ruleId, repo, prNumber, threadId);
    },

    listOpenReviewThreads(repo: string): { prNumber: number; threadId: string }[] {
      const rows = db
        .prepare(
          `SELECT pr_number, thread_id FROM review_threads
           WHERE repo = ? AND settled_at IS NULL`,
        )
        .all(repo) as Row[];
      return rows.map((row) => ({
        prNumber: num(row, "pr_number"),
        threadId: text(row, "thread_id"),
      }));
    },

    settleReviewThread(threadId: string, now: number): void {
      db.prepare(
        `UPDATE review_threads SET settled_at = ? WHERE thread_id = ? AND settled_at IS NULL`,
      ).run(now, threadId);
    },

    listComments(runId: string): RunComment[] {
      const rows = db
        .prepare(`SELECT run_id, github_id, kind, path, line, url,
        body_excerpt, attribution, priority FROM run_comments WHERE run_id = ?`)
        .all(runId) as Row[];
      return rows.map((row) => ({
        runId: text(row, "run_id"),
        githubId: typeof row.github_id === "string" ? row.github_id : null,
        kind: text(row, "kind", "summary") as RunComment["kind"],
        path: typeof row.path === "string" ? row.path : null,
        line: typeof row.line === "number" ? row.line : null,
        url: typeof row.url === "string" ? row.url : null,
        bodyExcerpt: text(row, "body_excerpt"),
        attribution: text(row, "attribution", "marker") as RunComment["attribution"],
        priority: recordedPrioritySchema.safeParse(row.priority).data ?? null,
      }));
    },

    replaceComments(runId: string, comments: RunComment[]): void {
      db.prepare(`DELETE FROM run_comments WHERE run_id = ?`).run(runId);
      const insert = db.prepare(
        `INSERT INTO run_comments (run_id, github_id, kind, path, line, url,
           body_excerpt, attribution, priority, body, diff_hunk) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const comment of comments) {
        insert.run(
          runId,
          comment.githubId,
          comment.kind,
          comment.path,
          comment.line,
          comment.url,
          comment.bodyExcerpt,
          comment.attribution,
          comment.priority,
          comment.body ?? null,
          comment.diffHunk ?? null,
        );
      }
    },

    isBootstrapped(repo: string): boolean {
      return (
        db.prepare(`SELECT 1 AS hit FROM watched_repos WHERE repo = ?`).get(repo) !== undefined
      );
    },

    markBootstrapped(repo: string, now: number): void {
      db.prepare(
        `INSERT INTO watched_repos (repo, bootstrapped_at) VALUES (?, ?)
         ON CONFLICT(repo) DO NOTHING`,
      ).run(repo, now);
    },

    getSeen(repo: string, prNumber: number): { headSha: string; wasDraft: boolean } | null {
      const row = seenPr.get(repo, prNumber) as Row | undefined;
      if (row === undefined) return null;
      return {
        headSha: text(row, "head_sha"),
        wasDraft: num(row, "was_draft") === 1,
      };
    },

    markSeen(
      repo: string,
      prNumber: number,
      headSha: string,
      wasDraft: boolean,
      now: number,
    ): void {
      db.prepare(
        `INSERT INTO seen_prs (repo, pr_number, head_sha, was_draft, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(repo, pr_number) DO UPDATE SET
           head_sha = excluded.head_sha, was_draft = excluded.was_draft,
           updated_at = excluded.updated_at`,
      ).run(repo, prNumber, headSha, wasDraft ? 1 : 0, now);
    },

    isIssueBootstrapped(repo: string): boolean {
      return (
        db.prepare(`SELECT 1 AS hit FROM watched_issue_repos WHERE repo = ?`).get(repo) !==
        undefined
      );
    },

    markIssueBootstrapped(repo: string, now: number): void {
      db.prepare(
        `INSERT INTO watched_issue_repos (repo, bootstrapped_at) VALUES (?, ?)
         ON CONFLICT(repo) DO NOTHING`,
      ).run(repo, now);
    },

    hasSeenIssue(repo: string, issueNumber: number): boolean {
      return seenIssue.get(repo, issueNumber) !== undefined;
    },

    markIssueSeen(repo: string, issueNumber: number, now: number): void {
      db.prepare(
        `INSERT INTO seen_issues (repo, issue_number, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(repo, issue_number) DO UPDATE SET
           updated_at = excluded.updated_at`,
      ).run(repo, issueNumber, now);
    },

    getCommentCursor(repo: string, source: TriggerCommentSource): number | null {
      const row = db
        .prepare(`SELECT updated_at FROM comment_cursors WHERE repo = ? AND source = ?`)
        .get(repo, source) as Row | undefined;
      return row === undefined ? null : num(row, "updated_at");
    },

    setCommentCursor(repo: string, source: TriggerCommentSource, updatedAt: number): void {
      db.prepare(
        `INSERT INTO comment_cursors (repo, source, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(repo, source) DO UPDATE SET updated_at = excluded.updated_at`,
      ).run(repo, source, updatedAt);
    },

    enqueueCommentEvent(event: CommentTriggerEvent): void {
      db.prepare(
        `INSERT OR IGNORE INTO comment_trigger_events
           (rule_id, source, comment_id, repo, pr_number, author,
            author_association, matched_keyword, url, created_at, status, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        event.ruleId,
        event.source,
        event.commentId,
        event.repo,
        event.prNumber,
        event.author,
        event.authorAssociation,
        event.matchedKeyword,
        event.url,
        event.createdAt,
        event.status,
        event.detail,
      );
    },

    listPendingCommentEvents(repo: string): CommentTriggerEvent[] {
      const rows = db
        .prepare(
          `SELECT * FROM comment_trigger_events
           WHERE repo = ? AND status = 'pending'
           ORDER BY created_at, comment_id`,
        )
        .all(repo) as Row[];
      return rows.map((row) => ({
        ruleId: text(row, "rule_id"),
        source: text(row, "source") as TriggerCommentSource,
        commentId: text(row, "comment_id"),
        repo: text(row, "repo"),
        prNumber: num(row, "pr_number"),
        author: text(row, "author"),
        authorAssociation: text(row, "author_association", "NONE"),
        matchedKeyword: text(row, "matched_keyword"),
        url: typeof row.url === "string" ? row.url : null,
        createdAt: num(row, "created_at"),
        status: "pending",
        detail: typeof row.detail === "string" ? row.detail : null,
      }));
    },

    finishCommentEvent(
      ruleId: string,
      source: TriggerCommentSource,
      commentId: string,
      status: "processed" | "ignored",
      detail: string | null,
    ): void {
      db.prepare(
        `UPDATE comment_trigger_events SET status = ?, detail = ?
         WHERE rule_id = ? AND source = ? AND comment_id = ?`,
      ).run(status, detail, ruleId, source, commentId);
    },
  };
}

export type Store = ReturnType<typeof createStore>;
