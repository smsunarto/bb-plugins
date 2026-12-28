import { experimental_PluginRpcRefusal as Refusal } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { Database } from "./db";
import {
  feedbackSchema,
  findingKey,
  normalizedFeedback,
  PAGE_SIZE,
  reviewCommentSchema,
  reviewLocationSchema,
  reviewRunSchema,
  type Feedback,
  type ReviewComment,
  type ReviewSearch,
  type SavedFeedback,
} from "./feedback-contract";
import { expandShadow } from "./shadow-findings";
import { prioritySchema } from "./types";

const RUN_FIELDS = `r.id, r.repo, r.pr_number AS prNumber, r.pr_title AS prTitle,
  r.pr_author AS prAuthor, r.head_sha AS headSha, r.rule_name AS ruleName,
  r.started_at AS startedAt, r.mode`;
const LOCATION = `github_id AS githubId, path, line, url,
  CASE priority WHEN 3 THEN 2 ELSE priority END AS priority, body_excerpt AS bodyExcerpt`;
const HAS_REVIEW = `r.target_kind = 'pull_request'
  AND r.status IN ('commented','commented_partial','commented_unmarked','commented_unattributed','shadowed')
  AND EXISTS (SELECT 1 FROM run_comments WHERE run_id = r.id)`;
const listRow = reviewRunSchema.extend({
  findingCount: z.number(),
  topPriority: prioritySchema.nullable(),
  reviewed: z.number().transform(Boolean),
});
const stored = z.object({
  revision: z.number(),
  updatedAt: z.number(),
  feedback: z.string().nullable(),
});
const exportRow = reviewRunSchema.extend({ updatedAt: z.number(), feedback: z.string() });
const parseFeedback = (value: string) => feedbackSchema.parse(JSON.parse(value));

export function createFeedbackStore(db: Database) {
  // Verification replaces run_comments. An answer belongs to the immutable
  // run and the reader, never to a transient SQLite comment row or thread.
  db.exec(`CREATE TABLE IF NOT EXISTS review_feedback (
    user_id TEXT NOT NULL, run_id TEXT NOT NULL, revision INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, feedback TEXT, PRIMARY KEY (user_id, run_id)
  )`);

  function read(user: string, runId: string): SavedFeedback {
    const result = db
      .prepare(`SELECT revision, updated_at AS updatedAt, feedback
      FROM review_feedback WHERE user_id = ? AND run_id = ?`)
      .get(user, runId);
    if (!result) return { revision: 0, updatedAt: null, feedback: null };
    const row = stored.parse(result);
    return { ...row, feedback: row.feedback === null ? null : parseFeedback(row.feedback) };
  }

  // Only a selected review needs posted bodies and diff hunks. Shadow
  // findings live inside the original Markdown, not in GitHub comment rows.
  function comments(runId: string, locationsOnly: boolean) {
    const content = locationsOnly
      ? "CASE WHEN github_id IS NULL THEN body END AS body, NULL AS diffHunk"
      : "body, diff_hunk AS diffHunk";
    return db
      .prepare(`SELECT ${LOCATION}, kind, attribution, ${content}
        FROM run_comments WHERE run_id = ? ORDER BY COALESCE(priority, 4), rowid`)
      .all(runId)
      .flatMap((row) => expandShadow(reviewCommentSchema.parse(row)));
  }

  function targets(runId: string) {
    return comments(runId, true).filter((item) => item.kind === "inline");
  }

  return {
    read,
    list(user: string, { repo, query, filter, page }: ReviewSearch) {
      const params: (string | number)[] = [user];
      const where = [HAS_REVIEW];
      if (repo) {
        where.push("r.repo = ?");
        params.push(repo);
      }
      if (query.trim()) {
        where.push(`instr(lower(r.repo || '#' || r.pr_number || ' ' || r.pr_title ||
          ' @' || r.pr_author || ' ' || r.rule_name || ' ' || r.head_sha), lower(?)) > 0`);
        params.push(query.trim());
      }
      if (filter !== "all")
        where.push(filter === "reviewed" ? "f.feedback IS NOT NULL" : "f.feedback IS NULL");
      const from = `FROM runs r LEFT JOIN review_feedback f ON f.run_id = r.id AND f.user_id = ?
        WHERE ${where.join(" AND ")}`;
      // Read one neighbor on each side for step-through navigation at page edges.
      const offset = page * PAGE_SIZE;
      const start = offset ? 1 : 0;
      const window = db
        .prepare(`SELECT ${RUN_FIELDS}, f.feedback IS NOT NULL AS reviewed,
        (SELECT count(*) FROM run_comments WHERE run_id = r.id AND kind = 'inline') AS findingCount,
        (SELECT min(min(priority, 2)) FROM run_comments WHERE run_id = r.id AND kind = 'inline') AS topPriority
        ${from} ORDER BY r.started_at DESC, r.id DESC LIMIT ? OFFSET ?`)
        .all(...params, PAGE_SIZE + start + 1, offset - start)
        .map((r) => {
          const row = listRow.parse(r);
          if (row.mode !== "shadow") return row;
          const findings = targets(row.id);
          const [topPriority = null] = findings.flatMap((item) => item.priority ?? []).sort();
          return Object.assign(row, { findingCount: findings.length, topPriority });
        });
      const { total } = z
        .object({ total: z.number() })
        .parse(db.prepare(`SELECT count(*) AS total ${from}`).get(...params));
      const repos = db
        .prepare(`SELECT DISTINCT r.repo FROM runs r WHERE ${HAS_REVIEW} ORDER BY r.repo`)
        .all()
        .map((r) => z.object({ repo: z.string() }).parse(r).repo);
      return {
        rows: window.slice(start, start + PAGE_SIZE),
        total,
        repos,
        previous: start ? (window[0]?.id ?? null) : null,
        next: window[start + PAGE_SIZE]?.id ?? null,
      };
    },

    contains(runId: string) {
      return (
        db.prepare(`SELECT 1 FROM runs r WHERE r.id = ? AND ${HAS_REVIEW}`).get(runId) !== undefined
      );
    },

    comments: (runId: string) => comments(runId, false),

    complete(runId: string, item: ReviewComment, body: string, patch: string | null) {
      // A re-verification may have replaced these rows while GitHub was responding.
      db.prepare(`UPDATE run_comments SET body = ?, diff_hunk = ?
        WHERE run_id = ? AND github_id IS ? AND kind = ? AND url IS ? AND body_excerpt = ? AND body IS NULL`).run(
        body,
        patch,
        runId,
        item.githubId,
        item.kind,
        item.url,
        item.bodyExcerpt,
      );
    },

    save(user: string, runId: string, expected: number, value: Feedback | null): SavedFeedback {
      const previous = read(user, runId);
      const feedback = normalizedFeedback(value);
      const encoded = feedback && JSON.stringify(feedback);
      if (encoded && encoded.length > 64_000) {
        throw new Refusal({
          code: "invalid",
          message: "Shorten the feedback to 64,000 characters.",
        });
      }
      if (JSON.stringify(previous.feedback) === JSON.stringify(feedback)) return previous;
      const conflict = () =>
        new Refusal({ code: "conflict", message: "Feedback changed on another device." });
      if (previous.revision !== expected) throw conflict();

      if (feedback?.findings.length) {
        const ids = new Set(targets(runId).map(findingKey));
        // Let a reader keep or remove feedback for a since-deleted finding.
        for (const item of previous.feedback?.findings ?? []) ids.add(findingKey(item));
        for (const item of feedback.findings) {
          if (!ids.delete(findingKey(item))) {
            throw new Refusal({
              code: "invalid",
              message: "This finding is missing or repeated. Refresh the review.",
            });
          }
        }
      }
      const updatedAt = Date.now();
      const result = db
        .prepare(`INSERT INTO review_feedback (user_id, run_id, revision, updated_at, feedback)
        VALUES (?, ?, 1, ?, ?) ON CONFLICT(user_id, run_id) DO UPDATE SET
          revision = revision + 1, updated_at = excluded.updated_at, feedback = excluded.feedback
        WHERE revision = ? RETURNING revision`)
        .get(user, runId, updatedAt, encoded, expected);
      if (!result) throw conflict();
      return { revision: expected + 1, updatedAt, feedback };
    },

    exportPage(user: string, after: string | null) {
      const batch = 20;
      const rows = db
        .prepare(`SELECT ${RUN_FIELDS}, f.feedback, f.updated_at AS updatedAt
        FROM review_feedback f JOIN runs r ON r.id = f.run_id
        WHERE f.user_id = ? AND f.feedback IS NOT NULL AND f.run_id > ?
        ORDER BY f.run_id LIMIT ?`)
        .all(user, after ?? "", batch + 1);
      const entries = rows.slice(0, batch).map((r) => {
        const { updatedAt, feedback: json, ...run } = exportRow.parse(r);
        const feedback = parseFeedback(json);
        const ids = new Set(feedback.findings.map(findingKey));
        const locations = ids.size
          ? targets(run.id)
              .filter((t) => ids.has(findingKey(t)))
              .map((t) => reviewLocationSchema.parse(t))
          : [];
        return { run, updatedAt, feedback, targets: locations };
      });
      return { entries, next: rows.length > batch ? entries[batch - 1]!.run.id : null };
    },
  };
}
