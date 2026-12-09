/**
 * Shared contract types and schemas for a ship ask's reviewable work: PR or
 * direct-ship path, commits and changed files pinned to the ask's recorded
 * head and merge-base, verification verdict/rounds, CI checks at that head,
 * slim queue previews, and on-demand file patches. Pure, so both app and
 * server import it.
 */
import { z } from "zod";
import { answerIs } from "./ask-answer.ts";

export const FULL_SHA_RE = /^[0-9a-f]{40}$/u;
export const SAFE_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/u;

export function isSafeRepo(repo: string): boolean {
  if (!SAFE_REPO_RE.test(repo)) return false;
  const [owner, name] = repo.split("/");
  return owner !== undefined && name !== undefined && !owner.includes("..") && !name.includes("..");
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

export const SHIP_ANSWER = "Ship" as const;
export const HOLD_ANSWER = "Hold" as const;
/** The answer that closes a ship ask a newer head replaced; it is never delivered. */
export const SUPERSEDED_ANSWER = "Superseded" as const;
/**
 * The answer that closes an ask the user dismissed from the banner. It is a
 * "not now", never an answer to the question: the ask's `dismissedAt` is the
 * record, so a typed answer of the same word stays an ordinary answer.
 */
export const DISMISSED_ANSWER = "Dismissed" as const;
/** Pre-rename approval answer kept so already-answered asks still ship. */
const LEGACY_SHIP_ANSWER = "Merge" as const;

/**
 * Whether an ask answer grants shipping: `"Ship"`, or legacy pre-rename
 * approval, exactly once trimmed, so `--answer "Ship "` from a terminal counts.
 */
export function isShipApproval(answer: string | null | undefined): boolean {
  return answerIs(answer, SHIP_ANSWER) || answerIs(answer, LEGACY_SHIP_ANSWER);
}

const httpsUrlSchema = z
  .string()
  .url()
  .refine((value) => value.startsWith("https://"), "HTTPS URL required");

export const shipPathSchema = z.enum(["pr", "direct"]);
export type ShipPath = z.infer<typeof shipPathSchema>;

export const shipCommitSchema = z
  .object({
    sha: z.string().min(7).max(64),
    subject: z.string(),
  })
  .strict();
export type ShipCommit = z.infer<typeof shipCommitSchema>;

export const SHIP_FILE_STATUSES = ["added", "modified", "deleted", "renamed", "copied"] as const;
export type ShipFileStatus = (typeof SHIP_FILE_STATUSES)[number];

export const shipFileSchema = z
  .object({
    path: z.string(),
    previousPath: z.string().nullable(),
    status: z.enum(SHIP_FILE_STATUSES),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    binary: z.boolean(),
  })
  .strict();
export type ShipFile = z.infer<typeof shipFileSchema>;

export const shipPullRequestSchema = z
  .object({
    number: z.number().int().positive(),
    title: z.string(),
    url: httpsUrlSchema,
    state: z.enum(["open", "draft", "merged", "closed"]),
    baseBranch: z.string(),
    headSha: z.string().nullable(),
    headBranch: z.string().min(1).nullable().optional(),
    headOwner: z.string().min(1).nullable().optional(),
  })
  .strict();
export type ShipPullRequest = z.infer<typeof shipPullRequestSchema>;

export const shipCheckItemSchema = z
  .object({
    name: z.string(),
    state: z.enum(["passed", "pending", "failed", "neutral"]),
    url: httpsUrlSchema.nullable(),
  })
  .strict();
export type ShipCheckItem = z.infer<typeof shipCheckItemSchema>;

export const shipChecksSchema = z
  .object({
    status: z.enum(["passed", "pending", "failed", "none", "unavailable"]),
    passed: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    items: z.array(shipCheckItemSchema),
  })
  .strict();
export type ShipChecks = z.infer<typeof shipChecksSchema>;

export const shipHeadMovedSchema = z
  .object({
    currentHead: z.string().min(7).max(64),
    source: z.enum(["pr", "branch"]),
  })
  .strict();
export type ShipHeadMoved = z.infer<typeof shipHeadMovedSchema>;

const safeRepoSchema = z.string().refine(isSafeRepo, "invalid repository");

/** A PR's number and its github.com page, for a link that opens it in the browser. */
export const shipPullRequestLinkSchema = z
  .object({
    number: z.number().int().positive(),
    url: httpsUrlSchema,
  })
  .strict();
export type ShipPullRequestLink = z.infer<typeof shipPullRequestLinkSchema>;

/** Destination for the Source Control / GitHub link on a ship ask. */
export const shipSourceControlLinkSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("change"),
      key: z.string().min(1).max(2048),
      href: z.string().startsWith("/plugins/source-control/"),
      label: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("external"),
      href: httpsUrlSchema,
      label: z.string().min(1),
    })
    .strict(),
]);
export type ShipSourceControlLink = z.infer<typeof shipSourceControlLinkSchema>;

/** Destination for the Jump to review link: Captain's presenting message or the task page fallback. */
export const shipReviewLinkSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("message"),
      projectId: z.string().min(1).nullable(),
      threadId: z.string().min(1),
      seq: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("task"),
      taskKey: z.string().min(1),
      href: z.string().startsWith("/plugins/scott-tasks/"),
    })
    .strict(),
]);
export type ShipReviewLink = z.infer<typeof shipReviewLinkSchema>;

export const shipLinksSchema = z
  .object({
    sourceControl: shipSourceControlLinkSchema.nullable(),
    review: shipReviewLinkSchema.nullable(),
  })
  .strict();
export type ShipLinks = z.infer<typeof shipLinksSchema>;

/**
 * Internal BB route to Source Control's version control page for a `ChangeKey`,
 * matching `plugins/source-control/src/core/review.ts`'s `reviewPath` + bb's
 * `toPluginPanel` segment encoding.
 */
export function sourceControlReviewUrl(changeKey: string): string {
  const encodedKey = encodeURIComponent(encodeURIComponent(changeKey));
  return `/plugins/source-control/source-control/c/${encodedKey}/overview`;
}

/**
 * Derives Source Control's deterministic `gh:<owner>/<name>:<headOwner>:<branch>`
 * `ChangeKey` for a GitHub PR without cross-plugin RPCs or checkout lookups.
 * Requires explicit `pr.headOwner` and `pr.headBranch` — returns null when either
 * is absent/empty so the caller falls back to `pr.url` instead of guessing from
 * the base owner or local checkout branch.
 */
export function derivePrChangeKey(input: {
  repo: string | null | undefined;
  pr: Pick<ShipPullRequest, "headBranch" | "headOwner"> | null;
}): string | null {
  const repo = input.repo ?? null;
  if (repo === null || !isSafeRepo(repo) || input.pr === null) return null;
  const branch = (input.pr.headBranch ?? "").trim();
  const headOwner = (input.pr.headOwner ?? "").trim();
  if (branch === "" || branch.includes(":") || headOwner === "" || headOwner.includes(":")) {
    return null;
  }
  const [owner, name] = repo.split("/");
  if (!owner || !name) return null;
  const key = `gh:${owner.toLowerCase()}/${name.toLowerCase()}:${headOwner.toLowerCase()}:${branch}`;
  return key.length <= 2048 ? key : null;
}

/**
 * GitHub compare URL pinned to `targetBranch...head` for direct-ship asks.
 * Validates `repo` against `SAFE_REPO_RE` and percent-encodes every path segment.
 */
export function githubCompareUrl(repo: string, targetBranch: string, head: string): string | null {
  if (!isSafeRepo(repo) || targetBranch.trim() === "" || head.trim() === "") return null;
  const [owner, name] = repo.split("/");
  if (!owner || !name) return null;
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/compare/${encodeURIComponent(targetBranch)}...${encodeURIComponent(head)}`;
}

/** Whether `href` is a GitHub compare, as `githubCompareUrl` builds for a direct ship. */
export function isGithubCompareUrl(href: string): boolean {
  return /^https:\/\/github\.com\/[^/]+\/[^/]+\/compare\//u.test(href);
}

/**
 * Tooltip for a Source Control / GitHub link: the change in Source Control,
 * the PR on GitHub (`isPr`), or the pinned compare on GitHub.
 */
export function sourceControlLinkTitle(link: ShipSourceControlLink, isPr: boolean): string {
  if (link.kind === "change") return `Open ${link.label} in Source Control`;
  return isPr ? `Open ${link.label} on GitHub` : `Compare ${link.label} on GitHub`;
}

/** Internal BB route to a specific message in a thread (`#msg=<seq>`). */
export function threadMessageUrl(projectId: string | null, threadId: string, seq: number): string {
  const base =
    projectId !== null && projectId !== "" && projectId !== "proj_personal"
      ? `/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}`
      : `/threads/${encodeURIComponent(threadId)}`;
  return `${base}#msg=${seq}`;
}

/** Internal BB route to a task detail page in Tasks. */
export function taskDetailUrl(taskKey: string): string {
  return `/plugins/scott-tasks/tasks/task/${encodeURIComponent(taskKey)}`;
}

/**
 * Deterministic Source Control / GitHub link for a ship ask (used by both server
 * and client so link derivation has a single source of truth):
 * - PR path: Source Control change page via deterministic `gh:` key, else GitHub PR URL.
 * - Direct path: pinned GitHub compare URL at `<targetBranch>...<head>`.
 */
export function buildSourceControlLink(
  source:
    | Pick<
        ShipSummary | ShipPreview,
        "path" | "head" | "targetBranch" | "pr" | "repo" | "sourceControlKey"
      >
    | null
    | undefined,
): ShipSourceControlLink | null {
  if (source == null) return null;
  if (source.path !== "direct" && source.pr !== null) {
    const label = `PR #${source.pr.number}`;
    const stored =
      typeof source.sourceControlKey === "string" &&
      source.sourceControlKey.length > 0 &&
      source.sourceControlKey.length <= 2048
        ? source.sourceControlKey
        : null;
    const key =
      stored ??
      derivePrChangeKey({
        repo: source.repo,
        pr: source.pr,
      });
    if (key !== null) {
      return { kind: "change", key, href: sourceControlReviewUrl(key), label };
    }
    return { kind: "external", href: source.pr.url, label };
  }
  const repo = source.repo ?? null;
  if (repo === null) return null;
  const href = githubCompareUrl(repo, source.targetBranch, source.head);
  if (href === null) return null;
  return {
    kind: "external",
    href,
    label: `${source.targetBranch}...${shortSha(source.head)}`,
  };
}

/**
 * Deterministic Jump-to-review link:
 * - Persisted Captain message seq -> `#msg=<seq>` in the Captain's own project.
 * - Otherwise when a task key exists -> task detail page in Tasks.
 * - Otherwise -> null.
 */
export function buildReviewLink(input: {
  captainId: string;
  captainProjectId: string | null | undefined;
  messageSeq: number | null | undefined;
  taskKey: string | null | undefined;
}): ShipReviewLink | null {
  if (
    typeof input.messageSeq === "number" &&
    Number.isInteger(input.messageSeq) &&
    input.messageSeq >= 0
  ) {
    const projectId =
      typeof input.captainProjectId === "string" && input.captainProjectId.length > 0
        ? input.captainProjectId
        : null;
    return { kind: "message", projectId, threadId: input.captainId, seq: input.messageSeq };
  }
  const taskKey = input.taskKey?.trim() ?? "";
  if (taskKey !== "") {
    return { kind: "task", taskKey, href: taskDetailUrl(taskKey) };
  }
  return null;
}

/** Combined Source Control + Jump-to-review links for a ship ask. */
export function buildShipLinks(input: {
  captainId: string;
  captainProjectId: string | null | undefined;
  messageSeq: number | null | undefined;
  taskKey: string | null | undefined;
  summary:
    | Pick<
        ShipSummary | ShipPreview,
        "path" | "head" | "targetBranch" | "pr" | "repo" | "sourceControlKey"
      >
    | null
    | undefined;
}): ShipLinks {
  return {
    sourceControl: buildSourceControlLink(input.summary),
    review: buildReviewLink(input),
  };
}

export const shipSummarySchema = z
  .object({
    path: shipPathSchema.nullable(),
    head: z.string().regex(FULL_SHA_RE),
    mergeBase: z.string().regex(FULL_SHA_RE).nullable(),
    targetBranch: z.string().min(1),
    repo: safeRepoSchema.nullable(),
    crewBranch: z.string().nullable(),
    pr: shipPullRequestSchema.nullable(),
    verdict: z.enum(["passed", "skipped"]).nullable(),
    reviewRounds: z.number().int().nonnegative().nullable(),
    note: z.string().nullable(),
    commits: z.array(shipCommitSchema),
    commitsTruncated: z.boolean(),
    files: z.array(shipFileSchema),
    filesTruncated: z.boolean(),
    totalAdditions: z.number().int().nonnegative(),
    totalDeletions: z.number().int().nonnegative(),
    checks: shipChecksSchema,
    checksCapturedAt: z.number().nullable(),
    checksStale: z.boolean(),
    headMoved: shipHeadMovedSchema.nullable(),
    unavailableReason: z.string().nullable(),
    diffAvailable: z.boolean(),
    /** Deterministic Source Control `ChangeKey` for a PR ship ask, when derivable. */
    sourceControlKey: z.string().min(1).max(2048).nullable().optional(),
    /** Whole task title captured at `verdict --ship` time for truncated ship titles. */
    taskTitle: z.string().optional(),
  })
  .strict();
export type ShipSummary = z.infer<typeof shipSummarySchema>;

/** Slim ship preview carried on `asks` queue items without the full commits/files arrays. */
export const shipPreviewSchema = z
  .object({
    path: shipPathSchema.nullable(),
    head: z.string().regex(FULL_SHA_RE),
    targetBranch: z.string().min(1),
    pr: shipPullRequestSchema.nullable(),
    verdict: z.enum(["passed", "skipped"]).nullable(),
    reviewRounds: z.number().int().nonnegative().nullable(),
    commitCount: z.number().int().nonnegative(),
    commitsTruncated: z.boolean(),
    fileCount: z.number().int().nonnegative(),
    filesTruncated: z.boolean(),
    totalAdditions: z.number().int().nonnegative(),
    totalDeletions: z.number().int().nonnegative(),
    checks: shipChecksSchema,
    checksCapturedAt: z.number().nullable(),
    checksStale: z.boolean(),
    headMoved: shipHeadMovedSchema.nullable(),
    unavailableReason: z.string().nullable(),
    diffAvailable: z.boolean(),
    repo: safeRepoSchema.nullable().optional(),
    crewBranch: z.string().nullable().optional(),
    sourceControlKey: z.string().min(1).max(2048).nullable().optional(),
    taskTitle: z.string().optional(),
  })
  .strict();
export type ShipPreview = z.infer<typeof shipPreviewSchema>;

export function toShipPreview(summary: ShipSummary): ShipPreview {
  return {
    path: summary.path,
    head: summary.head,
    targetBranch: summary.targetBranch,
    pr: summary.pr,
    verdict: summary.verdict,
    reviewRounds: summary.reviewRounds,
    commitCount: summary.commits.length,
    commitsTruncated: summary.commitsTruncated,
    fileCount: summary.files.length,
    filesTruncated: summary.filesTruncated,
    totalAdditions: summary.totalAdditions,
    totalDeletions: summary.totalDeletions,
    checks: summary.checks,
    checksCapturedAt: summary.checksCapturedAt,
    checksStale: summary.checksStale,
    headMoved: summary.headMoved,
    unavailableReason: summary.unavailableReason,
    diffAvailable: summary.diffAvailable,
    ...(summary.repo === null ? {} : { repo: summary.repo }),
    ...(summary.crewBranch === null ? {} : { crewBranch: summary.crewBranch }),
    ...(summary.sourceControlKey == null ? {} : { sourceControlKey: summary.sourceControlKey }),
    ...(summary.taskTitle === undefined ? {} : { taskTitle: summary.taskTitle }),
  };
}

/** Whether Ship should be demoted from primary/recommended due to failed/stale checks, moved head, or missing data. */
export function isShipCaution(
  ship:
    | Pick<ShipPreview, "checks" | "checksStale" | "headMoved" | "unavailableReason">
    | null
    | undefined,
  extraError?: string | null,
): boolean {
  if (extraError != null && extraError !== "") return true;
  if (ship == null) return false;
  return (
    ship.checks.status === "failed" ||
    ship.checksStale ||
    ship.headMoved !== null ||
    ship.unavailableReason !== null
  );
}

export const shipFilePatchSchema = z
  .object({
    path: z.string(),
    previousPath: z.string().nullable(),
    status: z.enum(SHIP_FILE_STATUSES),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    binary: z.boolean(),
    patch: z.string().nullable(),
    truncated: z.boolean(),
    unavailableReason: z.string().nullable(),
  })
  .strict();
export type ShipFilePatch = z.infer<typeof shipFilePatchSchema>;

export const shipReviewResultSchema = z
  .object({
    summary: shipSummarySchema.nullable(),
    unavailableReason: z.string().nullable(),
  })
  .strict();
export type ShipReviewResult = z.infer<typeof shipReviewResultSchema>;

export const shipDiffResultSchema = z
  .object({
    head: z.string().nullable(),
    files: z.array(shipFilePatchSchema),
    truncated: z.boolean(),
    unavailableReason: z.string().nullable(),
  })
  .strict();
export type ShipDiffResult = z.infer<typeof shipDiffResultSchema>;
