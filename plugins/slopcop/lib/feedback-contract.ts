import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { REVIEW_RUNS_TAG } from "./source-control-contract";
import {
  categorySchema,
  commentKindSchema,
  prioritySchema,
  ruleModeSchema,
  runStatusSchema,
} from "./types";

export const PAGE_SIZE = 24;
export const MAX_NOTE = 4000;
export const FEEDBACK_TAG = "review-feedback";
export const reviewTag = (runId: string) => `review:${runId}`;

const id = z.string().min(1).max(160);
const runInput = z.object({ runId: id });
const note = z.string().max(MAX_NOTE);

const shadowId = id.startsWith("shadow:");
const rating = z.enum(["valid", "false_positive", "wrong_priority"]).nullable();
const findingFeedback = z.union([
  z.object({ githubId: id, rating, note }),
  z.object({ shadowId, rating, note }),
]);

// Shadow findings never have a GitHub comment ID. Keep the two namespaces
// distinct without migrating existing feedback or in-progress browser drafts.
export function findingKey(item: { githubId?: string | null; shadowId?: string }) {
  return item.githubId ? `github:${item.githubId}` : (item.shadowId ?? "");
}

export const feedbackSchema = z.object({
  rating: z.enum(["helpful", "mixed", "unhelpful"]).nullable(),
  note,
  findings: z.array(findingFeedback).max(500),
});

export type FindingFeedback = z.infer<typeof findingFeedback>;
export type Feedback = z.infer<typeof feedbackSchema>;

/** Ignore empty note fields, and make a retry independent of the order of the cards. */
export function normalizedFeedback(value: Feedback | null): Feedback | null {
  if (!value) return null;
  const findings = value.findings
    .map((item) => ({ ...item, note: item.note.trim() }))
    .filter((item) => item.rating || item.note)
    .sort((a, b) => findingKey(a).localeCompare(findingKey(b)));
  const text = value.note.trim();
  return value.rating || text || findings.length
    ? { rating: value.rating, note: text, findings }
    : null;
}

/** A cleared answer keeps its revision, so an old tab cannot resurrect it. */
export const savedSchema = z.object({
  revision: z.number().int().nonnegative(),
  updatedAt: z.number().nullable(),
  feedback: feedbackSchema.nullable(),
});
export type SavedFeedback = z.infer<typeof savedSchema>;

export const filters = z.enum(["all", "pending", "reviewed"]);
const listInput = z.object({
  query: z.string().max(200),
  repo: z.string().max(200).nullable(),
  filter: filters,
  page: z.number().int().min(0).max(100000),
});
export type ReviewSearch = z.infer<typeof listInput>;

export const reviewRunSchema = z.object({
  id: z.string(),
  repo: z.string(),
  prNumber: z.number(),
  prTitle: z.string(),
  prAuthor: z.string(),
  headSha: z.string(),
  ruleName: z.string(),
  startedAt: z.number(),
  mode: ruleModeSchema,
});
const row = reviewRunSchema.extend({
  findingCount: z.number(),
  /** The most urgent finding. Null without findings, or when none has a priority. */
  topPriority: prioritySchema.nullable(),
  reviewed: z.boolean(),
});
export type ReviewRow = z.infer<typeof row>;

export const reviewLocationSchema = z.object({
  githubId: z.string().nullable(),
  shadowId: shadowId.optional(),
  path: z.string().nullable(),
  line: z.number().nullable(),
  url: z.string().nullable(),
  priority: prioritySchema.nullable(),
  bodyExcerpt: z.string(),
});
export const reviewCommentSchema = reviewLocationSchema.extend({
  kind: commentKindSchema,
  category: categorySchema.optional(),
  attribution: z.enum(["marker", "header", "account"]),
  body: z.string().nullable(),
  diffHunk: z.string().nullable(),
});
export type ReviewComment = z.infer<typeof reviewCommentSchema>;

const detail = z.object({
  run: reviewRunSchema.extend({
    threadId: z.string().nullable(),
    status: runStatusSchema,
    detail: z.string().nullable(),
  }),
  comments: z.array(reviewCommentSchema),
  saved: savedSchema,
  viewer: z.string(),
});
export type ReviewDetail = z.infer<typeof detail>;

export const feedbackContract = defineRpcContract({
  listReviews: {
    input: listInput,
    output: z.object({
      rows: z.array(row),
      total: z.number(),
      repos: z.array(z.string()),
      previous: id.nullable(),
      next: id.nullable(),
    }),
    tags: () => [REVIEW_RUNS_TAG, FEEDBACK_TAG],
  },
  reviewDetail: {
    input: runInput,
    output: detail,
    tags: ({ runId }) => [reviewTag(runId)],
  },
  // Older verifications saved excerpts only. This read runs independently
  // so a slow GitHub or thread read never blocks feedback on the local copy.
  completeReview: {
    input: runInput,
    output: z.object({ missing: z.number() }),
  },
  saveFeedback: {
    input: runInput.extend({
      expectedRevision: savedSchema.shape.revision,
      feedback: feedbackSchema.nullable(),
    }),
    output: savedSchema,
  },
  exportFeedback: {
    input: z.object({ after: id.nullable() }),
    output: z.object({
      entries: z.array(
        z.object({
          run: reviewRunSchema,
          updatedAt: z.number(),
          feedback: feedbackSchema,
          targets: z.array(reviewLocationSchema),
        }),
      ),
      next: id.nullable(),
    }),
  },
});
