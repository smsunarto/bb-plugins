import { cliCommand, defineCli, type PluginCliResult } from "@get-bb/plugin-sdk";
import { coverageProblem } from "./coverage";
import { usesFullReview } from "./dispatch";
import { dispatchTarget } from "./dispatcher";
import { createGhClient } from "./gh";
import { describeTrust, isDangerousCombination } from "./matcher";
import { settleThread } from "./reconcile";
import { parseReviewRequest, type ReviewRun } from "./review";
import {
  checkTarget,
  listWatchedRepos,
  messageOf,
  resolveRule,
  ruleInputSchema,
  saveRule,
  toRuleOutput,
  updateRuleEnabled,
  type ServerContext,
} from "./server-context";
import type { Condition, Rule, TargetKind, ThreadRequest } from "./types";
import { findPostedReview, verifyLive } from "./verify";

const CLI_USAGE =
  "Usage: bb slopcop <rules|runs|show|verify|check|dispatch|status> …\nRun `bb slopcop rules` to list rules.";

const ok = (stdout: string): PluginCliResult => ({ exitCode: 0, stdout });
const fail = (stderr: string): PluginCliResult => ({ exitCode: 1, stderr });

async function runCliAction(
  action: () => Promise<PluginCliResult> | PluginCliResult,
): Promise<PluginCliResult> {
  try {
    return await action();
  } catch (error) {
    return fail(messageOf(error));
  }
}

function splitCsvOption(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function replaceOrPushCondition<K extends Condition["kind"]>(
  conditions: Condition[],
  kind: K,
  next: Extract<Condition, { kind: K }>,
): void {
  const index = conditions.findIndex((condition) => condition.kind === kind);
  if (index >= 0) conditions[index] = next;
  else conditions.push(next);
}

interface RuleUpsertOptions {
  paths?: string;
  base?: string;
  label?: string;
  "skip-label"?: string;
  "exclude-author"?: string;
  trigger?: string;
  keyword?: string;
  name?: string;
  repo?: string;
  trust?: string;
  "requester-trust"?: string;
  prompt?: string;
  dedupe?: string;
  strategy?: string;
  project?: string;
  model?: string;
  provider?: string;
  reasoning?: string;
  permission?: string;
  json?: boolean;
  disabled?: boolean;
  live?: boolean;
  shadow?: boolean;
  hidden?: boolean;
  visible?: boolean;
}

function mergeRuleConditions(existing: Rule | null, options: RuleUpsertOptions): Condition[] {
  const conditions = existing?.conditions.slice() ?? [];
  const paths = splitCsvOption(options.paths);
  if (paths !== undefined) {
    replaceOrPushCondition(conditions, "paths", { kind: "paths", globs: paths });
  }
  if (options.base !== undefined) {
    replaceOrPushCondition(conditions, "base_branch", {
      kind: "base_branch",
      globs: [options.base],
    });
  }
  const labels = splitCsvOption(options.label);
  if (labels !== undefined) {
    conditions.push({ kind: "has_label", labels });
  }
  const skipLabels = splitCsvOption(options["skip-label"]);
  if (skipLabels !== undefined) {
    conditions.push({ kind: "missing_label", labels: skipLabels });
  }
  const excludedAuthors = splitCsvOption(options["exclude-author"]);
  if (excludedAuthors !== undefined) {
    for (let index = conditions.length - 1; index >= 0; index -= 1) {
      if (conditions[index]?.kind === "exclude_author") conditions.splice(index, 1);
    }
    if (excludedAuthors.length > 0) {
      conditions.push({ kind: "exclude_author", logins: excludedAuthors });
    }
  }
  return conditions;
}

function resolveRuleMode(existing: Rule | null, options: RuleUpsertOptions): string {
  if (options.live === true) return "live";
  if (options.shadow === true) return "shadow";
  return existing?.mode ?? "shadow";
}

function resolveRuleVisibility(existing: Rule | null, options: RuleUpsertOptions): string {
  if (options.hidden === true) return "hidden";
  if (options.visible === true) return "visible";
  return existing?.visibility ?? "visible";
}

const DEFAULT_THREAD_REQUEST = {
  providerId: "claude-code",
  model: "claude-opus-5",
  reasoningLevel: "high",
  // BB's permission modes are full | auto | accept-edits — there is
  // no read-only tier, so `auto` is the narrowest sensible default.
  permissionMode: "auto",
  executionInputSources: {
    providerId: "explicit",
    model: "explicit",
    reasoningLevel: "explicit",
    permissionMode: "explicit",
  },
  environment: { type: "project-default" },
} as const;

function stripUndefined<T extends Record<string, unknown>>(record: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(record).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

/**
 * Agent configuration from the CLI, so another BB agent can create a
 * dispatchable rule without opening the panel.
 */
async function resolveCliThreadRequest(
  ctx: ServerContext,
  existing: Rule | null,
  options: RuleUpsertOptions,
): Promise<{ ok: true; request: ThreadRequest | null } | { ok: false; error: string }> {
  const projectFlag = options.project;
  const current = existing?.request ?? null;
  if (projectFlag === undefined && options.model === undefined) {
    return { ok: true, request: current };
  }
  let projectId: string | undefined;
  if (projectFlag !== undefined) {
    const projects = await ctx.bb.sdk.projects.list();
    const project =
      projects.find((entry) => entry.id === projectFlag) ??
      projects.find((entry) => entry.name === projectFlag);
    if (project === undefined) {
      return {
        ok: false,
        error: `no project named '${projectFlag}'. Available: ${projects
          .map((entry) => entry.name)
          .join(", ")}`,
      };
    }
    projectId = project.id;
  }
  const previous = (current ?? {}) as Record<string, unknown>;
  const overrides = stripUndefined({
    projectId,
    providerId: options.provider,
    model: options.model,
    reasoningLevel: options.reasoning,
    permissionMode: options.permission,
  });
  const request = {
    ...DEFAULT_THREAD_REQUEST,
    ...stripUndefined(previous),
    ...overrides,
  } as ThreadRequest;
  return { ok: true, request };
}

function handleStatus(ctx: ServerContext, json: boolean): Promise<PluginCliResult> {
  return runCliAction(async () => {
    const values = await ctx.readSettings();
    const ghLogin = ctx.getGhLogin();
    const repos = listWatchedRepos(ctx.store);
    const payload = {
      ghLogin,
      ghAvailable: ghLogin !== null,
      watchedRepos: repos,
      pollSeconds: values.pollSeconds,
      defaultThreadSection: values.defaultThreadSection,
      rules: ctx.store.listRules().length,
    };
    return ok(
      json
        ? JSON.stringify(payload, null, 2)
        : `gh: ${ghLogin ?? "NOT AUTHENTICATED"}\nwatching: ${
            repos.join(", ") || "(no enabled rules)"
          }\npolling every ${values.pollSeconds}s\ndefault section: ${
            values.defaultThreadSection || "(unsectioned)"
          }\n${payload.rules} rule(s)`,
    );
  });
}

function listRulesCli(ctx: ServerContext, json: boolean): PluginCliResult {
  const rules = ctx.store.listRules();
  if (json) return ok(JSON.stringify(rules.map(toRuleOutput), null, 2));
  if (rules.length === 0) return ok("No rules yet.");
  return ok(
    rules
      .map((rule) => {
        const flags = [
          rule.enabled ? "enabled" : "disabled",
          rule.mode,
          ...(rule.visibility === "hidden" ? ["hidden threads"] : []),
          describeTrust(rule.authorTrust),
        ];
        return `${rule.name}  ${rule.repo}  [${flags.join(" · ")}]  ${rule.id}`;
      })
      .join("\n"),
  );
}

const DEFAULT_CLI_RULE_VALUES = {
  enabled: true,
  triggers: ["ready_for_review"] as string[],
  commentKeywords: [] as string[],
  authorTrust: "write_access",
  requesterTrust: "write_access",
  prompt: "",
  request: null,
  reviewStrategy: "update",
} as const;

function buildRuleInputFromCli(existing: Rule | null, options: RuleUpsertOptions) {
  const base = existing === null ? DEFAULT_CLI_RULE_VALUES : existing;
  const triggers = splitCsvOption(options.trigger) ?? base.triggers;
  const keywordTrigger = triggers.some(
    (trigger) => trigger === "comment_matches" || trigger === "pr_description_matches",
  );
  const defaultDedupe = keywordTrigger ? "once_per_trigger_event" : "once_per_pr";
  const overrides = stripUndefined({
    name: options.name,
    repo: options.repo,
    commentKeywords: splitCsvOption(options.keyword),
    authorTrust: options.trust,
    requesterTrust: options["requester-trust"],
    prompt: options.prompt,
    dedupe: options.dedupe,
    reviewStrategy: options.strategy,
  });
  return ruleInputSchema.parse({
    ...base,
    ...overrides,
    enabled: options.disabled === true ? false : base.enabled,
    mode: resolveRuleMode(existing, options),
    triggers,
    conditions: mergeRuleConditions(existing, options),
    dedupe: options.dedupe ?? existing?.dedupe ?? defaultDedupe,
    visibility: resolveRuleVisibility(existing, options),
  });
}

function formatUpsertOutput(action: "add" | "edit", rule: Rule, json: boolean): string {
  if (json) return JSON.stringify(toRuleOutput(rule), null, 2);
  const warning = isDangerousCombination(rule)
    ? "\nWARNING: this rule reviews PRs from ANY author, so untrusted code can run."
    : "";
  const unconfigured =
    rule.request === null
      ? "\nNote: no agent configured yet — open the rule in the SlopCop panel and save it once before it can dispatch."
      : "";
  const verb = action === "add" ? "Created" : "Updated";
  return `${verb} '${rule.name}' (${rule.id}) in ${rule.mode} mode.${unconfigured}${warning}`;
}

async function upsertRuleCli(
  ctx: ServerContext,
  action: "add" | "edit",
  ruleRef: string | undefined,
  options: RuleUpsertOptions,
): Promise<PluginCliResult> {
  const existing = action === "edit" ? resolveRule(ctx.store, ruleRef ?? "") : null;
  const parsed = buildRuleInputFromCli(existing, options);

  const resolvedRequest = await resolveCliThreadRequest(ctx, existing, options);
  if (!resolvedRequest.ok) return fail(resolvedRequest.error);
  parsed.request = resolvedRequest.request;

  const rule = saveRule(ctx, existing?.id ?? null, parsed);
  ctx.announce();
  return ok(formatUpsertOutput(action, rule, options.json === true));
}

function mutateRuleStateCli(
  ctx: ServerContext,
  action: "enable" | "disable" | "rm",
  ruleRef: string | undefined,
): PluginCliResult {
  const rule = resolveRule(ctx.store, ruleRef ?? "");
  if (action === "rm") {
    ctx.store.deleteRule(rule.id);
    ctx.announce();
    return ok(`Deleted '${rule.name}'.`);
  }
  updateRuleEnabled(ctx, rule, action === "enable");
  return ok(`${action === "enable" ? "Enabled" : "Disabled"} '${rule.name}'.`);
}

function handleRules(
  ctx: ServerContext,
  action: string | undefined,
  ruleRef: string | undefined,
  options: RuleUpsertOptions,
): Promise<PluginCliResult> {
  return runCliAction(async () => {
    if (action === undefined || action === "list") {
      return listRulesCli(ctx, options.json === true);
    }
    if (action === "add" || action === "edit") {
      return upsertRuleCli(ctx, action, ruleRef, options);
    }
    if (action === "enable" || action === "disable" || action === "rm") {
      return mutateRuleStateCli(ctx, action, ruleRef);
    }
    return fail(CLI_USAGE);
  });
}

function handleRuns(
  ctx: ServerContext,
  options: { rule?: string; limit?: string; json?: boolean },
): Promise<PluginCliResult> {
  return runCliAction(() => {
    const rule = options.rule === undefined ? null : resolveRule(ctx.store, options.rule);
    const limitFlag = Number.parseInt(options.limit ?? "20", 10);
    const runs = ctx.store.listRuns({
      ruleId: rule?.id,
      limit: Number.isFinite(limitFlag) ? limitFlag : 20,
    });
    if (options.json === true) return ok(JSON.stringify(runs, null, 2));
    if (runs.length === 0) return ok("No runs yet.");
    return ok(
      runs
        .map(
          (run) =>
            `${run.status.padEnd(24)} ${run.ruleName}  ${
              run.targetKind === "issue" ? "issue" : "PR"
            } #${run.prNumber} ${run.prTitle}` +
            (run.commentCount > 0 ? `  (${run.commentCount} comment(s))` : "") +
            (run.detail === null ? "" : `\n    ${run.detail}`),
        )
        .join("\n"),
    );
  });
}

function parseRuleTarget(
  ctx: ServerContext,
  ruleRef: string,
  numberText: string,
  issueFlag: boolean,
):
  | { ok: true; rule: Rule; number: number; targetKind: TargetKind; targetLabel: string }
  | { ok: false; error: string } {
  const rule = resolveRule(ctx.store, ruleRef);
  const number = Number.parseInt(numberText, 10);
  if (!Number.isFinite(number)) {
    return { ok: false, error: "expected an issue or PR number" };
  }
  const listensOnlyForIssues =
    rule.triggers.includes("new_issue") &&
    !rule.triggers.some((trigger) => trigger === "ready_for_review" || trigger === "new_commits");
  const targetKind: TargetKind = issueFlag || listensOnlyForIssues ? "issue" : "pull_request";
  return {
    ok: true,
    rule,
    number,
    targetKind,
    targetLabel: targetKind === "issue" ? "issue" : "PR",
  };
}

function handleCheck(
  ctx: ServerContext,
  positionals: { rule: string; number: string },
  options: { issue?: boolean; json?: boolean },
  signal?: AbortSignal,
): Promise<PluginCliResult> {
  return runCliAction(async () => {
    const parsed = parseRuleTarget(
      ctx,
      positionals.rule,
      positionals.number,
      options.issue === true,
    );
    if (!parsed.ok) return fail(parsed.error);
    const { rule, number, targetKind, targetLabel } = parsed;
    const { target, result } = await ctx.runtime.run(
      checkTarget(ctx, rule, targetKind, number),
      signal,
    );
    const payload = {
      matched: result.matched,
      reason: result.matched ? null : result.reason,
      target: {
        kind: target.kind,
        number: target.number,
        title: target.title,
        author: target.author?.login ?? "",
        association: target.authorAssociation,
      },
    };
    return ok(
      options.json === true
        ? JSON.stringify(payload, null, 2)
        : result.matched
          ? `MATCH — '${rule.name}' would handle ${targetLabel} #${number} (${target.title}) in ${rule.mode} mode.`
          : `NO MATCH — ${result.reason}`,
    );
  });
}

function handleDispatch(
  ctx: ServerContext,
  positionals: { rule: string; number: string },
  options: { issue?: boolean; force?: boolean; json?: boolean },
  signal?: AbortSignal,
): Promise<PluginCliResult> {
  return runCliAction(async () => {
    const parsed = parseRuleTarget(
      ctx,
      positionals.rule,
      positionals.number,
      options.issue === true,
    );
    if (!parsed.ok) return fail(parsed.error);
    const { rule, number, targetKind, targetLabel } = parsed;
    const { target, result } = await ctx.runtime.run(
      checkTarget(ctx, rule, targetKind, number),
      signal,
    );
    if (!result.matched && options.force !== true) {
      return fail(
        `'${rule.name}' does not match ${targetLabel} #${number}: ${result.reason}\nRe-run with --force to dispatch anyway.`,
      );
    }
    const dispatched = await dispatchTarget(ctx, rule, target, {
      forcedReason: result.matched ? null : result.reason,
    });
    return ok(
      options.json === true
        ? JSON.stringify(dispatched, null, 2)
        : `Dispatched ${rule.name} for ${targetLabel} #${number} (${rule.mode} mode). run=${dispatched.runId} thread=${dispatched.threadId ?? "none"}`,
    );
  });
}

function handleVerify(
  ctx: ServerContext,
  runId: string | undefined,
  json: boolean,
  signal?: AbortSignal,
): Promise<PluginCliResult> {
  return runCliAction(async () => {
    const target = runId ?? "";
    const run =
      (target === "" ? null : ctx.store.getRun(target)) ?? ctx.store.listRuns({ limit: 1 })[0];
    if (run === undefined || run === null) return fail("no such run");
    if (run.mode === "shadow") {
      return fail("shadow runs post nothing, so there is nothing on GitHub to verify");
    }
    const result = await ctx.runtime.run(
      verifyLive({
        gh: ctx.getGh(),
        repo: run.repo,
        prNumber: run.prNumber,
        targetKind: run.targetKind,
        runId: run.id,
        startedAt: run.startedAt,
        authenticatedLogin: ctx.getGhLogin(),
      }),
      signal,
    );
    ctx.store.replaceComments(run.id, result.comments);
    ctx.store.updateRun(run.id, {
      status: result.status,
      detail: result.detail,
      commentCount: result.comments.length,
    });
    ctx.announce(run.id);
    if (run.threadId !== null) {
      await ctx.runtime.run(settleThread(ctx, run.threadId, result.status), signal);
    }
    return ok(
      json
        ? JSON.stringify({ ...result, comments: ctx.store.listComments(run.id) }, null, 2)
        : `${run.id}: ${result.status} (${result.comments.length} comment(s))${
            result.detail === null ? "" : `\n${result.detail}`
          }`,
    );
  });
}

function handleShow(
  ctx: ServerContext,
  runId: string | undefined,
  json: boolean,
): Promise<PluginCliResult> {
  return runCliAction(() => {
    const run = ctx.store.getRun(runId ?? "") ?? ctx.store.listRuns({ limit: 1 })[0];
    if (run === undefined || run === null) return fail("no such run");
    const comments = ctx.store.listComments(run.id);
    if (json) return ok(JSON.stringify({ run, comments }, null, 2));
    const header =
      `${run.ruleName} — ${run.targetKind === "issue" ? "issue" : "PR"} ${run.repo}#${run.prNumber} ${run.prTitle}\n` +
      `status: ${run.status}${run.mode === "shadow" ? " (shadow — nothing was posted)" : ""}` +
      (run.detail === null ? "" : `\ndetail: ${run.detail}`);
    const bodies = comments
      .map(
        (comment) =>
          `\n--- ${comment.kind}${
            comment.path === null ? "" : ` ${comment.path}:${comment.line ?? ""}`
          } [${comment.attribution}]${comment.url === null ? "" : ` ${comment.url}`} ---\n${comment.bodyExcerpt}`,
      )
      .join("\n");
    return ok(`${header}\n${bodies || "\n(no comments recorded)"}`);
  });
}

interface ReviewInput {
  number: string | undefined;
  repo: string | undefined;
  event: string | undefined;
  body: string | undefined;
  comments: string | undefined;
  commit: string | undefined;
  coverage: string | undefined;
  json: boolean;
}

type ResolvedReviewTarget =
  | { ok: true; repo: string; number: number; commitId: string | null; reviewRun: ReviewRun | null }
  | { ok: false; error: string };

function parseReviewPullRequestNumber(
  rawNumber: string | undefined,
  fallback: number | undefined,
): { ok: true; number: number } | { ok: false; error: string } {
  if (rawNumber !== undefined && !/^\d+$/.test(rawNumber)) {
    return { ok: false, error: `expected a pull request number, got '${rawNumber}'` };
  }
  const number = rawNumber === undefined ? fallback : Number(rawNumber);
  if (number === undefined || !Number.isSafeInteger(number) || number <= 0) {
    return { ok: false, error: "expected a pull request number" };
  }
  return { ok: true, number };
}

function resolveReviewTarget(
  ctx: ServerContext,
  input: ReviewInput,
  threadId: string | undefined,
): ResolvedReviewTarget {
  // A review thread inherits its run's PR, and a shadow run's thread
  // must not post: shadow mode promises nothing reaches GitHub.
  const run = threadId === undefined ? null : ctx.store.findRunByThread(threadId);
  if (run?.mode === "shadow") {
    return {
      ok: false,
      error: `this thread is shadow run ${run.id}, which posts nothing to GitHub. End your turn with the review as text instead.`,
    };
  }
  const runPr = run?.targetKind === "pull_request" ? run : null;
  const repo = input.repo ?? runPr?.repo;
  if (repo === undefined || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    return { ok: false, error: "expected --repo owner/repo" };
  }
  const parsedNumber = parseReviewPullRequestNumber(input.number, runPr?.prNumber);
  if (!parsedNumber.ok) return parsedNumber;
  const { number } = parsedNumber;
  // Anchor inline comments to the commit the run reviewed, so a push
  // during the review cannot shift them onto other lines.
  const sameAsRun = runPr !== null && runPr.repo === repo && runPr.prNumber === number;
  const defaultCommit = sameAsRun && runPr.headSha !== "" ? runPr.headSha : null;
  const commitId = input.commit ?? defaultCommit;
  const reviewRun = sameAsRun ? { rule: runPr.ruleName, run: runPr.id, sha: commitId ?? "" } : null;
  return { ok: true, repo, number, commitId, reviewRun };
}

/** Why a full review's run may not post yet: a lens has not reported. */
function missingCoverage(ctx: ServerContext, runId: string, coverage: string | undefined) {
  const run = ctx.store.getRun(runId);
  const rule = run === null ? null : ctx.store.getRule(run.ruleId);
  if (run === null || rule === null || !usesFullReview(rule)) return null;
  return coverageProblem(coverage, run.headSha);
}

/**
 * `bb slopcop review`: one GitHub review with its verdict and inline
 * comments. Takes the SDK's parsed options, so review text is never
 * rescanned as flags.
 */
function handleReview(
  ctx: ServerContext,
  input: ReviewInput,
  context: { threadId?: string; signal?: AbortSignal },
): Promise<PluginCliResult> {
  return runCliAction(async () => {
    const resolved = resolveReviewTarget(ctx, input, context.threadId);
    if (!resolved.ok) return fail(resolved.error);
    const { repo, number, commitId, reviewRun } = resolved;
    const uncovered =
      reviewRun === null ? null : missingCoverage(ctx, reviewRun.run, input.coverage);
    if (uncovered !== null) return fail(uncovered);

    const parsed = parseReviewRequest({
      event: input.event,
      body: input.body,
      comments: input.comments,
      commitId,
      run: reviewRun,
    });
    if (!parsed.ok) return fail(parsed.error);

    // Resolve the identity per call: a write must follow the current
    // botGhPath setting, which the prompt also reads fresh.
    const client = createGhClient((await ctx.readSettings()).ghPath);
    // An agent can write its review, then write it again when a late lens
    // report wakes it. One run posts one review.
    const posted =
      reviewRun === null
        ? null
        : await ctx.runtime.run(
            findPostedReview({ gh: client, repo, prNumber: number, runId: reviewRun.run }),
            context.signal,
          );
    if (posted !== null) {
      return fail(
        `run ${reviewRun?.run} already posted its review: ${posted.url ?? `comment ${posted.id}`}. Nothing was posted now. Do not post it another way; report that review in your final response.`,
      );
    }
    const submitted = await ctx.runtime.run(
      client.submitReview(repo, number, parsed.payload),
      context.signal,
    );
    const result = {
      ...submitted,
      repo,
      number,
      event: parsed.payload.event,
      inlineComments: parsed.payload.comments.length,
    };
    return ok(
      input.json
        ? JSON.stringify(result, null, 2)
        : `Submitted ${result.event} review on ${repo}#${number} with ${result.inlineComments} inline comment(s): ${result.url ?? `review ${result.id}`}`,
    );
  });
}

const SHARED_OPTIONS = {
  repo: { type: "string", description: "GitHub repository as owner/repo." },
  json: { type: "boolean", description: "Print the result as JSON." },
  issue: { type: "boolean", description: "Target a GitHub issue instead of a pull request." },
} as const;

export function createSlopCopCli(ctx: ServerContext) {
  return defineCli({
    name: "slopcop",
    summary: "CLI for the slopcop plugin",
    commands: {
      rules: cliCommand({
        summary: "List, add, edit, enable, disable, or remove rules",
        description:
          "Usage: bb slopcop rules [--json]; rules add --name <name> --repo <owner/repo> --project <project> [options]; rules edit <rule> [options]; rules enable|disable|rm <rule>. New rules use shadow mode.",
        options: {
          paths: { type: "string", description: "Match comma-separated changed-file globs." },
          label: { type: "string", description: "Require comma-separated labels." },
          "skip-label": { type: "string", description: "Exclude comma-separated labels." },
          "exclude-author": {
            type: "string",
            description:
              "Replace excluded PR authors (comma-separated usernames, optional @); use an empty string to clear.",
          },
          trigger: { type: "string", description: "Comma-separated trigger names." },
          keyword: { type: "string", description: "Comma-separated literal request keywords." },
          base: { type: "string", description: "Match a base branch glob." },
          name: { type: "string", description: "Rule display name." },
          repo: SHARED_OPTIONS.repo,
          trust: {
            type: "string",
            description:
              "Author trust policy: org_members, write_access, past_contributors, or anyone.",
          },
          "requester-trust": {
            type: "string",
            description: "Trust policy for comment requesters.",
          },
          prompt: {
            type: "string",
            description:
              "Instructions for the dispatched agent. {{fullReview}} expands to SlopCop's full lens review on pull requests.",
          },
          dedupe: { type: "string", description: "Dispatch deduplication policy." },
          strategy: {
            type: "string",
            description: "Update an existing review or create a new one.",
          },
          project: { type: "string", description: "BB project name or ID for dispatched threads." },
          model: { type: "string", description: "Model ID for dispatched threads." },
          provider: { type: "string", description: "Agent provider ID." },
          reasoning: { type: "string", description: "Reasoning effort for dispatched threads." },
          permission: { type: "string", description: "Permission mode for dispatched threads." },
          json: SHARED_OPTIONS.json,
          disabled: { type: "boolean", description: "Save the rule disabled." },
          live: { type: "boolean", description: "Post results to GitHub." },
          shadow: { type: "boolean", description: "Run without posting results to GitHub." },
          hidden: { type: "boolean", description: "Hide dispatched review threads." },
          visible: { type: "boolean", description: "Show dispatched review threads." },
        },
        positionals: [
          { name: "action", description: "add, edit, enable, disable, rm, or omit to list." },
          { name: "rule", description: "Rule name or ID for edit, enable, disable, or rm." },
        ],
        run: (input) =>
          handleRules(ctx, input.positionals.action, input.positionals.rule, input.options),
      }),
      runs: cliCommand({
        summary: "Show recent review runs",
        description: "Usage: bb slopcop runs [--rule <rule>] [--limit <count>] [--json].",
        options: {
          rule: { type: "string", description: "Filter by rule name or ID." },
          limit: { type: "string", description: "Maximum number of results." },
          json: SHARED_OPTIONS.json,
        },
        positionals: [],
        run: (input) => handleRuns(ctx, input.options),
      }),
      check: cliCommand({
        summary: "Check a rule against a PR or issue",
        description:
          "Usage: bb slopcop check <rule> <number> [--issue] [--json]. Does not dispatch.",
        options: {
          issue: SHARED_OPTIONS.issue,
          json: SHARED_OPTIONS.json,
        },
        positionals: [
          { name: "rule", description: "Rule name or ID.", required: true },
          { name: "number", description: "Pull request or issue number.", required: true },
        ],
        run: (input, cliContext) =>
          handleCheck(ctx, input.positionals, input.options, cliContext.signal),
      }),
      dispatch: cliCommand({
        summary: "Dispatch a rule for a PR or issue",
        description: "Usage: bb slopcop dispatch <rule> <number> [--issue] [--force] [--json].",
        options: {
          issue: SHARED_OPTIONS.issue,
          force: { type: "boolean", description: "Dispatch even when the rule does not match." },
          json: SHARED_OPTIONS.json,
        },
        positionals: [
          { name: "rule", description: "Rule name or ID.", required: true },
          { name: "number", description: "Pull request or issue number.", required: true },
        ],
        run: (input, cliContext) =>
          handleDispatch(ctx, input.positionals, input.options, cliContext.signal),
      }),
      verify: cliCommand({
        summary: "Verify a live run against GitHub",
        description: "Usage: bb slopcop verify [run-id] [--json]. Defaults to the latest run.",
        options: { json: SHARED_OPTIONS.json },
        positionals: [{ name: "runId", description: "Run ID; omit for the latest run." }],
        run: (input, cliContext) =>
          handleVerify(
            ctx,
            input.positionals.runId,
            input.options.json === true,
            cliContext.signal,
          ),
      }),
      show: cliCommand({
        summary: "Show a run and its review body",
        description: "Usage: bb slopcop show [run-id] [--json]. Defaults to the latest run.",
        options: { json: SHARED_OPTIONS.json },
        positionals: [{ name: "runId", description: "Run ID; omit for the latest run." }],
        run: (input) => handleShow(ctx, input.positionals.runId, input.options.json === true),
      }),
      review: cliCommand({
        summary: "Submit a pull request review with inline comments",
        description:
          "Usage: bb slopcop review [number] --repo <owner/repo> --event approve|request-changes|comment --body <markdown> [--comments <json>] [--commit <sha>] [--coverage <code>] [--json]. Posts the summary, verdict, and inline comments as one GitHub review under SlopCop's gh identity (botGhPath when set). Inside a SlopCop review thread, number, --repo, and --commit default to the run's PR and reviewed head, and shadow runs refuse to post. Each inline line must fall inside the PR diff; side defaults to RIGHT (new code), LEFT targets removed lines, and startLine makes a multi-line range. Pass multi-line text with a quoted heredoc. Inside a SlopCop review thread, each run posts one review and a second call is refused; if the outcome is unknown, report it without retrying: SlopCop checks GitHub itself. Elsewhere it is not idempotent: check the PR's reviews before retrying.",
        options: {
          repo: SHARED_OPTIONS.repo,
          event: {
            type: "string",
            description: "Review verdict: approve, request-changes, or comment.",
          },
          body: { type: "string", description: "Overall review comment, in Markdown." },
          comments: {
            type: "string",
            description:
              'Inline comments as a JSON array of {"path","line","body"} objects, with "priority" (0-2 for P0-P2) and "category" (premise, architecture, or lens letter A-K), required inside a SlopCop review, and optional "side" (RIGHT or LEFT), "startLine", and "startSide". SlopCop prefixes each body with its priority and category tag.',
          },
          commit: { type: "string", description: "Commit SHA the inline comments refer to." },
          coverage: {
            type: "string",
            description:
              "Code from the lens report check, required in a full review's thread: `premise-only` or `no-code` when it rightly launched no lenses.",
          },
          json: SHARED_OPTIONS.json,
        },
        positionals: [{ name: "number", description: "Pull request number." }],
        run: (input, cliContext) =>
          handleReview(
            ctx,
            {
              number: input.positionals.number,
              repo: input.options.repo,
              event: input.options.event,
              body: input.options.body,
              comments: input.options.comments,
              commit: input.options.commit,
              coverage: input.options.coverage,
              json: input.options.json === true,
            },
            cliContext,
          ),
      }),
      status: cliCommand({
        summary: "Show GitHub authentication and watched repositories",
        description: "Usage: bb slopcop status [--json].",
        options: { json: SHARED_OPTIONS.json },
        positionals: [],
        run: (input) => handleStatus(ctx, input.options.json === true),
      }),
    },
  });
}
