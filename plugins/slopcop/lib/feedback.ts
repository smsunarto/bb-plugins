import { experimental_PluginRpcRefusal as Refusal } from "@get-bb/plugin-sdk";
import { Effect, Semaphore } from "effect";
import { FEEDBACK_TAG, feedbackContract, reviewTag, type ReviewComment } from "./feedback-contract";
import type { ServerContext } from "./server-context";
import type { Run } from "./types";
import { reviewBody } from "./verify";

function source(item: ReviewComment) {
  if (item.url?.includes("#issuecomment-")) return "listIssueComments";
  if (item.url?.includes("#pullrequestreview-")) return "listReviews";
  return item.kind === "summary" ? "listReviews" : "listReviewComments";
}

/** Fill only the excerpts SlopCop already attributed. Never re-run verification
 * from the reader, or associate newer comments on the same PR with this run. */
const completeReview = Effect.fnUntraced(function* (
  ctx: ServerContext,
  run: Run,
  permits: Semaphore.Semaphore,
) {
  const { reviews } = ctx.store;
  const missing = reviews.comments(run.id).filter((c) => c.body === null && c.githubId);
  if (run.mode === "shadow" || !missing.length) return { missing: missing.length };
  const gh = ctx.getGh();
  const sources = [...new Set(missing.map(source))];
  const counts = yield* Effect.forEach(
    sources,
    (endpoint) =>
      gh[endpoint](run.repo, run.prNumber).pipe(
        permits.withPermit,
        Effect.timeout(10000),
        Effect.map((rows) => {
          const byId = new Map(rows.map((row) => [row.id, row]));
          let count = 0;
          for (const item of missing) {
            if (!item.githubId || source(item) !== endpoint) continue;
            const row = byId.get(item.githubId);
            if (!row || (item.url && item.url !== row.url)) continue;
            const body = reviewBody(row.body);
            // GitHub permits edits. Never silently substitute an unrelated body.
            if (!body || !body.replace(/\s+/g, " ").startsWith(item.bodyExcerpt.replace(/…$/, "")))
              continue;
            reviews.complete(run.id, item, body, row.diffHunk ?? null);
            count++;
          }
          if (count) ctx.bb.rpc.experimental_invalidate([reviewTag(run.id)]);
          return count;
        }),
        // One endpoint can be unavailable while another has the complete review.
        Effect.catch(() => Effect.succeed(0)),
      ),
    { concurrency: 3 },
  );
  return { missing: missing.length - counts.reduce((total, count) => total + count, 0) };
});

export function registerFeedback(ctx: ServerContext) {
  const { bb, store, runtime } = ctx;
  const { reviews } = store;
  const permits = Semaphore.makeUnsafe(4);
  const requireReview = (runId: string) => {
    const run = store.getRun(runId);
    if (!run || !reviews.contains(runId)) {
      throw new Refusal({ code: "not_found", message: "This review is no longer available." });
    }
    return run;
  };

  bb.rpc.register(feedbackContract, {
    listReviews: (input, { experimental_user }) => reviews.list(experimental_user.id, input),
    reviewDetail: ({ runId }, { experimental_user: { id } }) => ({
      run: requireReview(runId),
      comments: reviews.comments(runId),
      saved: reviews.read(id, runId),
      viewer: id,
    }),
    completeReview: ({ runId }, { experimental_signal }) =>
      runtime.run(completeReview(ctx, requireReview(runId), permits), experimental_signal),
    saveFeedback: ({ runId, expectedRevision, feedback }, { experimental_user }) => {
      requireReview(runId);
      const saved = reviews.save(experimental_user.id, runId, expectedRevision, feedback);
      bb.rpc.experimental_invalidate([FEEDBACK_TAG, reviewTag(runId)]);
      return saved;
    },
    exportFeedback: ({ after }, { experimental_user }) =>
      reviews.exportPage(experimental_user.id, after),
  });
}
