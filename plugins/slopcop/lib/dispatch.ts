import { instructionFiles } from "@bb-plugins/instructions";
const prompts = instructionFiles(import.meta.url);
// Builds the prompt handed to the review agent.
//
// The prompt is a contract, not a suggestion: it specifies the exact header and
// marker every posted body must carry, because verification matches on them. In
// shadow mode it forbids posting entirely and asks for the review as text, so
// the same rule can be dry-run before it is ever visible on a PR.
import path from "node:path";
import { buildMarker, buildHeader, withoutEchoes } from "./marker";
import { isTrustedAuthor } from "./matcher";
import type { GitHubIssue, GitHubTarget, PullRequest, Rule, Trigger } from "./types";

export const AWAITING_CHILDREN_MARKER = "<!-- slopcop:awaiting-children -->";

/**
 * Written in a rule's instructions, this stands for SlopCop's full review: the
 * orchestrator role, lens launch and public writing rules. The rule then holds
 * only its repository's context, and prompt edits here reach every such rule.
 */
export const FULL_REVIEW_PLACEHOLDER = "{{fullReview}}";

/** The skill's own scripts and references, read from the installed plugin. */
export const SKILL_DIR = path.join(prompts.root, "skills", "slopcop");

/** Providers with their own lens launch instructions; others get the generic ones. */
const LENS_LAUNCH_PROVIDERS = new Set(["claude-code", "acp-antigravity"]);

/**
 * Whether the turn ended waiting. bb joins a turn's messages, so a wait can
 * follow progress text or earlier waits.
 */
export function isAwaitingChildren(message: string | null): boolean {
  return withoutEchoes(message ?? "")
    .trimEnd()
    .endsWith(AWAITING_CHILDREN_MARKER);
}

export interface DispatchContext {
  rule: Rule;
  target: GitHubTarget;
  runId: string;
  trigger?: Trigger;
  triggerRequest?: {
    author: string;
    keyword: string;
    url: string | null;
  };
  /**
   * The command the agent must use for writes. A bot deployment points this at
   * a wrapper that exports a bot `GH_TOKEN` and then execs `gh`, so the review
   * posts under the bot identity while the operator's own `gh` login stays
   * untouched. The agent never sees the token, only this command name.
   */
  ghCommand?: string;
  /** The provider running the review, when it is not the rule's current one. */
  providerId?: string;
}

function shadowBanner(target: GitHubTarget): string {
  if (target.kind === "issue") {
    return prompts.read("shadow-mode", { commands: "`gh issue comment` or any other command" });
  }
  const banner = prompts.read("shadow-mode", {
    commands: "`gh pr review`, `gh pr comment`, or any other command",
  });
  const findings = prompts.read("shadow-findings", { findingTags: prompts.read("finding-tags") });
  return `${banner}\n\n${findings}`;
}

/** Only authors with write access get their PR's code executed on this machine. */
function mayRunCode(pullRequest: PullRequest): boolean {
  return isTrustedAuthor(pullRequest.authorAssociation, "write_access");
}

function runCodeInstructions(target: GitHubTarget): string {
  if (target.kind === "issue") return "";
  return mayRunCode(target)
    ? prompts.read("run-code-allowed", { skillDir: SKILL_DIR })
    : prompts.read("run-code-forbidden");
}

export function usesFullReview(rule: Rule): boolean {
  return rule.prompt.includes(FULL_REVIEW_PLACEHOLDER);
}

/** The values the full review's first and follow-up messages share. */
function fullReviewVars(
  context: DispatchContext & { target: PullRequest },
  previousHeadSha: string | null,
) {
  const { rule, target } = context;
  const providerId = context.providerId ?? rule.request?.providerId ?? "";
  const flags = [
    ...(previousHeadSha === null ? [] : [`--since ${previousHeadSha}`]),
    // The helper's per-lens models are Claude's; elsewhere a lens runs on the review's own.
    ...(providerId === "claude-code" ? [] : ["--inherit-model"]),
    ...(mayRunCode(target) ? ["--allow-running-code"] : []),
  ];
  return {
    repo: rule.repo,
    number: target.number,
    baseBranch: target.baseRefName,
    headSha: target.headRefOid,
    skillDir: SKILL_DIR,
    helperFlags: flags.map((flag) => ` \\\n  ${flag}`).join(""),
    lensLaunch: prompts.read(
      LENS_LAUNCH_PROVIDERS.has(providerId) ? `launch-lenses-${providerId}` : "launch-lenses",
    ),
    reviewWriting: prompts.read("review-writing"),
  };
}

function ruleInstructions(context: DispatchContext): string {
  const { rule, target } = context;
  const text = rule.prompt.trim();
  if (!usesFullReview(rule)) return text;
  const review =
    target.kind === "issue"
      ? ""
      : prompts.read("full-review", fullReviewVars({ ...context, target }, null));
  return text.replaceAll(FULL_REVIEW_PLACEHOLDER, () => review).trim();
}

function liveBanner(ghCommand: string, target: GitHubTarget, rule: Rule): string {
  const { repo } = rule;
  const note =
    ghCommand === "gh" ? "" : "\n\n" + prompts.read("bot-identity", { ghCommand: ghCommand });
  if (target.kind === "issue") {
    return prompts.read("post-issue", {
      ghCommand: ghCommand,
      number: target.number,
      repo: repo,
      identityNote: note,
    });
  }
  return prompts.read("post-review", {
    number: target.number,
    repo: repo,
    coverageFlag: usesFullReview(rule) ? " \\\n  --coverage <code>" : "",
    coverageNote: usesFullReview(rule) ? prompts.read("coverage") + "\n\n" : "",
    findingTags: prompts.read("finding-tags"),
    identityNote: note,
  });
}

function formatBodyContract(context: DispatchContext): string {
  const { rule, target, runId } = context;
  const reference = target.kind === "pull_request" ? target.headRefOid : `issue-${target.number}`;
  const summaryMarker = buildMarker({
    rule: rule.name,
    run: runId,
    sha: reference,
    kind: "summary",
  });
  if (target.kind === "issue") {
    return prompts.read("issue-body-format", {
      summaryHeader: buildHeader("summary", rule.name),
      summaryMarker: summaryMarker,
    });
  }

  const keyword = rereviewKeyword(rule);
  return prompts.read("review-body-format", {
    summaryHeader: buildHeader("summary", rule.name),
    rereviewGuide:
      keyword === null ? "" : "\n" + prompts.read("rereview-guide", { keyword: keyword }) + "\n",
    summaryMarker: summaryMarker,
  });
}

/** The keyword that requests a re-review, when the rule listens for one. */
export function rereviewKeyword(rule: Rule): string | null {
  return rule.triggers.includes("comment_matches") ? (rule.commentKeywords[0] ?? null) : null;
}

function formatIssue(issue: GitHubIssue, repo: string): string {
  const labels = issue.labels.map((label) => label.name).join(", ");
  return prompts.read("issue-details", {
    repo: repo,
    number: issue.number,
    title: issue.title,
    author: issue.author?.login ?? "unknown",
    authorAssociation: issue.authorAssociation,
    labels: labels.length > 0 ? labels : "none",
    createdAt: issue.createdAt || "unknown",
    body: issue.body.trim() || "(empty)",
  });
}

function formatPullRequest(pullRequest: PullRequest, repo: string): string {
  const files = pullRequest.files.slice(0, 50).map((file) => file.path);
  const overflow =
    pullRequest.files.length > files.length
      ? `\n  …and ${pullRequest.files.length - files.length} more`
      : "";
  const labels = pullRequest.labels.map((label) => label.name).join(", ");
  return prompts.read("review-details", {
    repo: repo,
    number: pullRequest.number,
    title: pullRequest.title,
    author: pullRequest.author?.login ?? "unknown",
    authorAssociation: pullRequest.authorAssociation,
    baseBranch: pullRequest.baseRefName,
    headSha: pullRequest.headRefOid,
    fromFork: pullRequest.isCrossRepository ? "yes" : "no",
    labels: labels.length > 0 ? labels : "none",
    // Files load only for rules that filter on paths; none loaded is not none changed.
    changedFiles:
      files.length === 0
        ? ""
        : `- Changed files (${pullRequest.files.length}):\n${files
            .map((file) => `  - ${file}`)
            .join("\n")}${overflow}`,
  });
}

export function buildPrompt(context: DispatchContext): string {
  const { rule, target } = context;
  const shadow = rule.mode === "shadow";
  const untrustedWarning =
    target.kind === "issue"
      ? "\n" + prompts.read("untrusted-issue") + "\n"
      : target.isCrossRepository
        ? "\n" + prompts.read("untrusted-fork") + "\n"
        : "";
  const targetName = target.kind === "issue" ? "an issue" : "a pull request";
  const targetDetails =
    target.kind === "issue" ? formatIssue(target, rule.repo) : formatPullRequest(target, rule.repo);

  const triggerRequest = context.triggerRequest;
  const triggerSection =
    triggerRequest === undefined
      ? ""
      : "\n" +
        prompts.read("review-request", {
          author: triggerRequest.author,
          keyword: triggerRequest.keyword,
          requestLink: triggerRequest.url === null ? "" : `Request URL: ${triggerRequest.url}\n`,
        }) +
        "\n";

  return prompts.read("dispatch", {
    ruleName: rule.name,
    targetName: targetName,
    repo: rule.repo,
    untrustedWarning: untrustedWarning,
    targetDetails: targetDetails,
    triggerSection: triggerSection,
    ruleInstructions: ruleInstructions(context),
    runCodeInstructions: runCodeInstructions(target),
    reviewEvidenceInstructions:
      target.kind === "pull_request" ? prompts.read("review-evidence") : "",
    awaitingInstructions: prompts.read("awaiting-children", {
      awaitingChildrenMarker: AWAITING_CHILDREN_MARKER,
    }),
    postingInstructions: shadow
      ? shadowBanner(target)
      : liveBanner(context.ghCommand?.trim() || "gh", target, rule),
    bodyFormat: formatBodyContract(context),
    finishingInstructions: shadow ? prompts.read("finish-shadow") : prompts.read("finish-live"),
  });
}

/**
 * The follow-up turn for a re-review in the PR's existing review thread. It
 * carries a fresh body contract, because each run verifies its own marker.
 */
export function buildFollowUpPrompt(
  context: DispatchContext & { target: PullRequest },
  previousHeadSha: string,
): string {
  const { rule, target } = context;
  const request = context.triggerRequest;
  const ghCommand = context.ghCommand?.trim() || "gh";
  return prompts.read("rereview", {
    author: request?.author ?? "a maintainer",
    number: target.number,
    keyword: request?.keyword ?? rereviewKeyword(rule) ?? "a manual dispatch",
    requestLink: request?.url ? `Request URL: ${request.url}\n` : "",
    previousHeadSha: previousHeadSha,
    headSha: target.headRefOid,
    targetDetails: formatPullRequest(target, rule.repo),
    ghCommand: ghCommand,
    repo: rule.repo,
    baseBranch: target.baseRefName,
    skillDir: SKILL_DIR,
    fullReviewFollowUp: usesFullReview(rule)
      ? prompts.read("full-review-follow-up", fullReviewVars(context, previousHeadSha))
      : "",
    replyInstructions:
      rule.mode === "shadow"
        ? ""
        : prompts.read("reply-in-thread", {
            ghCommand: ghCommand,
            repo: rule.repo,
            number: target.number,
            replyMarker: buildMarker({
              rule: rule.name,
              run: context.runId,
              sha: target.headRefOid,
              kind: "reply",
            }),
          }),
    runCodeInstructions: runCodeInstructions(target),
    postingInstructions:
      rule.mode === "shadow" ? shadowBanner(target) : liveBanner(ghCommand, target, rule),
    bodyFormat: formatBodyContract(context),
    finishingInstructions:
      rule.mode === "shadow" ? prompts.read("finish-shadow") : prompts.read("finish-live"),
  });
}

/** A concise title for the spawned thread, shown in the BB sidebar. */
export function buildThreadTitle(context: DispatchContext): string {
  const prefix = context.rule.mode === "shadow" ? "SlopCop (shadow)" : "SlopCop";
  const label = context.target.kind === "issue" ? "Issue" : "PR";
  return `${prefix}: ${context.rule.name} — ${label} #${context.target.number}`;
}
