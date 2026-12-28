import { lazy, Suspense, memo, useCallback, useEffect, useId, useRef, useState } from "react";
import {
  Markdown,
  definePluginApp,
  type PluginNavPanelProps,
  useBbNavigate,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "./server";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@bb-plugins/ui/alert-dialog";
import { Badge, type BadgeProps } from "@bb-plugins/ui/badge";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Button } from "@bb-plugins/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@bb-plugins/ui/collapsible";
import { Input } from "@bb-plugins/ui/input";
import { Label } from "@bb-plugins/ui/label";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@bb-plugins/ui/select";
import { Switch } from "@bb-plugins/ui/switch";
import { CommentBody, CommentLink } from "./components/review-markdown";
import { SlopCopViews } from "./components/views";
import { Textarea } from "@bb-plugins/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { TruncateStart } from "@bb-plugins/ui/truncate-start";
import {
  DRAFT_ERROR_FIELDS,
  draftFromRule,
  draftToRuleInput,
  excludedAuthorsValidationError,
  isDraftDirty,
  listensForPullRequests,
  usesKeywordTrigger,
  validateDraft,
  type ConditionView,
  type DraftErrorField,
  type DraftErrors,
  type RuleDraft,
  type RuleView,
} from "./lib/rule-draft";
import type { Run, RunStatus } from "./lib/types";

// The rule editor and review reader share validation code. Neither belongs
// in the registration bundle that every BB window loads.
const ExecutionSettings = lazy(async () => ({
  default: (await import("./execution-settings")).ExecutionSettings,
}));

interface CommentView {
  githubId: string | null;
  kind: string;
  path: string | null;
  line: number | null;
  url: string | null;
  bodyExcerpt: string;
  attribution: string;
}

/** Assigns stable, collision-free React keys from a semantic key string. */
function keyedItems<T>(
  items: readonly T[],
  baseKey: (item: T) => string,
): { key: string; item: T }[] {
  const counts = new Map<string, number>();
  return items.map((item) => {
    const base = baseKey(item);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    return { key: seen === 0 ? base : `${base}#${seen}`, item };
  });
}

/** Card chip text for a PR-author trust level, worded as the editor's options are. */
const TRUST_LABEL: Record<string, string> = {
  org_members: "organization members only",
  write_access: "write access only",
  past_contributors: "write access + past contributors",
  anyone: "any author",
};

// In-progress runs share the neutral tone; a shadow review keeps the accent.
const STATUS_TONE: Record<RunStatus, string> = {
  commented: "text-success-foreground bg-success/15",
  shadowed: "text-timeline-accent bg-timeline-accent/15",
  reviewing: "text-muted-foreground bg-surface-recessed",
  dispatched: "text-muted-foreground bg-surface-recessed",
  commented_partial: "text-warning-text bg-surface-attention",
  commented_unmarked: "text-warning-text bg-surface-attention",
  commented_unattributed: "text-warning-text bg-surface-attention",
  no_comment: "text-warning-text bg-surface-attention",
  skipped: "text-muted-foreground bg-surface-recessed",
  failed: "text-destructive-text bg-surface-destructive",
};

const STATUS_LABEL: Record<RunStatus, string> = {
  dispatched: "Dispatched",
  reviewing: "Reviewing",
  commented: "Commented",
  commented_partial: "Commented (partial)",
  commented_unmarked: "Commented (unmarked)",
  commented_unattributed: "Commented (unattributed)",
  shadowed: "Shadow review",
  no_comment: "No comment",
  skipped: "Skipped",
  failed: "Failed",
};

function relative(timestamp: number): string {
  const seconds = Math.max(1, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86_400)}d ago`;
}

function describeCondition(condition: ConditionView): string {
  switch (condition.kind) {
    case "paths":
      return `paths ${(condition.globs ?? []).join(", ")}`;
    case "base_branch":
      return `base ${(condition.globs ?? []).join(", ")}`;
    case "has_label":
      return `label ${(condition.labels ?? []).join(", ")}`;
    case "missing_label":
      return `skip label ${(condition.labels ?? []).join(", ")}`;
    case "author":
      return `author ${(condition.logins ?? []).join(", ")}`;
    case "exclude_author":
      return `exclude PR author ${(condition.logins ?? []).map((login) => `@${login}`).join(", ")}`;
    case "title_matches":
      return `title /${condition.regex}/`;
    case "max_changed_files":
      return `≤ ${condition.value} files`;
    default:
      return condition.kind;
  }
}

const CHIP_TONE = {
  default: "secondary",
  trigger: "info",
  guard: "success",
  warn: "warning",
} as const satisfies Record<string, BadgeProps["variant"]>;

function Chip({
  children,
  tone = "default",
}: {
  children: React.ReactNode;
  tone?: keyof typeof CHIP_TONE;
}) {
  return (
    <Badge
      variant={CHIP_TONE[tone]}
      className="max-w-full"
      title={typeof children === "string" ? children : undefined}
    >
      <span className="truncate" title={typeof children === "string" ? children : undefined}>
        {children}
      </span>
    </Badge>
  );
}

/** One value picker for the rule form's fixed option lists. */
function OptionSelect({
  id,
  value,
  onValueChange,
  options,
  label,
  className,
}: {
  id?: string;
  value: string;
  onValueChange: (value: string) => void;
  options: ReadonlyArray<readonly [value: string, label: string]>;
  label?: string;
  className?: string;
}) {
  return (
    <Select value={value} onValueChange={onValueChange}>
      <SelectTrigger id={id} aria-label={label} className={className}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          {options.map(([option, text]) => (
            <SelectItem key={option} value={option}>
              {text}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}

/** Rule triggers in the order the editor offers them. */
const TRIGGER_LABEL: Record<string, string> = {
  ready_for_review: "PR ready for review",
  new_commits: "New commits",
  new_issue: "New issue",
  pr_description_matches: "PR description matches",
  comment_matches: "Comment matches",
};

const TRUST_OPTIONS = [
  ["org_members", "Organization members only"],
  ["write_access", "Write access only"],
  ["past_contributors", "Write access + past contributors"],
  ["anyone", "Anyone"],
] as const;

// --------------------------------------------------------------------------

const RulesList = memo(function RulesList({
  rules,
  onEdit,
  onToggle,
}: {
  rules: RuleView[];
  onEdit: (rule: RuleView) => void;
  onToggle: (rule: RuleView, enabled: boolean) => void;
}) {
  if (rules.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-border p-8 text-center">
        <p className="text-sm font-medium">No rules yet</p>
        <p className="mt-1 text-xs text-muted-foreground">
          A rule watches one repo for pull requests or issues. New rules start in shadow mode — they
          run but post nothing until you switch their review mode to Live.
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      {rules.map((rule) => (
        <div
          key={rule.id}
          className={`relative rounded-lg border border-border bg-card p-3 text-left shadow-xs transition-colors hover:bg-state-hover ${
            rule.enabled ? "" : "opacity-60"
          }`}
        >
          <div className="flex items-start gap-2">
            {/* The name, repository and mode wrap as whole items, so a long
                name truncates on its own line instead of overrunning the chips. */}
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
              <Button
                variant="link"
                size="sm"
                onClick={() => onEdit(rule)}
                className="static h-auto min-h-6 max-w-full min-w-0 justify-start p-0 text-sm font-semibold text-foreground after:absolute after:inset-0 after:content-[''] max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
              >
                <span className="truncate" title={rule.name}>
                  {rule.name}
                </span>
              </Button>
              <Badge
                variant="outline"
                className="max-w-full font-mono text-muted-foreground"
                title={rule.repo}
              >
                <span className="truncate" title={rule.repo}>
                  {rule.repo}
                </span>
              </Badge>
              {rule.mode === "shadow" ? (
                <Chip tone="trigger">shadow</Chip>
              ) : (
                <Chip tone="guard">live</Chip>
              )}
            </div>
            {/* As tall as the title line, so the toggle centers on it. */}
            <div className="relative z-10 flex h-6 shrink-0 items-center justify-center max-md:size-11 pointer-coarse:size-11">
              <Switch
                aria-label={`Enable ${rule.name}`}
                checked={rule.enabled}
                onClick={(event) => event.stopPropagation()}
                onCheckedChange={(next) => onToggle(rule, next)}
              />
            </div>
          </div>
          <div className="mt-2 flex flex-wrap gap-2">
            {rule.triggers.map((trigger) => (
              <Chip key={trigger} tone="trigger">
                {TRIGGER_LABEL[trigger] ?? trigger}
              </Chip>
            ))}
            {rule.commentKeywords.map((keyword) => (
              <Chip key={keyword}>{keyword}</Chip>
            ))}
            {keyedItems(
              rule.conditions,
              (condition) => `${condition.kind}:${describeCondition(condition)}`,
            ).map(({ key, item: condition }) => (
              <Chip key={key}>{describeCondition(condition)}</Chip>
            ))}
            <Chip tone={rule.authorTrust === "anyone" ? "warn" : "guard"}>
              {TRUST_LABEL[rule.authorTrust] ?? rule.authorTrust}
            </Chip>
            {rule.visibility === "hidden" ? <Chip>hidden threads</Chip> : null}
            {rule.dangerous ? <Chip tone="warn">⚠ untrusted code, full access</Chip> : null}
          </div>
          {rule.request === null ? (
            <p className="mt-2 text-xs text-warning-text">
              No agent configured — open and save once before it can dispatch.
            </p>
          ) : null}
        </div>
      ))}
    </div>
  );
});

// --------------------------------------------------------------------------

/**
 * Run a rule against one PR on demand.
 *
 * Deliberately two-step: it checks first and reports the rule's own verdict,
 * and only offers an override once the reason is on screen. A one-click force
 * would make bypassing the trust gate as cheap as an ordinary run, which
 * defeats the point of having one.
 */
function RunOnTarget({ rule }: { rule: RuleView }) {
  const rpc = useRpc<typeof rpcContract>();
  const supportsPullRequests = rule.triggers.some(
    (trigger) => trigger === "ready_for_review" || trigger === "new_commits",
  );
  const supportsIssues = rule.triggers.includes("new_issue");
  const [targetKind, setTargetKind] = useState<"pull_request" | "issue">(
    supportsIssues && !supportsPullRequests ? "issue" : "pull_request",
  );
  const [number, setNumber] = useState("");
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState<string | null>(null);

  const targetNumber = Number.parseInt(number, 10);
  const valid = Number.isFinite(targetNumber) && targetNumber > 0;
  const targetLabel = targetKind === "issue" ? "issue" : "PR";

  const run = useCallback(
    async (force: boolean) => {
      setBusy(true);
      try {
        const result = await rpc.call("dispatchNow", {
          ruleId: rule.id,
          prNumber: targetNumber,
          targetKind,
          force,
        });
        if (result.blockedReason !== null) {
          setBlocked(result.blockedReason);
          return;
        }
        setBlocked(null);
        setNumber("");
        toast.success(
          force
            ? `Forced ${rule.name} on ${targetLabel} #${targetNumber}`
            : `Running ${rule.name} on ${targetLabel} #${targetNumber}`,
        );
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    },
    [rpc, rule.id, rule.name, targetKind, targetLabel, targetNumber],
  );

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
      <div className="flex items-center gap-2">
        <span className="text-xs font-semibold text-muted-foreground">Run now</span>
        <span className="flex-1" />
        {supportsPullRequests && supportsIssues ? (
          <OptionSelect
            label="Target kind"
            value={targetKind}
            onValueChange={(value) => setTargetKind(value as "pull_request" | "issue")}
            options={[
              ["pull_request", "PR"],
              ["issue", "Issue"],
            ]}
            className="h-7 w-24 text-xs max-md:pointer-coarse:h-11"
          />
        ) : null}
        <Input
          value={number}
          onChange={(event) => {
            setNumber(event.target.value.replace(/[^0-9]/g, ""));
            setBlocked(null);
          }}
          placeholder={`${targetLabel} #`}
          aria-label={`${targetLabel} number`}
          className="h-7 w-24 max-md:pointer-coarse:h-11"
        />
        <Button
          size="sm"
          variant="outline"
          disabled={!valid || busy}
          onClick={() => void run(false)}
        >
          {rule.mode === "shadow" ? "Dry run" : "Run"}
        </Button>
      </div>
      {blocked !== null ? (
        <div className="rounded-md bg-surface-attention p-2 text-xs leading-relaxed">
          <b className="text-warning-text">
            This rule would skip {targetLabel} #{targetNumber}:
          </b>{" "}
          {blocked}
          <div className="mt-2 flex items-center gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(true)}>
              Run anyway
            </Button>
            <span className="text-muted-foreground">
              {rule.mode === "live"
                ? "This action can write to GitHub."
                : "The agent will process this target without a public post."}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

// BB remounts nav panels when crossing its mobile layout breakpoint. Keep this
// browser's in-progress editor until Save or Cancel, without writing the rule.
const ruleDrafts = new Map<string, RuleDraft>();
/** Which collapsible sections each open draft shows, kept across the same remounts. */
const ruleSections = new Map<string, { filters: boolean; agent: boolean }>();
let openRule: RuleView | null | "new" = null;

type DraftUpdater = <K extends keyof RuleDraft>(field: K, value: RuleDraft[K]) => void;

const FIELD_LABEL = "text-xs font-semibold text-muted-foreground";

/** The id of the element that owns a field's validation message and takes focus for it. */
function fieldElementId(fieldId: string, field: DraftErrorField): string {
  return `${fieldId}-${field}`;
}

function errorElementId(fieldId: string, field: DraftErrorField): string {
  return `${fieldId}-${field}-error`;
}

function RequiredMark() {
  return (
    <span aria-hidden="true" className="ml-0.5 text-muted-foreground">
      *
    </span>
  );
}

function FieldError({ id, message }: { id: string; message: string | undefined }) {
  return (
    <p id={id} className="min-h-[1lh] text-xs text-destructive-text">
      {message}
    </p>
  );
}

/** aria wiring for a field input: invalid state plus its hint and error descriptions. */
function fieldAria(
  fieldId: string,
  field: DraftErrorField,
  errors: DraftErrors,
  hintId?: string,
): { "aria-invalid": boolean; "aria-describedby": string | undefined } {
  const ids = [hintId, errors[field] === undefined ? undefined : errorElementId(fieldId, field)];
  const describedBy = ids.filter(Boolean).join(" ");
  return {
    "aria-invalid": errors[field] !== undefined,
    "aria-describedby": describedBy === "" ? undefined : describedBy,
  };
}

function SectionTrigger({ children }: { children: React.ReactNode }) {
  return (
    <CollapsibleTrigger className="group/section flex cursor-pointer items-center gap-1.5 text-sm font-semibold max-md:pointer-coarse:min-h-11">
      <Icon
        name="ChevronRight"
        aria-hidden="true"
        className="size-4 text-muted-foreground transition-transform group-data-[state=open]/section:rotate-90"
      />
      {children}
    </CollapsibleTrigger>
  );
}

function RuleKeywordFields({
  fieldId,
  draft,
  errors,
  onUpdate,
}: {
  fieldId: string;
  draft: RuleDraft;
  errors: DraftErrors;
  onUpdate: DraftUpdater;
}) {
  if (!usesKeywordTrigger(draft.triggers)) return null;
  return (
    <div className="grid min-w-0 grid-cols-1 gap-3 @min-[480px]:grid-cols-2">
      <div className="flex min-w-0 flex-col gap-1">
        <Label htmlFor={fieldElementId(fieldId, "commentKeywords")} className={FIELD_LABEL}>
          Match keywords
          <RequiredMark />
        </Label>
        <Input
          id={fieldElementId(fieldId, "commentKeywords")}
          aria-required
          {...fieldAria(fieldId, "commentKeywords", errors)}
          value={draft.commentKeywords}
          onChange={(event) => onUpdate("commentKeywords", event.target.value)}
          placeholder="@slopcop, slop check"
        />
        <FieldError
          id={errorElementId(fieldId, "commentKeywords")}
          message={errors.commentKeywords}
        />
      </div>
      {draft.triggers.includes("comment_matches") ? (
        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={`${fieldId}-requester`} className={FIELD_LABEL}>
            Who can request a review
          </Label>
          <OptionSelect
            id={`${fieldId}-requester`}
            value={draft.requesterTrust}
            onValueChange={(value) => onUpdate("requesterTrust", value)}
            options={TRUST_OPTIONS}
            className="text-xs"
          />
        </div>
      ) : null}
    </div>
  );
}

function RuleFiltersSection({
  fieldId,
  draft,
  errors,
  open,
  onOpenChange,
  onUpdate,
}: {
  fieldId: string;
  draft: RuleDraft;
  errors: DraftErrors;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUpdate: DraftUpdater;
}) {
  const excludedAuthorsId = fieldElementId(fieldId, "excludedAuthors");
  const filterCount = [draft.pathGlobs, draft.baseBranch, draft.excludedAuthors].filter(
    (value) => value.trim() !== "",
  ).length;
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} className="border-t border-border pt-4">
      <SectionTrigger>
        Filters &amp; author exclusions
        {filterCount > 0 ? (
          <Badge variant="count" aria-label={`${filterCount} set`}>
            {filterCount}
          </Badge>
        ) : null}
      </SectionTrigger>
      <CollapsibleContent className="mt-3 flex flex-col gap-3">
        <div className="grid min-w-0 grid-cols-1 gap-3 @min-[480px]:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-1">
            <Label htmlFor={`${fieldId}-paths`} className={FIELD_LABEL}>
              Changed paths match (PR only)
            </Label>
            <Input
              id={`${fieldId}-paths`}
              value={draft.pathGlobs}
              onChange={(event) => onUpdate("pathGlobs", event.target.value)}
              placeholder="src/auth/**, src/payments/**"
            />
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <Label htmlFor={`${fieldId}-branch`} className={FIELD_LABEL}>
              Base branch (PR only)
            </Label>
            <Input
              id={`${fieldId}-branch`}
              value={draft.baseBranch}
              onChange={(event) => onUpdate("baseBranch", event.target.value)}
              placeholder="main"
            />
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={excludedAuthorsId} className={FIELD_LABEL}>
            Exclude PR authors
          </Label>
          <Input
            id={excludedAuthorsId}
            {...fieldAria(fieldId, "excludedAuthors", errors, `${excludedAuthorsId}-hint`)}
            value={draft.excludedAuthors}
            onChange={(event) => onUpdate("excludedAuthors", event.target.value)}
            placeholder="username, dependabot[bot]"
          />
          <span id={`${excludedAuthorsId}-hint`} className="text-xs text-muted-foreground">
            Comma-separated GitHub usernames, with or without @. Matches ignore case. Leave empty to
            review all qualifying authors.
          </span>
          <FieldError
            id={errorElementId(fieldId, "excludedAuthors")}
            message={errors.excludedAuthors}
          />
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function RuleAuthorTrustSection({
  fieldId,
  trust,
  onTrustChange,
}: {
  fieldId: string;
  trust: string;
  onTrustChange: (value: string) => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Label htmlFor={`${fieldId}-trust`} className="text-sm font-semibold">
          PR authors
        </Label>
        <span className="flex-1" />
        <OptionSelect
          id={`${fieldId}-trust`}
          value={trust}
          onValueChange={onTrustChange}
          options={TRUST_OPTIONS}
          className="h-7 w-auto text-xs max-md:pointer-coarse:h-11"
        />
      </div>
      {trust === "past_contributors" ? (
        <p className="text-xs text-muted-foreground">
          Past contributors have had a commit merged into the repository.
        </p>
      ) : null}
      {trust === "anyone" ? (
        <p className="rounded-md bg-surface-attention p-2 text-xs leading-relaxed">
          <b className="text-warning-text">!</b> Pull request rules can check out unvetted code from
          strangers. Issue text can also carry prompt injection. Use the narrowest suitable
          permission mode below.
        </p>
      ) : null}
    </div>
  );
}

function RuleEditorFooter({
  rule,
  saving,
  saveError,
  invalidCount,
  dangerous,
  onDelete,
  onCancel,
}: {
  rule: RuleView | null;
  saving: boolean;
  saveError: string | null;
  invalidCount: number;
  dangerous: boolean;
  onDelete: () => void;
  onCancel: () => void;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  return (
    // The scroller leaves its bottom edge unpadded so this bar sits flush with it; the bar pads
    // itself past bb Monokai's phone home indicator instead.
    <div className="sticky bottom-0 -mx-1 flex flex-wrap items-center gap-2 border-t border-border bg-background px-1 pt-3 pb-[calc(0.75rem+var(--plugin-page-bottom-inset,0px))]">
      {invalidCount > 0 ? (
        <p role="alert" className="w-full text-sm text-destructive-text">
          {invalidCount === 1
            ? "1 field needs attention before saving."
            : `${invalidCount} fields need attention before saving.`}
        </p>
      ) : saveError ? (
        <p role="alert" className="w-full text-sm text-destructive-text">
          {saveError}
        </p>
      ) : null}
      {dangerous ? (
        <span className="text-xs text-warning-text">Live reviews from any author</span>
      ) : null}
      {rule ? (
        <>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={saving}
            className="text-destructive-text"
            onClick={() => setConfirmDelete(true)}
          >
            Delete rule
          </Button>
          <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Delete rule?</AlertDialogTitle>
                <AlertDialogDescription>
                  Permanently delete "{rule.name}"? This stops future reviews for this rule.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction asChild>
                  <Button
                    variant="destructive"
                    onClick={() => {
                      setConfirmDelete(false);
                      onDelete();
                    }}
                  >
                    Delete rule
                  </Button>
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </>
      ) : null}
      <span className="flex-1" />
      <Button type="button" variant="outline" size="sm" onClick={onCancel} disabled={saving}>
        Cancel
      </Button>
      <Button type="submit" size="sm" className="min-w-24" disabled={saving}>
        {saving ? "Saving…" : "Save rule"}
      </Button>
    </div>
  );
}

function RuleCoreFields({
  fieldId,
  draft,
  errors,
  onUpdate,
}: {
  fieldId: string;
  draft: RuleDraft;
  errors: DraftErrors;
  onUpdate: DraftUpdater;
}) {
  return (
    <>
      <div className="grid min-w-0 grid-cols-1 gap-3 @min-[480px]:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={fieldElementId(fieldId, "name")} className={FIELD_LABEL}>
            Rule name
            <RequiredMark />
          </Label>
          <Input
            id={fieldElementId(fieldId, "name")}
            aria-required
            {...fieldAria(fieldId, "name", errors)}
            value={draft.name}
            onChange={(event) => onUpdate("name", event.target.value)}
            placeholder="security-sweep"
          />
          <FieldError id={errorElementId(fieldId, "name")} message={errors.name} />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={fieldElementId(fieldId, "repo")} className={FIELD_LABEL}>
            Repository
            <RequiredMark />
          </Label>
          <Input
            id={fieldElementId(fieldId, "repo")}
            aria-required
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            {...fieldAria(fieldId, "repo", errors)}
            value={draft.repo}
            onChange={(event) => onUpdate("repo", event.target.value)}
            placeholder="owner/repo"
          />
          <FieldError id={errorElementId(fieldId, "repo")} message={errors.repo} />
        </div>
      </div>

      <div className="grid min-w-0 grid-cols-1 gap-3 @min-[480px]:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={`${fieldId}-mode`} className={FIELD_LABEL}>
            Review mode
          </Label>
          <OptionSelect
            id={`${fieldId}-mode`}
            value={draft.mode}
            onValueChange={(value) => onUpdate("mode", value)}
            options={[
              ["shadow", "Shadow — review without posting"],
              ["live", "Live — post to GitHub"],
            ]}
          />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={`${fieldId}-visibility`} className={FIELD_LABEL}>
            Review threads
          </Label>
          <OptionSelect
            id={`${fieldId}-visibility`}
            value={draft.visibility}
            onValueChange={(value) => onUpdate("visibility", value)}
            options={[
              ["visible", "Show in sidebar"],
              ["hidden", "Hide from sidebar"],
            ]}
          />
        </div>
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <h3 id={`${fieldId}-triggers-label`} className="text-sm font-semibold">
          Run when
          <RequiredMark />
        </h3>
        <ToggleGroup
          id={fieldElementId(fieldId, "triggers")}
          type="multiple"
          size="sm"
          variant="outline"
          aria-labelledby={`${fieldId}-triggers-label`}
          {...fieldAria(fieldId, "triggers", errors)}
          value={draft.triggers}
          onValueChange={(value) => onUpdate("triggers", value)}
          className="flex-wrap justify-start"
        >
          {Object.entries(TRIGGER_LABEL).map(([trigger, text]) => (
            <ToggleGroupItem
              key={trigger}
              value={trigger}
              className="text-xs max-md:pointer-coarse:h-11"
            >
              {text}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <FieldError id={errorElementId(fieldId, "triggers")} message={errors.triggers} />
      </div>
    </>
  );
}

/** Moves focus to a field's control, or the first control inside a group. */
function focusField(elementId: string) {
  const element = document.getElementById(elementId);
  if (element === null) return;
  const target =
    element.matches("input, textarea, button, [tabindex]") && !element.matches("[role=group]")
      ? element
      : (element.querySelector<HTMLElement>("input, textarea, button, [tabindex]") ?? element);
  target.scrollIntoView?.({ block: "center" });
  target.focus({ preventScroll: true });
}

/**
 * Escape closes the editor and Ctrl/Cmd+Enter saves it. A DOM listener on the editor, so keys
 * from portalled menus (selects, pickers), which bubble through React but not the DOM, never
 * reach it. While `keepOnEscape` (the draft holds typed work), Escape is swallowed but does not
 * close, so a stray key never discards a draft; Cancel stays the explicit way out.
 */
function useEditorKeys(saving: boolean, keepOnEscape: boolean, onDone: () => void) {
  const editorRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const editor = editorRef.current;
    if (editor === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || saving) return;
      if (event.key === "Escape" && !event.defaultPrevented) {
        // Handled here, so bb's own Escape shortcut must not also act on it.
        event.preventDefault();
        event.stopPropagation();
        if (!keepOnEscape) onDone();
      } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        editor.querySelector("form")?.requestSubmit();
      }
    };
    editor.addEventListener("keydown", onKeyDown);
    return () => editor.removeEventListener("keydown", onKeyDown);
  }, [keepOnEscape, onDone, saving]);
  return editorRef;
}

/** Focuses the field put in the returned ref once the render that shows its error commits. */
function useFocusFieldAfterRender(fieldId: string) {
  const focusTargetRef = useRef<DraftErrorField | null>(null);
  useEffect(() => {
    const target = focusTargetRef.current;
    if (target === null) return;
    focusTargetRef.current = null;
    focusField(
      target === "request"
        ? `${fieldElementId(fieldId, "request")}-project`
        : fieldElementId(fieldId, target),
    );
  });
  return focusTargetRef;
}

/** Live reviews of pull requests from any author: the riskiest configuration. */
function isDangerousDraft(draft: RuleDraft): boolean {
  return (
    draft.trust === "anyone" && draft.mode === "live" && listensForPullRequests(draft.triggers)
  );
}

function initialDraft(draftKey: string, rule: RuleView | null): RuleDraft {
  return ruleDrafts.get(draftKey) ?? draftFromRule(rule);
}

function savedMessage(draft: RuleDraft): string {
  return draft.mode === "shadow"
    ? `Saved '${draft.name}' in shadow mode — it reviews but posts nothing.`
    : `Saved '${draft.name}' — it will post reviews to ${draft.repo}.`;
}

/** Errors to show: all of them after a save attempt, before that only the live author check. */
function visibleDraftErrors(draft: RuleDraft, rule: RuleView | null, attempted: boolean) {
  if (attempted) return validateDraft(draft, rule);
  const excludedError = excludedAuthorsValidationError(draft.excludedAuthors);
  return excludedError === null ? {} : { excludedAuthors: excludedError };
}

/** Saves or deletes the rule, holding the busy flag and the server's error message. */
function useRuleWrites(rule: RuleView | null, onDone: () => void) {
  const rpc = useRpc<typeof rpcContract>();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const run = useCallback(
    async (write: () => Promise<void>, fallback: string) => {
      setSaving(true);
      try {
        await write();
        onDone();
      } catch (error: unknown) {
        setSaveError(errorMessage(error, fallback));
      } finally {
        setSaving(false);
      }
    },
    [onDone],
  );

  const save = useCallback(
    (draft: RuleDraft) =>
      run(async () => {
        await rpc.call("saveRule", { id: rule?.id ?? null, rule: draftToRuleInput(draft, rule) });
        toast.success(savedMessage(draft));
      }, "Could not save the rule. Try again."),
    [rpc, rule, run],
  );

  const remove = useCallback(async () => {
    if (rule === null) return;
    await run(async () => {
      await rpc.call("deleteRule", { id: rule.id });
    }, "Could not delete the rule.");
  }, [rpc, rule, run]);

  return { saving, saveError, setSaveError, save, remove };
}

function RuleEditor({ rule, onDone }: { rule: RuleView | null; onDone: () => void }) {
  const fieldId = useId();
  const draftKey = rule?.id ?? "new";
  const [draft, setDraft] = useState<RuleDraft>(() => initialDraft(draftKey, rule));
  const [sections, setSections] = useState(
    () =>
      ruleSections.get(draftKey) ?? {
        filters: false,
        agent: !initialDraft(draftKey, rule).request.model,
      },
  );
  const { saving, saveError, setSaveError, save, remove } = useRuleWrites(rule, onDone);
  // Field errors appear after the first save attempt and then track the draft live.
  const [attempted, setAttempted] = useState(false);
  const focusTargetRef = useFocusFieldAfterRender(fieldId);

  useEffect(() => {
    ruleDrafts.set(draftKey, draft);
    ruleSections.set(draftKey, sections);
  }, [draftKey, draft, sections]);

  const updateDraft = useCallback<DraftUpdater>((field, value) => {
    setDraft((current) => ({ ...current, [field]: value }));
  }, []);

  const errors: DraftErrors = visibleDraftErrors(draft, rule, attempted);
  const invalidCount = attempted ? Object.keys(errors).length : 0;
  const dangerous = isDangerousDraft(draft);
  const hasUnsavedChanges = isDraftDirty(draft, rule);

  const onFormSubmit = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      if (saving) return;
      setSaveError(null);
      const found = validateDraft(draft, rule);
      const first = DRAFT_ERROR_FIELDS.find((field) => found[field] !== undefined);
      if (first !== undefined) {
        setAttempted(true);
        setSections((current) => ({
          filters: current.filters || found.excludedAuthors !== undefined,
          agent: current.agent || found.request !== undefined,
        }));
        focusTargetRef.current = first;
        return;
      }
      await save(draft);
    },
    [draft, focusTargetRef, rule, save, saving, setSaveError],
  );

  const hasTypedWork = rule
    ? hasUnsavedChanges
    : [draft.name, draft.repo, draft.prompt, draft.commentKeywords, draft.pathGlobs].some(
        (value) => value.trim() !== "",
      );
  const editorRef = useEditorKeys(saving, hasTypedWork, onDone);

  return (
    <section aria-labelledby={`${fieldId}-heading`} ref={editorRef} className="@container min-w-0">
      <form
        className="flex min-w-0 flex-col gap-5"
        noValidate
        onSubmit={(event) => void onFormSubmit(event)}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="-ml-2 md:hidden"
              onClick={onDone}
              disabled={saving}
            >
              <Icon name="ChevronLeft" />
              Rules
            </Button>
            <h2 id={`${fieldId}-heading`} className="text-base font-semibold">
              {rule ? "Edit rule" : "New rule"}
            </h2>
          </div>
          <span className="text-xs text-muted-foreground">
            {rule?.enabled === false ? "Disabled" : "Enabled"}
          </span>
        </div>
        <p className="-mt-3 text-xs text-muted-foreground">
          Fields marked <span aria-hidden="true">*</span>
          <span className="sr-only">with an asterisk</span> are required.
        </p>
        <fieldset disabled={saving} className="contents">
          <RuleCoreFields fieldId={fieldId} draft={draft} errors={errors} onUpdate={updateDraft} />
          <RuleKeywordFields
            fieldId={fieldId}
            draft={draft}
            errors={errors}
            onUpdate={updateDraft}
          />
          <RuleFiltersSection
            fieldId={fieldId}
            draft={draft}
            errors={errors}
            open={sections.filters}
            onOpenChange={(filters) => setSections((current) => ({ ...current, filters }))}
            onUpdate={updateDraft}
          />
          <RuleAuthorTrustSection
            fieldId={fieldId}
            trust={draft.trust}
            onTrustChange={(value) => updateDraft("trust", value)}
          />

          <Suspense fallback={<Skeleton className="h-20" />}>
            <ExecutionSettings
              fieldId={fieldElementId(fieldId, "request")}
              value={draft.request}
              savedRequest={rule?.request ?? null}
              open={sections.agent}
              onOpenChange={(agent) => setSections((current) => ({ ...current, agent }))}
              error={errors.request}
              errorId={errorElementId(fieldId, "request")}
              onChange={(value) => updateDraft("request", value)}
            />
          </Suspense>
          <div className="flex min-w-0 flex-col gap-2">
            <Label htmlFor={`${fieldId}-prompt`} className="text-sm font-semibold">
              Review instructions
            </Label>
            <Textarea
              id={`${fieldId}-prompt`}
              aria-label="Review instructions"
              readOnly={saving}
              value={draft.prompt}
              onChange={(event) => updateDraft("prompt", event.target.value)}
              className="min-h-32 w-full resize-y text-sm leading-relaxed"
              placeholder="What should the agent check and report?"
            />
          </div>
        </fieldset>
        <RuleEditorFooter
          rule={rule}
          saving={saving}
          saveError={saveError}
          invalidCount={invalidCount}
          dangerous={dangerous}
          onDelete={() => void remove()}
          onCancel={onDone}
        />
      </form>
      {rule ? <TestRuleSection rule={rule} unsaved={hasUnsavedChanges} /> : null}
    </section>
  );
}

/** Runs a saved rule on one PR or issue; edits must be saved first. */
function TestRuleSection({ rule, unsaved }: { rule: RuleView; unsaved: boolean }) {
  return (
    <Collapsible className="mt-4 border-t border-border pt-4">
      <SectionTrigger>Test this rule</SectionTrigger>
      <CollapsibleContent className="mt-3">
        {unsaved ? (
          <p className="text-xs text-muted-foreground">
            Save your changes before testing this rule.
          </p>
        ) : (
          <RunOnTarget rule={rule} />
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}

// Browsers word a dropped connection differently; none of them say what happened.
const NETWORK_ERROR = /failed to fetch|networkerror|load failed|network request failed/i;

function errorMessage(error: unknown, fallback: string): string {
  if (!(error instanceof Error) || error.message.length === 0) return fallback;
  return NETWORK_ERROR.test(error.message)
    ? "Can't reach bb. Check the connection."
    : error.message;
}

function LoadError({
  message,
  onRetry,
  staleNote,
}: {
  message: string;
  onRetry: () => void;
  /** Set when older data stays on screen below the error. */
  staleNote?: string;
}) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-destructive p-3 text-xs text-destructive-text"
    >
      <span className="min-w-0 flex-1">
        {message}
        {staleNote === undefined ? null : (
          <span className="block text-muted-foreground">{staleNote}</span>
        )}
      </span>
      <Button type="button" size="sm" variant="outline" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

function ActivityActions({ run, expand }: { run: Run; expand: (id: string) => void }) {
  const navigate = useBbNavigate();
  if (run.commentCount === 0) return null;
  return (
    <>
      <Button
        variant="link"
        size="sm"
        className="h-auto p-0 text-xs text-timeline-accent max-md:min-h-11 pointer-coarse:min-h-11"
        onClick={() => expand(run.id)}
      >
        {run.commentCount} comment{run.commentCount === 1 ? "" : "s"}
      </Button>
      {run.targetKind === "pull_request" ? (
        <Button
          variant="outline"
          size="sm"
          className="max-md:min-h-11 pointer-coarse:min-h-11"
          onClick={() => navigate.toPluginPanel("slopcop", { subPath: "reviews/" + run.id })}
        >
          Open review
        </Button>
      ) : null}
    </>
  );
}

/** `ruleCount` is null until the rules have loaded. */
function Activity({ runs, ruleCount }: { runs: Run[]; ruleCount: number | null }) {
  const navigate = useBbNavigate();
  const rpc = useRpc<typeof rpcContract>();
  const [expanded, setExpanded] = useState<string | null>(null);
  const [comments, setComments] = useState<Record<string, CommentView[]>>({});
  const [commentsLoading, setCommentsLoading] = useState<Record<string, boolean>>({});
  const [commentsError, setCommentsError] = useState<Record<string, string | null>>({});
  const commentSeqRef = useRef<Record<string, number>>({});
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadComments = useCallback(
    async (runId: string) => {
      const seq = (commentSeqRef.current[runId] ?? 0) + 1;
      commentSeqRef.current[runId] = seq;
      setCommentsLoading((current) => ({ ...current, [runId]: true }));
      setCommentsError((current) => ({ ...current, [runId]: null }));
      try {
        const result = await rpc.call("getRunComments", { runId });
        if (!mountedRef.current || commentSeqRef.current[runId] !== seq) return;
        setComments((current) => ({
          ...current,
          [runId]: result.comments as CommentView[],
        }));
        setCommentsError((current) => ({ ...current, [runId]: null }));
      } catch (error: unknown) {
        if (!mountedRef.current || commentSeqRef.current[runId] !== seq) return;
        setCommentsError((current) => ({
          ...current,
          [runId]: errorMessage(error, "Could not load comments."),
        }));
      } finally {
        if (mountedRef.current && commentSeqRef.current[runId] === seq) {
          setCommentsLoading((current) => ({ ...current, [runId]: false }));
        }
      }
    },
    [rpc],
  );

  const expand = (runId: string) => {
    const nextExpanded = expanded === runId ? null : runId;
    setExpanded(nextExpanded);
    if (nextExpanded !== null && comments[runId] === undefined && !commentsLoading[runId]) {
      void loadComments(runId);
    }
  };

  if (runs.length === 0) {
    return (
      <p className="py-8 text-center text-xs text-muted-foreground">
        No runs yet.
        {ruleCount === null
          ? null
          : ruleCount === 0
            ? " Create a rule on the Rules tab; its runs show up here."
            : " Rules dispatch for new issues or matching pull requests."}
      </p>
    );
  }

  return (
    <div className="flex flex-col">
      {runs.map((run) => (
        <div key={run.id} className="min-h-10 border-b border-border py-2 last:border-0">
          <div className="flex gap-3 @max-[32rem]/panel:flex-col @max-[32rem]/panel:gap-1">
            <span
              className={`inline-flex h-5 min-w-[104px] shrink-0 items-center justify-center self-start rounded-md px-1.5 text-xs font-semibold whitespace-nowrap ${
                STATUS_TONE[run.status]
              }`}
            >
              {STATUS_LABEL[run.status]}
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm" title={run.prTitle}>
                <span className="font-mono text-muted-foreground">
                  {run.targetKind === "issue" ? "issue" : "PR"} #{run.prNumber}
                </span>{" "}
                <span className="font-medium">{run.prTitle}</span>
              </p>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span className="truncate text-foreground" title={run.ruleName}>
                  {run.ruleName}
                </span>
                {run.mode === "shadow" ? <span>shadow</span> : null}
                <span className="truncate">
                  {TRIGGER_LABEL[run.trigger] ?? run.trigger.replace(/_/g, " ")}
                </span>
                <span className="whitespace-nowrap">{relative(run.startedAt)}</span>
                {run.threadId !== null ? (
                  <Button
                    variant="link"
                    size="sm"
                    className="h-auto p-0 text-xs text-timeline-accent max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                    onClick={() => navigate.toThread(run.threadId as string)}
                  >
                    thread
                  </Button>
                ) : null}
                <ActivityActions run={run} expand={expand} />
              </div>
              {run.detail !== null ? (
                <p className="mt-1 text-xs text-warning-text">{run.detail}</p>
              ) : null}
              {expanded === run.id ? (
                <div className="mt-2 flex min-w-0 flex-col gap-4 border-l border-border pl-3">
                  {commentsLoading[run.id] && comments[run.id] === undefined ? (
                    <ListSkeleton
                      label="Loading comments…"
                      rows={Math.min(run.commentCount, 3)}
                      rowClassName="h-4"
                    />
                  ) : null}
                  {commentsError[run.id] ? (
                    <LoadError
                      message={commentsError[run.id] as string}
                      onRetry={() => void loadComments(run.id)}
                    />
                  ) : null}
                  {keyedItems(
                    comments[run.id] ?? [],
                    (comment) =>
                      comment.githubId ??
                      `${comment.kind}:${comment.path ?? ""}:${comment.line ?? ""}:${comment.bodyExcerpt}`,
                  ).map(({ key, item: comment }) => (
                    <div key={key} className="flex min-w-0 flex-col gap-1">
                      <div className="flex min-w-0 items-center gap-2">
                        <Badge variant="outline" size="sm" className="shrink-0 capitalize">
                          {comment.kind}
                        </Badge>
                        {comment.path !== null ? (
                          <TruncateStart className="min-w-0 font-mono text-xs">
                            {`${comment.path}${comment.line === null ? "" : `:${comment.line}`}`}
                          </TruncateStart>
                        ) : null}
                        <span className="flex-1" />
                        <CommentLink url={comment.url} />
                      </div>
                      <CommentBody text={comment.bodyExcerpt} compact excerpt />
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

// --------------------------------------------------------------------------

const ACCOUNT_LABEL =
  "min-w-0 flex-1 truncate text-xs @max-[28rem]/panel:order-last @max-[28rem]/panel:basis-full @max-[28rem]/panel:text-left";

function GhStatusLabel({
  statusState,
  statusError,
  ghLogin,
  onRetry,
}: {
  statusState: "loading" | "checking" | "ready" | "error";
  statusError: string | null;
  ghLogin: string | null;
  onRetry: () => void;
}) {
  // An account read earlier stays while a later read runs or fails.
  if (ghLogin !== null) {
    return (
      <span
        className={`${ACCOUNT_LABEL} text-muted-foreground`}
        title={statusError === null ? `gh: ${ghLogin}` : `gh: ${ghLogin}. ${statusError}`}
      >
        gh: {ghLogin}
      </span>
    );
  }
  if (statusState === "loading" || statusState === "checking") {
    return (
      <span className={ACCOUNT_LABEL}>
        <span className="sr-only">Checking gh…</span>
        <Skeleton aria-hidden="true" className="h-4 w-28" />
      </span>
    );
  }
  if (statusState === "error") {
    return (
      <span className={`${ACCOUNT_LABEL} text-destructive-text`} title={statusError ?? undefined}>
        gh status unavailable{" "}
        <Button
          type="button"
          variant="link"
          size="sm"
          className="h-auto p-0 text-xs text-destructive-text underline max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          onClick={onRetry}
        >
          Retry
        </Button>
      </span>
    );
  }
  return <span className={`${ACCOUNT_LABEL} text-warning-text`}>gh not authenticated</span>;
}

function useMountedRef() {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  return mountedRef;
}

function useRulesLoader(
  rpc: ReturnType<typeof useRpc<typeof rpcContract>>,
  mountedRef: React.RefObject<boolean>,
) {
  const [rules, setRules] = useState<RuleView[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    setError(null);
    try {
      const result = await rpc.call("listRules", null);
      if (!mountedRef.current || seqRef.current !== seq) return;
      setRules(result.rules as RuleView[]);
      setLoaded(true);
    } catch (caught: unknown) {
      if (!mountedRef.current || seqRef.current !== seq) return;
      setError(errorMessage(caught, "Could not load rules."));
    }
  }, [mountedRef, rpc]);

  return { rules, loaded, error, load };
}

function useRunsLoader(
  rpc: ReturnType<typeof useRpc<typeof rpcContract>>,
  mountedRef: React.RefObject<boolean>,
) {
  const [runs, setRuns] = useState<Run[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const inFlightRef = useRef(false);
  const queuedRef = useRef(false);

  const load = useCallback(
    (coalesce = false) => {
      async function run(shouldCoalesce: boolean) {
        if (shouldCoalesce && inFlightRef.current) {
          queuedRef.current = true;
          return;
        }
        inFlightRef.current = true;
        const seq = ++seqRef.current;
        setError(null);
        try {
          const result = await rpc.call("listRuns", { limit: 50 });
          if (!mountedRef.current || seqRef.current !== seq) return;
          setRuns(result.runs);
          setLoaded(true);
        } catch (caught: unknown) {
          if (!mountedRef.current || seqRef.current !== seq) return;
          setError(errorMessage(caught, "Could not load runs."));
        } finally {
          if (seqRef.current === seq) {
            inFlightRef.current = false;
          }
          if (mountedRef.current && queuedRef.current && !inFlightRef.current) {
            queuedRef.current = false;
            void run(true);
          }
        }
      }
      void run(coalesce);
    },
    [mountedRef, rpc],
  );

  return { runs, loaded, error, load };
}

function useStatusLoader(
  rpc: ReturnType<typeof useRpc<typeof rpcContract>>,
  mountedRef: React.RefObject<boolean>,
) {
  const [ghLogin, setGhLogin] = useState<string | null>(null);
  // "checking" is the server's answer that its own look at `gh` is still running.
  const [state, setState] = useState<"loading" | "checking" | "ready" | "error">("loading");
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    setError(null);
    setState((current) => (current === "error" ? "loading" : current));
    try {
      const result = await rpc.call("status", null);
      if (!mountedRef.current || seqRef.current !== seq) return;
      if (result.ghCheck === "done") setGhLogin(result.ghLogin);
      if (result.ghCheck === "unreachable") setError("GitHub did not answer.");
      setState(
        result.ghCheck === "unreachable"
          ? "error"
          : result.ghCheck === "pending"
            ? "checking"
            : "ready",
      );
    } catch (caught: unknown) {
      if (!mountedRef.current || seqRef.current !== seq) return;
      setState("error");
      setError(errorMessage(caught, "Could not check gh status."));
    }
  }, [mountedRef, rpc]);

  useRealtime(
    "gh-checked",
    useCallback(() => void load(), [load]),
  );
  const connected = useRealtimeConnectionState() === "connected";
  const [early] = useState(!connected);

  return {
    ghLogin,
    state,
    error,
    load,
    /** The check may have ended before this page, opened while bb connected, could hear it. */
    mayHaveMissedCheck: early && connected && state === "checking",
  };
}

function RulesTabBody({
  rules,
  loaded,
  error,
  onRetry,
  onEdit,
  onToggle,
}: {
  rules: RuleView[];
  loaded: boolean;
  error: string | null;
  onRetry: () => void;
  onEdit: (rule: RuleView) => void;
  onToggle: (rule: RuleView, enabled: boolean) => void;
}) {
  return (
    <>
      <h2 className="sr-only">Rules</h2>
      {error !== null ? (
        <LoadError
          message={error}
          onRetry={onRetry}
          staleNote={loaded ? "Showing rules from the last successful load." : undefined}
        />
      ) : null}
      {!loaded && error === null ? (
        <ListSkeleton label="Loading rules…" rowClassName="h-24" />
      ) : null}
      {loaded ? <RulesList rules={rules} onEdit={onEdit} onToggle={onToggle} /> : null}
    </>
  );
}

function ActivityTabBody({
  runs,
  ruleCount,
  loaded,
  error,
  onRetry,
}: {
  runs: Run[];
  ruleCount: number | null;
  loaded: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  return (
    <>
      <h2 className="sr-only">Activity</h2>
      {error !== null ? (
        <LoadError
          message={error}
          onRetry={onRetry}
          staleNote={loaded ? "Showing runs from the last successful load." : undefined}
        />
      ) : null}
      {!loaded && error === null ? (
        <ListSkeleton label="Loading runs…" rowClassName="h-12" />
      ) : null}
      {loaded ? <Activity runs={runs} ruleCount={ruleCount} /> : null}
    </>
  );
}

/** Placeholder rows shaped like the list that replaces them, so the page does not jump. */
function ListSkeleton({
  label,
  rows = 3,
  rowClassName,
}: {
  label: string;
  rows?: number;
  rowClassName: string;
}) {
  return (
    <output className="flex flex-col gap-2">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, row) => (
        <Skeleton key={row} aria-hidden="true" className={rowClassName} />
      ))}
    </output>
  );
}

function useRefreshOnReconnect(refresh: () => void) {
  const connectionState = useRealtimeConnectionState();
  const prevStateRef = useRef(connectionState);
  const hasConnectedRef = useRef(connectionState === "connected");

  useEffect(() => {
    const prev = prevStateRef.current;
    const shouldRefresh =
      connectionState === "connected" &&
      prev !== "connected" &&
      (prev === "reconnecting" || hasConnectedRef.current);
    if (connectionState === "connected") {
      hasConnectedRef.current = true;
    }
    prevStateRef.current = connectionState;
    if (shouldRefresh) {
      refresh();
    }
  }, [connectionState, refresh]);
}

const ReviewInbox = lazy(() => import("./components/review-inbox"));

function SlopCopPanel({ subPath, experimental_search }: PluginNavPanelProps) {
  if (subPath === "reviews" || subPath.startsWith("reviews/")) {
    return (
      <Suspense
        fallback={
          <>
            <ListSkeleton label="Loading reviews…" rowClassName="h-14" />
            {/* bb loads its Markdown renderer on first use and shows nothing until then.
                Start that here, so a review's text arrives with the review. */}
            <div hidden>
              <Markdown content="Loading" />
            </div>
          </>
        }
      >
        <ReviewInbox subPath={subPath} search={experimental_search ?? ""} />
      </Suspense>
    );
  }
  return <Management tab={subPath === "activity" ? "activity" : "rules"} />;
}

function Management({ tab }: { tab: "rules" | "activity" }) {
  const rpc = useRpc<typeof rpcContract>();
  const mountedRef = useMountedRef();
  const [editing, setEditing] = useState<RuleView | null | "new">(() => openRule);

  const rulesData = useRulesLoader(rpc, mountedRef);
  const runsData = useRunsLoader(rpc, mountedRef);
  const statusData = useStatusLoader(rpc, mountedRef);
  const { load: loadRules } = rulesData;
  const { load: loadRuns } = runsData;
  const { load: loadStatus, mayHaveMissedCheck } = statusData;

  const refresh = useCallback(() => {
    void loadRules();
    loadRuns();
    void loadStatus();
  }, [loadRules, loadRuns, loadStatus]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useRefreshOnReconnect(refresh);
  useEffect(() => {
    if (mayHaveMissedCheck) void loadStatus();
  }, [mayHaveMissedCheck, loadStatus]);

  const handleRunsChanged = useCallback(() => {
    loadRuns(true);
  }, [loadRuns]);
  useRealtime("runs-changed", handleRunsChanged);

  const openEditor = useCallback((target: RuleView | "new") => {
    openRule = target;
    setEditing(target);
  }, []);
  const openNewRule = useCallback(() => openEditor("new"), [openEditor]);

  const handleToggleRule = useCallback(
    async (rule: RuleView, enabled: boolean) => {
      try {
        await rpc.call("setRuleEnabled", { id: rule.id, enabled });
        toast.success(enabled ? `Enabled '${rule.name}'` : `Disabled '${rule.name}'`);
        void loadRules();
      } catch (error: unknown) {
        toast.error(errorMessage(error, "Could not update rule."));
      }
    },
    [loadRules, rpc],
  );

  if (editing !== null) {
    const editingRule = editing === "new" ? null : editing;
    const closeEditor = () => {
      ruleDrafts.delete(editing === "new" ? "new" : editing.id);
      openRule = null;
      setEditing(null);
      void rulesData.load();
    };
    return (
      // Under bb Monokai on a phone the page runs under the home indicator and pads its end by it.
      // The end padding sits inside the scroller's content, not on the scroller: sticky
      // positioning stops short of scroller padding, which would float the editor's save bar.
      <div className="h-[calc(100%+var(--plugin-page-bottom-inset,0px))] mb-[calc(-1*var(--plugin-page-bottom-inset,0px))] overflow-y-auto overscroll-contain px-4 pt-4">
        <div className="mx-auto w-full max-w-3xl pb-[calc(1rem+var(--plugin-page-bottom-inset,0px))]">
          <RuleEditor rule={editingRule} onDone={closeEditor} />
        </div>
      </div>
    );
  }

  return (
    // Under bb Monokai on a phone the page runs under the home indicator; its list pads its end by it.
    <div className="flex h-[calc(100%+var(--plugin-page-bottom-inset,0px))] mb-[calc(-1*var(--plugin-page-bottom-inset,0px))] flex-col @container/panel">
      <div className="flex flex-wrap items-center gap-2 border-b border-border py-2 pr-4 pl-2">
        <SlopCopViews
          active={tab}
          counts={{
            rules: rulesData.loaded ? rulesData.rules.length : null,
            activity: runsData.loaded ? runsData.runs.length : null,
          }}
        />
        {/* The account label sits between the tabs and "New rule", truncating
            if it must; a narrow panel moves it to its own line under them. */}
        <GhStatusLabel
          statusState={statusData.state}
          statusError={statusData.error}
          ghLogin={statusData.ghLogin}
          onRetry={() => void loadStatus()}
        />
        {/* One stable action, even when the first read returns an empty list. */}
        <Button
          size="sm"
          className="ml-auto max-md:min-h-11 pointer-coarse:min-h-11"
          onClick={openNewRule}
        >
          New rule
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 pb-[calc(1rem+var(--plugin-page-bottom-inset,0px))]">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3">
          {tab === "rules" ? (
            <RulesTabBody
              rules={rulesData.rules}
              loaded={rulesData.loaded}
              error={rulesData.error}
              onRetry={() => void loadRules()}
              onEdit={openEditor}
              onToggle={handleToggleRule}
            />
          ) : (
            <ActivityTabBody
              runs={runsData.runs}
              ruleCount={rulesData.loaded ? rulesData.rules.length : null}
              loaded={runsData.loaded}
              error={runsData.error}
              onRetry={() => loadRuns()}
            />
          )}
        </div>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "slopcop",
    title: "SlopCop",
    icon: "slopcop/plugin",
    path: "slopcop",
    component: SlopCopPanel,
  });
});
