// Did the review actually land?
//
// The agent's transcript is never the source of truth. In live mode this polls
// GitHub's three comment surfaces and matches on the marker; in shadow mode
// there is nothing to poll, so it asserts the agent produced a well-formed body
// instead. Both paths converge on the same status vocabulary.
import { Effect } from "effect";
import { attributeBody, hasVisibleHeader, parseMarker, withoutEchoes } from "./marker";
import type { GhClient, GhComment, GhError } from "./gh";
import type { CommentKind, RunComment, RunStatus, TargetKind } from "./types";

/** The outcomes verification can conclude; the other statuses are set before or instead of it. */
export type VerifiedStatus = Extract<
  RunStatus,
  | "commented"
  | "commented_partial"
  | "commented_unmarked"
  | "commented_unattributed"
  | "no_comment"
  | "shadowed"
>;

export interface VerifyResult {
  status: VerifiedStatus;
  detail: string | null;
  comments: RunComment[];
}

export function reviewBody(body: string): string {
  return body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/🚨\s*(\*\*)?\s*SLOP\s*COP\s*(\*\*)?\s*🚨[^\n]*/i, "")
    .replace(/🚨\s*`?slopcop\/[^`]*`?\s*—?/i, "")
    .trim();
}

export function excerpt(body: string, limit = 240): string {
  const stripped = body.replace(/\s+/g, " ");
  return stripped.length > limit ? `${stripped.slice(0, limit - 1)}…` : stripped;
}

function toRunComment(
  comment: GhComment,
  runId: string,
  fallbackKind: CommentKind,
  attribution: "marker" | "header" | "account",
): RunComment {
  const marker = parseMarker(comment.body);
  const body = reviewBody(comment.body);
  return {
    runId,
    githubId: comment.id,
    kind: marker?.kind ?? fallbackKind,
    path: comment.path,
    line: comment.line,
    url: comment.url,
    bodyExcerpt: excerpt(body),
    body,
    diffHunk: comment.diffHunk,
    attribution,
    priority: marker?.priority ?? null,
  };
}

function commentAttribution(
  comment: GhComment,
  kind: CommentKind,
  markedReviewIds: Set<string>,
  {
    runId,
    startedAt,
    authenticatedLogin,
  }: {
    runId: string;
    startedAt: number;
    authenticatedLogin: string | null;
  },
): RunComment["attribution"] | null {
  // GitHub creates an empty review envelope for a batch of inline comments.
  // Counting it would turn a clean review into a false "commented_partial".
  if (comment.body.trim().length === 0) return null;
  const attribution = attributeBody(comment.body, runId);
  if (attribution === "marker") return "marker";
  // Without a matching marker, only consider recent comments by our account.
  const isRecentOwn =
    comment.createdAt >= startedAt &&
    (authenticatedLogin === null || comment.author === authenticatedLogin);
  if (!isRecentOwn) return null;
  if (kind === "inline" && comment.reviewId && markedReviewIds.has(comment.reviewId)) {
    return "marker";
  }
  return attribution === "header" || hasVisibleHeader(comment.body) ? "header" : "account";
}

/** The review or inline comment this run already posted on the PR, if any. */
export const findPostedReview = Effect.fnUntraced(function* (options: {
  gh: GhClient;
  repo: string;
  prNumber: number;
  runId: string;
}): Effect.fn.Return<GhComment | null, GhError> {
  const { gh, repo, prNumber, runId } = options;
  // SlopCop marks the inline comments itself, so they still name the run when
  // the agent left the marker out of its summary.
  const [reviews, inline] = yield* Effect.all(
    [gh.listReviews(repo, prNumber), gh.listReviewComments(repo, prNumber)],
    { concurrency: 2 },
  );
  // Thread replies carry the run's marker too, and can go out before the review.
  return (
    [...reviews, ...inline].find((comment) => {
      const marker = parseMarker(comment.body);
      return marker?.run === runId && marker.kind !== "reply";
    }) ?? null
  );
});

/**
 * Live verification. Sweeps all three surfaces because GitHub keeps top-level
 * comments, inline review comments, and review bodies in separate endpoints —
 * reading only one would under-count a normal multi-comment review, so one
 * failed read fails the verification.
 */
export const verifyLive = Effect.fnUntraced(function* (options: {
  gh: GhClient;
  repo: string;
  prNumber: number;
  targetKind?: TargetKind;
  runId: string;
  startedAt: number;
  authenticatedLogin: string | null;
}): Effect.fn.Return<VerifyResult, GhError> {
  const { gh, repo, prNumber, runId, targetKind = "pull_request" } = options;

  const [issueComments, reviewComments, reviews] =
    targetKind === "issue"
      ? [yield* gh.listIssueComments(repo, prNumber), [], []]
      : yield* Effect.all(
          [
            gh.listIssueComments(repo, prNumber),
            gh.listReviewComments(repo, prNumber),
            gh.listReviews(repo, prNumber),
          ],
          { concurrency: 3 },
        );

  const sources: { comments: GhComment[]; kind: CommentKind }[] = [
    { comments: issueComments, kind: "summary" },
    { comments: reviewComments, kind: "inline" },
    { comments: reviews, kind: "summary" },
  ];

  const markedReviewIds = new Set(
    reviews
      .filter((review) => attributeBody(review.body, runId) === "marker")
      .map((review) => review.id),
  );

  const byAttribution: Record<RunComment["attribution"], RunComment[]> = {
    marker: [],
    header: [],
    account: [],
  };
  for (const { comments, kind } of sources) {
    for (const comment of comments) {
      const attribution = commentAttribution(comment, kind, markedReviewIds, options);
      if (attribution === null) continue;
      byAttribution[attribution].push(toRunComment(comment, runId, kind, attribution));
    }
  }

  const { marker: matched, header: headerOnly, account: unattributed } = byAttribution;
  if (matched.length > 0 && headerOnly.length + unattributed.length === 0) {
    return {
      status: "commented",
      detail: null,
      comments: matched,
    };
  }
  if (matched.length > 0) {
    return {
      status: "commented_partial",
      detail: `${matched.length} comment(s) carried the marker, ${
        headerOnly.length + unattributed.length
      } did not`,
      comments: [...matched, ...headerOnly, ...unattributed],
    };
  }
  if (headerOnly.length > 0) {
    return {
      status: "commented_unmarked",
      detail:
        "comments carry the SlopCop header but no marker — the agent dropped the required marker",
      comments: headerOnly,
    };
  }
  if (unattributed.length > 0) {
    return {
      status: "commented_unattributed",
      detail: `${unattributed.length} new comment(s) from the authenticated account, but none are provably SlopCop's`,
      comments: unattributed,
    };
  }
  return {
    status: "no_comment",
    detail: `the thread finished without posting anything to the ${
      targetKind === "issue" ? "issue" : "PR"
    }`,
    comments: [],
  };
});

/**
 * The last review in a turn's joined messages. A lens report that arrives late
 * makes the agent write its review again, and the later one is complete.
 */
function lastReview(message: string): string {
  const text = withoutEchoes(message);
  const start = [...text.matchAll(/^🚨\s*(?:\*\*)?\s*SLOP\s*COP/gim)].at(-1)?.index;
  return start === undefined ? text : text.slice(start);
}

/**
 * Shadow verification. Nothing was posted, so correctness means "the agent
 * produced a body we could have posted" — which is exactly what we want to
 * confirm before promoting a rule to live.
 */
export function verifyShadow(options: {
  runId: string;
  finalMessage: string | null;
}): VerifyResult {
  const body = lastReview(options.finalMessage ?? "");
  if (body.trim().length === 0) {
    return {
      status: "no_comment",
      detail: "the review thread finished without producing a review",
      comments: [],
    };
  }

  const marker = parseMarker(body);
  const header = hasVisibleHeader(body);
  const text = reviewBody(body);
  const comment: RunComment = {
    runId: options.runId,
    githubId: null,
    kind: marker?.kind ?? "summary",
    path: null,
    line: null,
    url: null,
    bodyExcerpt: excerpt(text, 2000),
    body: text,
    attribution: marker !== null ? "marker" : header ? "header" : "account",
    priority: marker?.priority ?? null,
  };

  if (marker !== null && marker.run === options.runId) {
    return { status: "shadowed", detail: null, comments: [comment] };
  }
  if (header) {
    return {
      status: "commented_unmarked",
      detail:
        "shadow review has the SlopCop header but no valid marker — it would post unattributably if promoted to live",
      comments: [comment],
    };
  }
  return {
    status: "commented_unattributed",
    detail:
      "shadow review is missing both the header and the marker — the prompt contract was not followed",
    comments: [comment],
  };
}
