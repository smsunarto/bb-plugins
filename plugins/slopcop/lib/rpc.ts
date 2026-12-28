import type { PluginRpcHandlers } from "@get-bb/plugin-sdk";
import type { Effect } from "effect";
import { dispatchTarget } from "./dispatcher";
import { canonicalRepo, isRunning, pullRequestReview, rerunRule } from "./pull-request-review";
import {
  checkPr,
  checkTarget,
  listWatchedRepos,
  messageOf,
  resolveRule,
  saveRule,
  toRuleOutput,
  updateRuleEnabled,
  type rpcContract,
  type ServerContext,
} from "./server-context";
import type { sourceControlRpcContract } from "./source-control-contract";

export function createRpcHandlers(ctx: ServerContext): PluginRpcHandlers<typeof rpcContract> {
  return {
    listRules: () => ({ rules: ctx.store.listRules().map(toRuleOutput) }),

    saveRule: ({ id, rule }) => ({ rule: toRuleOutput(saveRule(ctx, id, rule)) }),

    deleteRule: ({ id }) => {
      ctx.store.deleteRule(id);
      ctx.announce();
      return { ok: true };
    },

    setRuleEnabled: ({ id, enabled }) => {
      const rule = ctx.store.getRule(id);
      if (rule === null) throw new Error("rule not found");
      updateRuleEnabled(ctx, rule, enabled);
      return { ok: true };
    },

    listRuns: ({ ruleId, limit }) => ({
      runs: ctx.store.listRuns({ ruleId: ruleId ?? undefined, limit }),
    }),

    getRunComments: ({ runId }) => ({
      comments: ctx.store.listComments(runId).map(({ runId: _runId, ...rest }) => rest),
    }),

    checkPr: async ({ ruleId, prNumber }) => {
      const rule = resolveRule(ctx.store, ruleId);
      const { pullRequest, result } = await ctx.runtime.run(checkPr(ctx, rule, prNumber));
      return {
        matched: result.matched,
        reason: result.matched ? null : result.reason,
        prTitle: pullRequest.title,
        prAuthor: pullRequest.author?.login ?? "",
        association: String(pullRequest.authorAssociation),
      };
    },

    dispatchNow: async ({ ruleId, prNumber, targetKind, force }) => {
      const rule = resolveRule(ctx.store, ruleId);
      const { target, result } = await ctx.runtime.run(
        checkTarget(ctx, rule, targetKind, prNumber),
      );
      if (!result.matched && force !== true) {
        // Refuse rather than silently reviewing: the caller gets the reason and
        // can re-issue with force once a human has judged it.
        return { runId: null, threadId: null, blockedReason: result.reason };
      }
      const dispatched = await dispatchTarget(ctx, rule, target, {
        forcedReason: result.matched ? null : result.reason,
      });
      return { ...dispatched, blockedReason: null };
    },

    status: async () => {
      const values = await ctx.readSettings();
      const ghLogin = ctx.getGhLogin();
      return {
        ghAvailable: ghLogin !== null,
        ghLogin,
        ghCheck: ctx.getGhCheck(),
        watchedRepos: listWatchedRepos(ctx.store),
        pollSeconds: values.pollSeconds,
        defaultThreadSection: values.defaultThreadSection,
      };
    },
  };
}

/**
 * A manual dispatch of the rule that last reviewed the PR, gated by its
 * matching like `dispatchNow` without force. Reading the PR is the only
 * wait: the running check and the run row `dispatchTarget` inserts happen in
 * one synchronous step, so concurrent calls for one head start one run.
 */
async function runPullRequestAgain(ctx: ServerContext, requested: string, number: number) {
  const repo = canonicalRepo(ctx.store, requested);
  const runs = ctx.store.listPullRequestRuns(repo, number);
  const choice = rerunRule(ctx.store, repo, runs.find(isRunning) ?? runs[0] ?? null);
  if ("reason" in choice) return { ok: false as const, message: choice.reason };
  const { rule } = choice;
  let checked: Effect.Success<ReturnType<typeof checkPr>>;
  try {
    checked = await ctx.runtime.run(checkPr(ctx, rule, number));
  } catch (error) {
    return {
      ok: false as const,
      message: `SlopCop could not read ${repo}#${number} from GitHub: ${messageOf(error)}`,
    };
  }
  const { pullRequest, result } = checked;
  const runningForHead = ctx.store
    .listPullRequestRuns(repo, number)
    .some((run) => isRunning(run) && run.headSha === pullRequest.headRefOid);
  if (runningForHead) return { ok: true as const };
  if (!result.matched) {
    return {
      ok: false as const,
      message: `The SlopCop rule "${rule.name}" does not review this pull request: ${result.reason}`,
    };
  }
  const { runId, threadId } = await dispatchTarget(ctx, rule, pullRequest, { trigger: "manual" });
  if (threadId === null) {
    return {
      ok: false as const,
      message: ctx.store.getRun(runId)?.detail ?? "SlopCop could not start the review thread.",
    };
  }
  return { ok: true as const };
}

export function createSourceControlHandlers(
  ctx: ServerContext,
): PluginRpcHandlers<typeof sourceControlRpcContract> {
  return {
    pullRequestReview: ({ repo, number }) => pullRequestReview(ctx.store, repo, number),
    runPullRequestAgain: ({ repo, number }) => runPullRequestAgain(ctx, repo, number),
  };
}
