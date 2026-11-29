/**
 * Shared contract types and schemas for a ship ask's reviewable work: PR or
 * direct-ship path, commits and changed files pinned to the ask's recorded
 * head and merge-base, verification verdict/rounds, CI checks at that head,
 * slim queue previews, and on-demand file patches. Pure, so both app and
 * server import it.
 */
import { z } from "zod";

export const FULL_SHA_RE = /^[0-9a-f]{40}$/u;

export const SHIP_ANSWER = "Ship" as const;
export const HOLD_ANSWER = "Hold" as const;
/** Pre-rename approval answer kept so already-answered asks still ship. */
const LEGACY_SHIP_ANSWER = "Merge" as const;

/** Whether an ask answer grants shipping: `"Ship"`, or legacy pre-rename approval. */
export function isShipApproval(answer: string | null | undefined): boolean {
  return answer === SHIP_ANSWER || answer === LEGACY_SHIP_ANSWER;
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

export const shipSummarySchema = z
  .object({
    path: shipPathSchema.nullable(),
    head: z.string().regex(FULL_SHA_RE),
    mergeBase: z.string().regex(FULL_SHA_RE).nullable(),
    targetBranch: z.string(),
    repo: z.string().nullable(),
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
  })
  .strict();
export type ShipSummary = z.infer<typeof shipSummarySchema>;

/** Slim ship preview carried on `asks` queue items without the full commits/files arrays. */
export const shipPreviewSchema = z
  .object({
    path: shipPathSchema.nullable(),
    head: z.string().regex(FULL_SHA_RE),
    targetBranch: z.string(),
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
