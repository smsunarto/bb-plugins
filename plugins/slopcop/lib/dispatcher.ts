import path from "node:path";
import { buildFollowUpPrompt, buildPrompt, buildThreadTitle } from "./dispatch";
import { reviewWorktree } from "./review-environment";
import { reviewRef } from "./review-checkout-contract";
import { resolveThreadSectionId } from "./sections";
import { messageOf, newId, sdkErrorCode, type ServerContext } from "./server-context";
import type { Store } from "./db";
import type { GitHubTarget, PullRequest, Rule, Trigger } from "./types";

/**
 * A rule's open review thread for a PR. A re-review continues it as a
 * follow-up turn; `busy` means its last turn has not finished yet.
 */
export type ReviewThread =
  | { kind: "none" }
  | { kind: "busy"; threadId: string }
  | {
      kind: "reuse";
      threadId: string;
      providerId: string;
      hostId: string;
      path: string;
      previousHeadSha: string;
    };

export interface DispatchOptions {
  forcedReason?: string | null;
  trigger?: Trigger;
  triggerEventId?: string | null;
  triggerRequest?: {
    author: string;
    keyword: string;
    url: string | null;
  };
  reviewThread?: ReviewThread;
}

const EXPLICIT_EXECUTION_FIELDS = [
  "providerId",
  "model",
  "reasoningLevel",
  "serviceTier",
  "permissionMode",
] as const;

/**
 * Prepares the stored composer request for `threads.spawn`: strips its draft
 * `input` (since SlopCop supplies its own `prompt`) and marks every present
 * execution field as explicit so the server does not fall back to project defaults.
 */
function buildExecutionConfig(rawRequest: Record<string, unknown>): Record<string, unknown> {
  const { input: _draftInput, ...execution } = rawRequest;
  const sources: Record<string, string> = {
    ...(execution.executionInputSources as Record<string, string> | undefined),
  };
  for (const field of EXPLICIT_EXECUTION_FIELDS) {
    if (execution[field] !== undefined) sources[field] = "explicit";
  }
  execution.executionInputSources = sources;
  return execution;
}

/** Finds the PR's open review thread and whether it can take a follow-up now. */
export async function findReviewThread(
  ctx: ServerContext,
  rule: Rule,
  target: GitHubTarget,
): Promise<ReviewThread> {
  if (target.kind !== "pull_request") return { kind: "none" };
  const threadId = ctx.store.getOpenReviewThread(rule.id, rule.repo, target.number);
  if (threadId === null) return { kind: "none" };
  const forget = (): ReviewThread => {
    ctx.store.settleReviewThread(threadId, Date.now());
    return { kind: "none" };
  };
  const previous = ctx.store.findRunByThread(threadId);
  if (previous !== null && previous.finishedAt === null) return { kind: "busy", threadId };
  let thread: Awaited<ReturnType<typeof ctx.bb.sdk.threads.get>>;
  try {
    thread = await ctx.bb.sdk.threads.get({ threadId });
  } catch (error) {
    if (sdkErrorCode(error) === "thread_not_found") return forget();
    throw error;
  }
  if (thread.archivedAt !== null || previous === null) return forget();
  if (thread.status !== "idle" && thread.status !== "error") return { kind: "busy", threadId };
  const environment =
    thread.environmentId === null || thread.environmentId === undefined
      ? null
      : await ctx.bb.sdk.environments.get({ environmentId: thread.environmentId });
  if (!environment?.hostId || !environment.path) return forget();
  return {
    kind: "reuse",
    threadId,
    providerId: thread.providerId,
    hostId: environment.hostId,
    path: environment.path,
    previousHeadSha: previous.headSha,
  };
}

async function tryContinueReviewThread(
  ctx: ServerContext,
  rule: Rule,
  target: PullRequest,
  reviewThread: Extract<ReviewThread, { kind: "reuse" }>,
  promptText: string,
  runId: string,
): Promise<boolean> {
  const { threadId } = reviewThread;
  try {
    await ctx.advanceCheckout(reviewThread.hostId, {
      path: reviewThread.path,
      // The worktree directory is named by the ref's key; see reviewRef.
      ref: reviewRef(path.basename(reviewThread.path)),
      number: target.number,
      head: target.headRefOid,
      ...(target.baseRefName ? { base: target.baseRefName } : {}),
    });
    await ctx.bb.sdk.threads.send({
      threadId,
      mode: "queue-if-active",
      input: [{ type: "text", text: promptText, mentions: [] }],
    });
    ctx.store.updateRun(runId, { status: "reviewing", threadId });
    ctx.announce();
    ctx.bb.log.info(
      `continued ${rule.name} for ${rule.repo}#${target.number} in ${threadId} (${rule.mode})`,
    );
    return true;
  } catch (error) {
    // The thread cannot take the follow-up, so a fresh review replaces it.
    ctx.bb.log.warn(
      `could not continue review thread ${threadId}: ${messageOf(error)}; starting a new one`,
    );
    ctx.store.settleReviewThread(threadId, Date.now());
    return false;
  }
}

function insertDispatchedRun(
  ctx: ServerContext,
  runId: string,
  rule: Rule,
  target: GitHubTarget,
  options: DispatchOptions,
): void {
  // A forced run bypassed a gate the rule would otherwise have honoured, so
  // record why on the run itself — otherwise the activity feed shows a
  // perfectly ordinary review and the override is invisible in hindsight.
  const forcedReason = options.forcedReason ?? null;
  ctx.store.insertRun({
    id: runId,
    ruleId: rule.id,
    ruleName: rule.name,
    repo: rule.repo,
    targetKind: target.kind,
    prNumber: target.number,
    prTitle: target.title,
    prAuthor: target.author?.login ?? "",
    headSha: target.kind === "pull_request" ? target.headRefOid : "",
    trigger: options.trigger ?? "manual",
    triggerEventId: options.triggerEventId ?? null,
    status: "dispatched",
    mode: rule.mode,
    detail: forcedReason === null ? null : `forced past the gate — ${forcedReason}`,
    threadId: null,
    commentCount: 0,
    startedAt: Date.now(),
    finishedAt: null,
  });
  ctx.announce();
}

async function resolveSectionId(
  ctx: ServerContext,
  defaultThreadSection: string,
): Promise<string | undefined> {
  if (defaultThreadSection.length === 0) return undefined;
  return resolveThreadSectionId(defaultThreadSection, await ctx.bb.sdk.threadSections.list());
}

/**
 * Creates the run row and spawns the review thread, or continues the PR's
 * open review thread with a follow-up turn. Returns the run id so a manual
 * dispatch can report it even when the spawn itself fails.
 */
export async function dispatchTarget(
  ctx: ServerContext,
  rule: Rule,
  target: GitHubTarget,
  options: DispatchOptions = {},
): Promise<{ runId: string; threadId: string | null }> {
  const runId = newId("run");
  insertDispatchedRun(ctx, runId, rule, target, options);

  if (rule.request === null) {
    ctx.store.updateRun(runId, {
      status: "failed",
      detail: "rule has no agent configuration — open it in the SlopCop panel and save it once",
      finishedAt: Date.now(),
    });
    ctx.announce();
    return { runId, threadId: null };
  }

  const { botGhPath, defaultThreadSection } = await ctx.readSettings();
  const promptContext = {
    rule,
    target,
    runId,
    ghCommand: botGhPath,
    trigger: options.trigger,
    triggerRequest: options.triggerRequest,
  };

  try {
    const execution = buildExecutionConfig(rule.request as Record<string, unknown>);
    const sectionId = await resolveSectionId(ctx, defaultThreadSection);

    if (target.kind === "pull_request") {
      const reviewThread = options.reviewThread ?? (await findReviewThread(ctx, rule, target));
      if (reviewThread.kind === "busy") {
        throw new Error(
          `the PR's review thread ${reviewThread.threadId} is still reviewing; request again once it finishes`,
        );
      }
      if (reviewThread.kind === "reuse") {
        const followUpPrompt = buildFollowUpPrompt(
          { ...promptContext, target, providerId: reviewThread.providerId },
          reviewThread.previousHeadSha,
        );
        const continued = await tryContinueReviewThread(
          ctx,
          rule,
          target,
          reviewThread,
          followUpPrompt,
          runId,
        );
        if (continued) return { runId, threadId: reviewThread.threadId };
      }
      execution.environment = await reviewWorktree(ctx.bb, execution.environment, target);
    }

    const thread = await ctx.bb.sdk.threads.spawn({
      ...execution,
      prompt: buildPrompt(promptContext),
      title: buildThreadTitle(promptContext),
      visibility: rule.visibility,
      ...(sectionId === undefined ? {} : { sectionId }),
    } as never);
    const threadId = (thread as { id: string }).id;
    ctx.store.updateRun(runId, { status: "reviewing", threadId });
    if (target.kind === "pull_request") {
      ctx.store.recordReviewThread(rule.id, rule.repo, target.number, threadId);
    }
    ctx.announce();
    ctx.bb.log.info(
      `dispatched ${rule.name} for ${target.kind} ${rule.repo}#${target.number} (${rule.mode}) -> ${threadId}`,
    );
    return { runId, threadId };
  } catch (error) {
    ctx.store.updateRun(runId, {
      status: "failed",
      detail: messageOf(error),
      finishedAt: Date.now(),
    });
    ctx.announce();
    return { runId, threadId: null };
  }
}

/** Records a rule that matched nothing, so "why no review?" is answerable. */
export function recordSkip(
  store: Store,
  rule: Rule,
  target: GitHubTarget,
  reason: string,
  trigger: Trigger,
  triggerEventId: string | null,
): void {
  store.insertRun({
    id: newId("run"),
    ruleId: rule.id,
    ruleName: rule.name,
    repo: rule.repo,
    targetKind: target.kind,
    prNumber: target.number,
    prTitle: target.title,
    prAuthor: target.author?.login ?? "",
    headSha: target.kind === "pull_request" ? target.headRefOid : "",
    trigger,
    triggerEventId,
    status: "skipped",
    mode: rule.mode,
    detail: reason,
    threadId: null,
    commentCount: 0,
    startedAt: Date.now(),
    finishedAt: Date.now(),
  });
}
