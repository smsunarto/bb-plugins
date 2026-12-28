/**
 * Stack-wide progress, per-branch category counts, and bottom-first walkthrough
 * helpers for reviewing large stacked PRs without loading every patch up front.
 */
import { z } from "zod";
import {
  classifyFile,
  categoryCountsSchema,
  FILE_CATEGORIES,
  isPureRename,
  summarizeFilesByCategory,
  type FileCategory,
} from "./file-category.ts";
import { guidePhaseSchema, viewedBlob, type Viewed } from "./guide.ts";
import { changeKeySchema, type ChangeKey } from "./ids.ts";
import { rowStateSchema, unansweredSchema, type ChangeFile } from "./review.ts";

export const revisionFileSummarySchema = z
  .object({
    path: z.string(),
    blob: z.string().nullable(),
    category: z.enum(FILE_CATEGORIES),
    pureRename: z.boolean(),
  })
  .strict();
export type RevisionFileSummary = z.infer<typeof revisionFileSummarySchema>;

export const revisionSummarySchema = z
  .object({
    files: z.number().int().nonnegative(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    categories: categoryCountsSchema,
    entries: z.array(revisionFileSummarySchema).max(5_000),
  })
  .strict();
export type RevisionSummary = z.infer<typeof revisionSummarySchema>;

export const stackBranchSummarySchema = z
  .object({
    key: changeKeySchema,
    branch: z.string(),
    title: z.string(),
    number: z.number().int().positive().nullable(),
    state: rowStateSchema,
    unanswered: unansweredSchema.nullable(),
    commits: z.number().int().nonnegative(),
    current: z.boolean(),
    /** Null while this branch's revision summary is still loading or has no commits. */
    files: z.number().int().nonnegative().nullable(),
    additions: z.number().int().nonnegative().nullable(),
    deletions: z.number().int().nonnegative().nullable(),
    categories: categoryCountsSchema.nullable(),
    viewedCode: z.number().int().nonnegative(),
    totalCode: z.number().int().nonnegative(),
    viewedReviewable: z.number().int().nonnegative(),
    totalReviewable: z.number().int().nonnegative(),
    viewedTotal: z.number().int().nonnegative(),
    openFindings: z.number().int().nonnegative(),
    unsentDrafts: z.number().int().nonnegative(),
    guidePhase: guidePhaseSchema,
  })
  .strict();
export type StackBranchSummary = z.infer<typeof stackBranchSummarySchema>;

export const stackSummarySchema = z
  .object({
    stackId: z.string(),
    /** Top of the stack first, matching `detail.stack`. */
    branches: z.array(stackBranchSummarySchema),
    /** True while background host reads are still computing missing branch summaries. */
    loading: z.boolean(),
  })
  .strict();
export type StackSummary = z.infer<typeof stackSummarySchema>;

export function summarizeRevisionFiles(files: readonly ChangeFile[]): RevisionSummary {
  let additions = 0;
  let deletions = 0;
  const entries: RevisionFileSummary[] = [];
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
    if (entries.length < 5_000) {
      entries.push({
        path: file.path,
        blob: viewedBlob(file),
        category: classifyFile(file),
        pureRename: isPureRename(file),
      });
    }
  }
  return {
    files: files.length,
    additions,
    deletions,
    categories: summarizeFilesByCategory(files),
    entries,
  };
}

function isReviewableCategory(category: FileCategory, pureRename: boolean): boolean {
  return category !== "generated" && category !== "testdata" && !pureRename;
}

export function computeViewedCounts(
  summary: RevisionSummary,
  viewed: readonly Viewed[],
): {
  viewedCode: number;
  totalCode: number;
  viewedReviewable: number;
  totalReviewable: number;
  viewedTotal: number;
} {
  const marks = new Set(viewed.map((mark) => `${mark.path}\u0000${mark.blob}`));
  let viewedCode = 0;
  let totalCode = 0;
  let viewedReviewable = 0;
  let totalReviewable = 0;
  let viewedTotal = 0;
  for (const entry of summary.entries) {
    const isCode = entry.category === "code" && !entry.pureRename;
    const isReviewable = isReviewableCategory(entry.category, entry.pureRename);
    const isViewed = entry.blob !== null && marks.has(`${entry.path}\u0000${entry.blob}`);
    if (isCode) {
      totalCode += 1;
      if (isViewed) viewedCode += 1;
    }
    if (isReviewable) {
      totalReviewable += 1;
      if (isViewed) viewedReviewable += 1;
    }
    if (isViewed) viewedTotal += 1;
  }
  return { viewedCode, totalCode, viewedReviewable, totalReviewable, viewedTotal };
}

export type StackWalkEntry = {
  key: ChangeKey;
  branch: string;
  number: number | null;
  commits: number;
  current: boolean;
};

/**
 * Branches in bottom-first merge order (`01` -> `14`), leaving out empty
 * non-PR wrapper branches (such as a worktree tip branch with 0 commits) so
 * stepping walks real work.
 */
export function walkableStackBranches<T extends StackWalkEntry>(branches: readonly T[]): T[] {
  const bottomFirst = [...branches].reverse();
  const nonEmpty = bottomFirst.filter((entry) => entry.commits > 0 || entry.number !== null);
  return nonEmpty.length > 0 ? nonEmpty : bottomFirst;
}

/** Whether every reviewable file (or every file when only noise exists) on a branch is viewed. */
export function isBranchReviewed(branch: StackBranchSummary): boolean {
  if (branch.files === null || branch.files === 0) return false;
  if (branch.totalReviewable > 0) return branch.viewedReviewable >= branch.totalReviewable;
  return branch.viewedTotal >= branch.files;
}

/** Finds the previous, next, and next-unreviewed branches for the current ChangeKey. */
export function stackNeighborBranches<T extends StackWalkEntry>(
  branches: readonly T[],
  currentKey: ChangeKey,
  isReviewed?: (entry: T) => boolean,
): {
  ordered: T[];
  index: number;
  prev: T | null;
  next: T | null;
  nextUnreviewed: T | null;
} {
  const ordered = walkableStackBranches(branches);
  const index = ordered.findIndex((entry) => entry.key === currentKey);
  if (index === -1) {
    const firstUnreviewed = isReviewed
      ? (ordered.find((entry) => !isReviewed(entry)) ?? ordered[0] ?? null)
      : (ordered[0] ?? null);
    return {
      ordered,
      index: -1,
      prev: null,
      next: ordered[0] ?? null,
      nextUnreviewed: firstUnreviewed,
    };
  }
  const prev = index > 0 ? (ordered[index - 1] ?? null) : null;
  const next = index + 1 < ordered.length ? (ordered[index + 1] ?? null) : null;
  let nextUnreviewed: T | null = null;
  if (isReviewed) {
    for (let offset = 1; offset < ordered.length; offset++) {
      const candidate = ordered[(index + offset) % ordered.length]!;
      if (!isReviewed(candidate)) {
        nextUnreviewed = candidate;
        break;
      }
    }
  }
  return { ordered, index, prev, next, nextUnreviewed };
}
