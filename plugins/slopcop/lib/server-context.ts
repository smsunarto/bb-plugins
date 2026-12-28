import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import type { PluginRuntime } from "@bb-plugins/effect-bridge";
import { Cause, Effect } from "effect";
import { z } from "zod";
import { createStore, MIGRATIONS, repairIssueSchema, repairKeywordSchema, type Store } from "./db";
import { createGhClient, type GhClient } from "./gh";
import { reviewTag } from "./feedback-contract";
import { evaluateRule, isDangerousCombination } from "./matcher";
import { expandHome } from "./paths";
import type { AdvanceCheckout } from "./review-checkout";
import { REVIEW_RUNS_TAG } from "./source-control-contract";
import {
  authorTrustSchema,
  conditionSchema,
  dedupeSchema,
  reviewStrategySchema,
  ruleModeSchema,
  runStatusSchema,
  targetKindSchema,
  threadRequestSchema,
  triggerSchema,
  visibilitySchema,
  type GitHubTarget,
  type PullRequest,
  type Rule,
} from "./types";

const RUNS_CHANNEL = "runs-changed";
const GH_CHECKED_CHANNEL = "gh-checked";

export const ruleInputSchema = z
  .object({
    name: z.string().min(1),
    repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    enabled: z.boolean().default(true),
    mode: ruleModeSchema.default("shadow"),
    triggers: z.array(triggerSchema).min(1).default(["ready_for_review"]),
    commentKeywords: z.array(z.string().min(1)).default([]),
    conditions: z.array(conditionSchema).default([]),
    authorTrust: authorTrustSchema.default("write_access"),
    requesterTrust: authorTrustSchema.default("write_access"),
    prompt: z.string().default(""),
    request: threadRequestSchema.nullable().default(null),
    dedupe: dedupeSchema.default("once_per_pr"),
    reviewStrategy: reviewStrategySchema.default("update"),
    visibility: visibilitySchema.default("visible"),
  })
  .superRefine((rule, context) => {
    const needsKeywords = rule.triggers.some((trigger) =>
      ["comment_matches", "pr_description_matches"].includes(trigger),
    );
    if (needsKeywords && rule.commentKeywords.length === 0) {
      context.addIssue({
        code: "custom",
        path: ["commentKeywords"],
        message: "a comment or description trigger needs at least one keyword",
      });
    }
  });

export type RuleInput = z.infer<typeof ruleInputSchema>;

const ruleOutputSchema = z.object({
  id: z.string(),
  name: z.string(),
  repo: z.string(),
  enabled: z.boolean(),
  mode: z.string(),
  triggers: z.array(z.string()),
  commentKeywords: z.array(z.string()),
  conditions: z.array(z.unknown()),
  authorTrust: z.string(),
  requesterTrust: z.string(),
  commentTriggerEnabledAt: z.number().nullable(),
  prompt: z.string(),
  request: z.unknown().nullable(),
  dedupe: z.string(),
  reviewStrategy: z.string(),
  visibility: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  dangerous: z.boolean(),
});

const runOutputSchema = z.object({
  id: z.string(),
  ruleId: z.string(),
  ruleName: z.string(),
  repo: z.string(),
  targetKind: targetKindSchema,
  prNumber: z.number(),
  prTitle: z.string(),
  prAuthor: z.string(),
  headSha: z.string(),
  trigger: triggerSchema,
  triggerEventId: z.string().nullable(),
  status: runStatusSchema,
  mode: ruleModeSchema,
  detail: z.string().nullable(),
  threadId: z.string().nullable(),
  commentCount: z.number(),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
});

const commentOutputSchema = z.object({
  githubId: z.string().nullable(),
  kind: z.string(),
  path: z.string().nullable(),
  line: z.number().nullable(),
  url: z.string().nullable(),
  bodyExcerpt: z.string(),
  attribution: z.string(),
  priority: z.number().nullable(),
});

export const rpcContract = defineRpcContract({
  listRules: {
    input: z.null(),
    output: z.object({ rules: z.array(ruleOutputSchema) }),
  },
  saveRule: {
    input: z.object({ id: z.string().nullable(), rule: ruleInputSchema }),
    output: z.object({ rule: ruleOutputSchema }),
  },
  deleteRule: {
    input: z.object({ id: z.string() }),
    output: z.object({ ok: z.boolean() }),
  },
  setRuleEnabled: {
    input: z.object({ id: z.string(), enabled: z.boolean() }),
    output: z.object({ ok: z.boolean() }),
  },
  listRuns: {
    input: z.object({
      ruleId: z.string().nullable().optional(),
      limit: z.number().int().positive().max(200).optional(),
    }),
    output: z.object({ runs: z.array(runOutputSchema) }),
  },
  getRunComments: {
    input: z.object({ runId: z.string() }),
    output: z.object({ comments: z.array(commentOutputSchema) }),
  },
  checkPr: {
    input: z.object({ ruleId: z.string(), prNumber: z.number().int() }),
    output: z.object({
      matched: z.boolean(),
      reason: z.string().nullable(),
      prTitle: z.string(),
      prAuthor: z.string(),
      association: z.string(),
    }),
  },
  dispatchNow: {
    input: z.object({
      ruleId: z.string(),
      prNumber: z.number().int(),
      targetKind: targetKindSchema.default("pull_request"),
      force: z.boolean().optional(),
    }),
    output: z.object({
      runId: z.string().nullable(),
      threadId: z.string().nullable(),
      blockedReason: z.string().nullable(),
    }),
  },
  status: {
    input: z.null(),
    output: z.object({
      ghAvailable: z.boolean(),
      ghLogin: z.string().nullable(),
      ghCheck: z.enum(["pending", "done", "unreachable"]),
      watchedRepos: z.array(z.string()),
      pollSeconds: z.number(),
      defaultThreadSection: z.string(),
    }),
  },
});

export interface SlopCopSettings {
  pollSeconds: number;
  maxConcurrent: number;
  ghPath: string;
  botGhPath: string;
  defaultThreadSection: string;
  settleFinishedThreads: boolean;
}

/** Whether the account lookup has ended; a null login means signed out only once it is done. */
type GhCheck = "pending" | "done" | "unreachable";

export interface ServerContext {
  readonly bb: BbPluginApi;
  readonly runtime: PluginRuntime<never>;
  readonly store: Store;
  readonly advanceCheckout: AdvanceCheckout;
  readonly readSettings: () => Promise<SlopCopSettings>;
  readonly announce: (reviewId?: string) => void;
  readonly getGh: () => GhClient;
  readonly setGh: (client: GhClient) => void;
  readonly getGhLogin: () => string | null;
  readonly setGhLogin: (login: string | null) => void;
  readonly getGhCheck: () => GhCheck;
  /** GitHub did not answer the account lookup, which bb will start again. */
  readonly failGhCheck: () => void;
}

export function newId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

export function toRuleOutput(rule: Rule) {
  return { ...rule, dangerous: isDangerousCombination(rule) };
}

/** The `code` a failed `bb.sdk` call carries, such as `thread_not_found`. */
export function sdkErrorCode(error: unknown): string | null {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : null;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Handles whatever stopped `self`, a failure or a thrown error alike, as a
 * try/catch would. Interruption is not handled, so a stop still ends the work.
 */
export function recover<B, E2, R2>(onError: (error: unknown) => Effect.Effect<B, E2, R2>) {
  return <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A | B, E2, R | R2> =>
    Effect.catchCause(self, (cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : onError(Cause.squash(cause)),
    );
}

export function createServerContext(
  bb: BbPluginApi,
  runtime: PluginRuntime<never>,
  advanceCheckout: AdvanceCheckout,
): ServerContext {
  const settings = bb.settings.define({
    pollSeconds: {
      type: "string",
      label: "Poll interval (seconds)",
      default: "60",
    },
    maxConcurrentReviews: {
      type: "string",
      label: "Max concurrent review threads",
      default: "3",
    },
    ghPath: { type: "string", label: "Path to the gh binary", default: "gh" },
    botGhPath: {
      type: "string",
      label: "Bot gh wrapper",
      description:
        "Absolute path to a wrapper that exports a bot GH_TOKEN and execs gh. When set, SlopCop reads, verifies, and posts as the bot instead of your own gh login. Leave empty to use your own login.",
      default: "",
    },
    defaultThreadSection: {
      type: "string",
      label: "Default review thread section",
      description:
        "Use a section name or ID. Leave this field empty to create unsectioned review threads.",
      default: "",
    },
    settleFinishedThreads: {
      type: "boolean",
      label: "Settle review threads",
      description:
        "Archive a pull request's review thread once the PR is merged or closed, and an issue thread once its response is verified. Failed issue runs, runs that posted nothing, and runs with attribution problems stay open.",
      default: true,
    },
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  repairIssueSchema(db);
  repairKeywordSchema(db);
  const store: Store = createStore(db as never);

  let gh: GhClient = createGhClient("gh");
  let ghLogin: string | null = null;
  let ghCheck: GhCheck = "pending";
  const endGhCheck = (result: GhCheck) => {
    ghCheck = result;
    bb.realtime.publish(GH_CHECKED_CHANNEL, { at: Date.now() });
  };

  const readSettings = async (): Promise<SlopCopSettings> => {
    const values = await settings.get();
    const poll = Number.parseInt(values.pollSeconds, 10);
    const concurrency = Number.parseInt(values.maxConcurrentReviews, 10);
    const botGhPath = values.botGhPath.trim();
    return {
      pollSeconds: Number.isFinite(poll) && poll >= 15 ? poll : 60,
      maxConcurrent: Number.isFinite(concurrency) && concurrency > 0 ? concurrency : 3,
      // One switch turns on bot mode. The backend client and the agent's write
      // command must resolve to the same identity, or `verifyLive`'s
      // account-based fallback would look for comments from the wrong login.
      //
      // `execFile` does not expand `~`, but the agent's shell does — and the
      // two often run on different hosts with different home directories, so
      // an absolute path cannot serve both. Store the tilde, expand it here.
      ghPath: expandHome(botGhPath) || values.ghPath.trim() || "gh",
      botGhPath,
      defaultThreadSection: values.defaultThreadSection.trim(),
      settleFinishedThreads: values.settleFinishedThreads,
    };
  };

  const announce = (reviewId?: string) => {
    bb.realtime.publish(RUNS_CHANNEL, { at: Date.now() });
    bb.rpc.experimental_invalidate(
      reviewId ? [REVIEW_RUNS_TAG, reviewTag(reviewId)] : [REVIEW_RUNS_TAG],
    );
  };

  return {
    bb,
    runtime,
    store,
    advanceCheckout,
    readSettings,
    announce,
    getGh: () => gh,
    setGh: (client) => {
      gh = client;
    },
    getGhLogin: () => ghLogin,
    setGhLogin: (login) => {
      ghLogin = login;
      endGhCheck("done");
    },
    getGhCheck: () => ghCheck,
    failGhCheck: () => {
      // An account found earlier still stands through an outage, and one outage is told once.
      if (ghCheck === "pending") endGhCheck("unreachable");
    },
  };
}

export function resolveRule(store: Store, idOrName: string): Rule {
  const rule = store.getRule(idOrName) ?? store.findRuleByName(idOrName);
  if (rule === null) throw new Error(`no rule named '${idOrName}'`);
  return rule;
}

export function listWatchedRepos(store: Store): string[] {
  return [
    ...new Set(
      store
        .listRules()
        .filter((rule) => rule.enabled)
        .map((rule) => rule.repo),
    ),
  ];
}

export function saveRule(ctx: ServerContext, id: string | null, input: RuleInput): Rule {
  const now = Date.now();
  const existing = id === null ? null : ctx.store.getRule(id);
  const hadCommentTrigger =
    (existing?.triggers.includes("comment_matches") ?? false) && existing?.repo === input.repo;
  const hasCommentTrigger = input.triggers.includes("comment_matches");
  const rule: Rule = {
    id: existing?.id ?? newId("rule"),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    ...input,
    commentTriggerEnabledAt: hasCommentTrigger
      ? hadCommentTrigger
        ? (existing?.commentTriggerEnabledAt ?? now)
        : now
      : null,
  };
  ctx.store.upsertRule(rule);
  // Which rule a re-run would use, and whether one can run, read the rules.
  ctx.bb.rpc.experimental_invalidate([REVIEW_RUNS_TAG]);
  if (isDangerousCombination(rule)) {
    ctx.bb.log.warn(
      `rule '${rule.name}' reviews PRs from ANY author — untrusted code can run with agent access`,
    );
  }
  return rule;
}

export function updateRuleEnabled(ctx: ServerContext, rule: Rule, enabled: boolean): void {
  const now = Date.now();
  ctx.store.upsertRule({
    ...rule,
    enabled,
    updatedAt: now,
    commentTriggerEnabledAt:
      enabled && !rule.enabled && rule.triggers.includes("comment_matches")
        ? now
        : rule.commentTriggerEnabledAt,
  });
  ctx.announce();
}

/**
 * REST does not return a PR's changed files inline, so they are fetched only
 * when a rule actually filters on paths — which keeps the common poll pass to
 * a single API call per repo.
 */
export const hydrateFiles = Effect.fnUntraced(function* (
  ctx: ServerContext,
  rules: Rule[],
  repo: string,
  pullRequest: PullRequest,
) {
  const needsFiles = rules.some((rule) =>
    rule.conditions.some((condition) => condition.kind === "paths"),
  );
  if (!needsFiles || pullRequest.files.length > 0) return;
  yield* ctx
    .getGh()
    .listFiles(repo, pullRequest.number)
    .pipe(
      Effect.map((files) => {
        pullRequest.files = files;
      }),
      recover((error) =>
        Effect.logWarning(
          `could not list files for ${repo}#${pullRequest.number}: ${messageOf(error)}`,
        ),
      ),
    );
});

export const checkPr = Effect.fnUntraced(function* (
  ctx: ServerContext,
  rule: Rule,
  prNumber: number,
) {
  const pullRequest = yield* ctx.getGh().getPullRequest(rule.repo, prNumber);
  yield* hydrateFiles(ctx, [rule], rule.repo, pullRequest);
  const result = evaluateRule(rule, pullRequest, "manual");
  return { pullRequest, result };
});

export const checkTarget = Effect.fnUntraced(function* (
  ctx: ServerContext,
  rule: Rule,
  targetKind: "pull_request" | "issue",
  number: number,
) {
  if (targetKind === "pull_request") {
    const { pullRequest, result } = yield* checkPr(ctx, rule, number);
    return { target: pullRequest as GitHubTarget, result };
  }
  const issue = yield* ctx.getGh().getIssue(rule.repo, number);
  return {
    target: issue as GitHubTarget,
    result: evaluateRule(rule, issue, "manual"),
  };
});
