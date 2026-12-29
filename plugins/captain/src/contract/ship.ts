import { taskHref, taskLink, taskUrlField } from "./task-url.ts";
/**
 * Shared contract types and schemas for a ship ask's reviewable work: PR or
 * direct-ship path, commits and changed files pinned to the ask's recorded
 * head and merge-base, verification verdict/rounds, CI checks at that head,
 * and slim queue previews. Pure, so both app and server import it.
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

/** Destination for the Jump to review link: Captain's presenting message, or the task in Linear. */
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
      href: taskHref,
    })
    .strict(),
]);
export type ShipReviewLink = z.infer<typeof shipReviewLinkSchema>;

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
 * GitHub compare URL pinned to `base...head` (a target branch or captured merge-base SHA).
 * Validates `repo` against `SAFE_REPO_RE` and percent-encodes every path segment.
 */
export function githubCompareUrl(repo: string, base: string, head: string): string | null {
  if (!isSafeRepo(repo) || base.trim() === "" || head.trim() === "") return null;
  const [owner, name] = repo.split("/");
  if (!owner || !name) return null;
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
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

/**
 * Deterministic Source Control / GitHub link for a ship ask (used by both server
 * and client so link derivation has a single source of truth):
 * - PR path: Source Control change page via deterministic `gh:` key, else GitHub PR URL.
 * - Direct path: pinned GitHub compare URL at `<targetBranch>...<head>`.
 */
type SourceControlSource =
  | Pick<
      ShipSummary | ShipPreview,
      "path" | "head" | "targetBranch" | "pr" | "repo" | "sourceControlKey"
    >
  | null
  | undefined;

type ReviewLinkInput = {
  captainId: string;
  captainProjectId: string | null | undefined;
  messageSeq: number | null | undefined;
  taskKey: string | null | undefined;
  taskUrl?: string | null | undefined;
};

export function buildSourceControlLink(source: SourceControlSource): ShipSourceControlLink | null {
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
 * - Otherwise when the task has a page in Linear -> that page.
 * - Otherwise -> null.
 */
export function buildReviewLink(input: ReviewLinkInput): ShipReviewLink | null {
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
    const href = taskLink(taskKey, input.taskUrl);
    return href ? { kind: "task", taskKey, href } : null;
  }
  return null;
}

const shipCommonFields = {
  path: shipPathSchema.nullable(),
  head: z.string().regex(FULL_SHA_RE),
  targetBranch: z.string().min(1),
  pr: shipPullRequestSchema.nullable(),
  verdict: z.enum(["passed", "skipped"]).nullable(),
  reviewRounds: z.number().int().nonnegative().nullable(),
  commitsTruncated: z.boolean(),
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
  taskUrl: taskUrlField,
};

export const shipSummarySchema = z
  .object({
    ...shipCommonFields,
    mergeBase: z.string().regex(FULL_SHA_RE).nullable(),
    repo: safeRepoSchema.nullable(),
    crewBranch: z.string().nullable(),
    note: z.string().nullable(),
    commits: z.array(shipCommitSchema),
    files: z.array(shipFileSchema),
  })
  .strict();
export type ShipSummary = z.infer<typeof shipSummarySchema>;

/** Slim ship preview carried on `asks` queue items without the full commits/files arrays. */
export const shipPreviewSchema = z
  .object({
    ...shipCommonFields,
    commitCount: z.number().int().nonnegative(),
    fileCount: z.number().int().nonnegative(),
    mergeBase: z.string().regex(FULL_SHA_RE).nullable().optional(),
    repo: safeRepoSchema.nullable().optional(),
    crewBranch: z.string().nullable().optional(),
  })
  .strict();
export type ShipPreview = z.infer<typeof shipPreviewSchema>;

export function toShipPreview(summary: ShipSummary): ShipPreview {
  const {
    commits,
    files,
    mergeBase,
    note: __,
    repo,
    crewBranch,
    sourceControlKey,
    taskTitle,
    ...rest
  } = summary;
  return {
    ...rest,
    commitCount: commits.length,
    fileCount: files.length,
    ...(mergeBase === null ? {} : { mergeBase }),
    ...(repo === null ? {} : { repo }),
    ...(crewBranch === null ? {} : { crewBranch }),
    ...(sourceControlKey == null ? {} : { sourceControlKey }),
    ...(taskTitle === undefined ? {} : { taskTitle }),
  };
}

/** Whether Ship should lose its recommendation (never its fill) due to failed/stale checks, moved head, or missing data. */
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

export const shipLiveHeadStateSchema = z.enum(["matched", "moved", "unknown"]);
export type ShipLiveHeadState = z.infer<typeof shipLiveHeadStateSchema>;

export const shipReviewResultSchema = z
  .object({
    summary: shipSummarySchema.nullable(),
    unavailableReason: z.string().nullable(),
    liveHead: shipLiveHeadStateSchema.optional(),
  })
  .strict();
export type ShipReviewResult = z.infer<typeof shipReviewResultSchema>;

/**
 * Why a change needs a look before it ships, in the few words a row has; null when it does not.
 * Ship N ready, and Ship on a row that says nothing, go by this rule, and the server applies it
 * again to a fresh read before it records the answer. Where a row or an opened question says why,
 * Ship is the user's own call.
 */
export type ShipHold = { reason: string; failed: boolean };

const holdFor = (reason: string, failed = false): ShipHold => ({ reason, failed });

export function shipHold(review: ShipReviewResult): ShipHold | null {
  const { summary, liveHead } = review;
  if (summary === null || (review.unavailableReason ?? summary.unavailableReason) !== null)
    return holdFor("Couldn’t load");
  if (summary.headMoved !== null || liveHead === "moved") return holdFor("New commit");
  if (summary.verdict !== "passed")
    return holdFor(summary.verdict === "skipped" ? "Review skipped" : "Not reviewed");
  return checksHold(summary, liveHead === "matched") ?? pullRequestHold(summary);
}

/**
 * Why Ship can lead nowhere, or null: its answer covers the reviewed commit alone, which is no
 * longer the change's newest, or whose pull request is already merged or closed.
 */
export function shipOver(
  ship: Pick<ShipPreview, "headMoved" | "path" | "pr"> | null,
  liveHead?: ShipLiveHeadState,
): ShipHold | null {
  if (liveHead === "moved" || (ship !== null && ship.headMoved !== null))
    return holdFor("New commit");
  return ship !== null && isPullRequestOver(ship) ? holdFor(`Already ${ship.pr!.state}`) : null;
}
export const cannotShip = (...of: Parameters<typeof shipOver>): boolean => shipOver(...of) !== null;

const isPullRequestOver = ({ path, pr }: Pick<ShipPreview, "path" | "pr">) =>
  path !== "direct" && (pr?.state === "merged" || pr?.state === "closed");

function checksHold(summary: ShipSummary, headMatched: boolean): ShipHold | null {
  const { status, failed } = summary.checks;
  if (status === "failed")
    return holdFor(`${failed} ${failed === 1 ? "check" : "checks"} failed`, true);
  if (status === "pending") return holdFor("Checks running");
  if (summary.checksStale || status === "unavailable") return holdFor("Checks not read");
  if (!headMatched) return holdFor("Commit not checked");
  // A direct ship often has no CI at all. On a pull request, none may mean none has started.
  return status === "none" && summary.path !== "direct" ? holdFor("No checks yet") : null;
}

function pullRequestHold(summary: ShipSummary): ShipHold | null {
  if (summary.path === "direct") return null;
  if (summary.pr === null) return holdFor("No pull request");
  // A draft is no reason: most changes ship from one.
  return isPullRequestOver(summary) ? holdFor(`Already ${summary.pr.state}`) : null;
}
