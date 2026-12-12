import type { ThreadRequest } from "./types";

export interface ConditionView {
  kind: string;
  globs?: string[];
  labels?: string[];
  logins?: string[];
  regex?: string;
  value?: number;
}

export interface RuleView {
  id: string;
  name: string;
  repo: string;
  enabled: boolean;
  mode: string;
  triggers: string[];
  commentKeywords: string[];
  conditions: ConditionView[];
  authorTrust: string;
  requesterTrust: string;
  prompt: string;
  request: ThreadRequest | null;
  dedupe: string;
  reviewStrategy: string;
  visibility: string;
  dangerous: boolean;
}

export interface RuleDraft {
  name: string;
  repo: string;
  trust: string;
  requesterTrust: string;
  mode: string;
  visibility: string;
  prompt: string;
  request: ThreadRequest;
  triggers: string[];
  commentKeywords: string;
  pathGlobs: string;
  baseBranch: string;
  excludedAuthors: string;
}

const DEFAULT_THREAD_REQUEST: ThreadRequest = {
  projectId: "",
  providerId: "codex",
  model: "",
  permissionMode: "auto",
};

const SCALAR_DRAFT_KEYS = [
  "name",
  "repo",
  "trust",
  "requesterTrust",
  "mode",
  "visibility",
  "prompt",
  "commentKeywords",
  "pathGlobs",
  "baseBranch",
  "excludedAuthors",
] as const;

function splitCsv(value: string): string[] {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function usesKeywordTrigger(triggers: readonly string[]): boolean {
  return triggers.some(
    (trigger) => trigger === "comment_matches" || trigger === "pr_description_matches",
  );
}

export function listensForPullRequests(triggers: readonly string[]): boolean {
  return triggers.some((trigger) => trigger === "ready_for_review" || trigger === "new_commits");
}

export function excludedAuthorsValidationError(excludedAuthors: string): string | null {
  return excludedAuthors.split(",").some((value) => value.trim() === "@")
    ? "Add a GitHub username after @."
    : null;
}

function joinConditionGlobs(conditions: readonly ConditionView[], kind: string): string {
  return (conditions.find((condition) => condition.kind === kind)?.globs ?? []).join(", ");
}

function joinExcludedAuthors(conditions: readonly ConditionView[]): string {
  return conditions
    .filter((condition) => condition.kind === "exclude_author")
    .flatMap((condition) => condition.logins ?? [])
    .join(", ");
}

export function draftFromRule(rule: RuleView | null): RuleDraft {
  if (rule === null) {
    return {
      name: "",
      repo: "",
      trust: "write_access",
      requesterTrust: "write_access",
      mode: "shadow",
      visibility: "visible",
      prompt: "",
      request: { ...DEFAULT_THREAD_REQUEST },
      triggers: ["ready_for_review"],
      commentKeywords: "",
      pathGlobs: "",
      baseBranch: "",
      excludedAuthors: "",
    };
  }
  return {
    name: rule.name,
    repo: rule.repo,
    trust: rule.authorTrust,
    requesterTrust: rule.requesterTrust,
    mode: rule.mode,
    visibility: rule.visibility,
    prompt: rule.prompt,
    request: rule.request ?? { ...DEFAULT_THREAD_REQUEST },
    triggers: rule.triggers,
    commentKeywords: rule.commentKeywords.join(", "),
    pathGlobs: joinConditionGlobs(rule.conditions, "paths"),
    baseBranch: joinConditionGlobs(rule.conditions, "base_branch"),
    excludedAuthors: joinExcludedAuthors(rule.conditions),
  };
}

export function isDraftDirty(draft: RuleDraft, rule: RuleView | null): boolean {
  if (rule === null) return false;
  if (rule.request === null) return true;
  const baseline = draftFromRule(rule);
  if (SCALAR_DRAFT_KEYS.some((key) => draft[key] !== baseline[key])) return true;
  return (
    JSON.stringify(draft.triggers) !== JSON.stringify(baseline.triggers) ||
    JSON.stringify(draft.request) !== JSON.stringify(baseline.request)
  );
}

export function buildDraftConditions(draft: RuleDraft, rule: RuleView | null): ConditionView[] {
  const list = (rule?.conditions ?? []).filter(
    (condition) => !["paths", "base_branch", "exclude_author"].includes(condition.kind),
  );
  const globs = splitCsv(draft.pathGlobs);
  if (globs.length > 0) list.push({ kind: "paths", globs });
  const bases = splitCsv(draft.baseBranch);
  if (bases.length > 0) list.push({ kind: "base_branch", globs: bases });
  const logins = splitCsv(draft.excludedAuthors);
  if (logins.length > 0) list.push({ kind: "exclude_author", logins });
  return list;
}

/**
 * What the agent settings still need before a rule can dispatch, in the order
 * the section asks for them. An existing rule keeps its saved folder while
 * its project is unchanged.
 */
export function missingAgentSettings(
  request: ThreadRequest,
  existingRequest: ThreadRequest | null,
): string[] {
  const missing: string[] = [];
  if (!request.projectId) missing.push("project");
  const keepsSavedFolder =
    existingRequest !== null && request.projectId === existingRequest.projectId;
  if (!request.environment && !keepsSavedFolder) missing.push("folder");
  if (!request.model) missing.push("model");
  // SlopCop never picks Full Access itself, so a provider without a safer mode waits for the user.
  if (!request.permissionMode) missing.push("permission mode");
  return missing;
}

/** Rule form fields that can fail validation, in on-screen order. */
export const DRAFT_ERROR_FIELDS = [
  "name",
  "repo",
  "triggers",
  "commentKeywords",
  "excludedAuthors",
  "request",
] as const;
export type DraftErrorField = (typeof DRAFT_ERROR_FIELDS)[number];
export type DraftErrors = Partial<Record<DraftErrorField, string>>;

function joinMissing(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** Every validation failure at once, keyed by the field that must change. */
export function validateDraft(draft: RuleDraft, rule: RuleView | null): DraftErrors {
  const errors: DraftErrors = {};
  if (draft.name.trim().length === 0) errors.name = "Give the rule a name.";
  if (!/^[\w.-]+\/[\w.-]+$/.test(draft.repo.trim())) {
    errors.repo = "Enter the repository as owner/repo.";
  }
  if (draft.triggers.length === 0) errors.triggers = "Select at least one trigger.";
  if (usesKeywordTrigger(draft.triggers) && splitCsv(draft.commentKeywords).length === 0) {
    errors.commentKeywords = "Add at least one comment or description keyword.";
  }
  const excludedError = excludedAuthorsValidationError(draft.excludedAuthors);
  if (excludedError !== null) errors.excludedAuthors = excludedError;
  const missing = missingAgentSettings(draft.request, rule?.request ?? null);
  if (missing.length > 0) errors.request = `Choose a ${joinMissing(missing)} in Agent settings.`;
  return errors;
}

export function draftToRuleInput(draft: RuleDraft, rule: RuleView | null) {
  const errors = validateDraft(draft, rule);
  const firstError = DRAFT_ERROR_FIELDS.map((field) => errors[field]).find(Boolean);
  if (firstError !== undefined) throw new Error(firstError);
  const name = draft.name.trim();
  const repo = draft.repo.trim();
  const keywords = splitCsv(draft.commentKeywords);
  const keywordTrigger = usesKeywordTrigger(draft.triggers);

  return {
    name,
    repo,
    enabled: rule?.enabled ?? true,
    mode: draft.mode as "shadow" | "live",
    triggers: draft.triggers as (
      | "ready_for_review"
      | "new_commits"
      | "new_issue"
      | "pr_description_matches"
      | "comment_matches"
    )[],
    commentKeywords: keywords,
    conditions: buildDraftConditions(draft, rule) as never,
    authorTrust: draft.trust as "org_members" | "write_access" | "past_contributors" | "anyone",
    requesterTrust: draft.requesterTrust as
      | "org_members"
      | "write_access"
      | "past_contributors"
      | "anyone",
    prompt: draft.prompt,
    request: draft.request,
    dedupe: (rule?.dedupe ?? (keywordTrigger ? "once_per_trigger_event" : "once_per_pr")) as
      | "once_per_pr"
      | "once_per_head_sha"
      | "once_per_trigger_event",
    reviewStrategy: (rule?.reviewStrategy ?? "update") as "update",
    visibility: draft.visibility as "visible" | "hidden",
  };
}
