import { MarkdownEditor } from "@bb-plugins/markdown-editor/deferred";
import { experimental_Icon as Icon, useBbNavigate } from "@get-bb/plugin-sdk/app";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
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
import { Badge } from "@bb-plugins/ui/badge";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@bb-plugins/ui/collapsible";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { Input } from "@bb-plugins/ui/input";
import { Item, ItemContent, ItemTitle } from "@bb-plugins/ui/item";
import { Label } from "@bb-plugins/ui/label";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Switch } from "@bb-plugins/ui/switch";
import { Toggle } from "@bb-plugins/ui/toggle";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import {
  ANYWHERE,
  newRuleId,
  type Conditions,
  type Rule,
  type RulesState,
  MAX_INSTRUCTIONS_LENGTH,
} from "../shared/rules.ts";
import type { Target, Targets } from "../shared/targets.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { NOT_SAVED_READ_ONLY } from "../shared/block.ts";
import { BlockedAlert } from "./blocked-alert.tsx";
import { useRefusalFocus } from "./refusal-notice.ts";
import { createRulesDraft } from "./draft.ts";
import { queryClient } from "./query.ts";
import { queryKey, useAgentInstructionsRpc, useRpcQuery } from "./rpc.ts";
import { TOUCH_TARGET } from "./keys.ts";

/** The rules editor, shown on the Global tab at `global/rules`. */

export const RULES_ROUTE = "global/rules";

/** `global/rules` opens every rule; `global/rules/<id>` also scrolls to and marks one. */
export function parseRulesRoute(subPath: string): { rule: string | null } | null {
  const [root, kind, id, ...rest] = subPath.split("/");
  if (root !== "global" || kind !== "rules" || rest.length > 0) return null;
  return { rule: id ? id : null };
}

export const ruleRoute = (id: string) => `${RULES_ROUTE}/${id}`;

const AUTOSAVE_DELAY_MS = 500;

type ListKey = "hosts" | "providers" | "projects";
const SCOPES: readonly { key: ListKey; label: string; any: string }[] = [
  { key: "hosts", label: "Machine", any: "Any machine" },
  { key: "providers", label: "Provider", any: "Any provider" },
  { key: "projects", label: "Project", any: "Any project" },
];

function nameOf(id: string, known: readonly Target[]) {
  return known.find((target) => target.id === id)?.name ?? id;
}

/** `Dev Mac · Codex · claude-opus-*`, or `Always` when nothing narrows the rule. */
export function scopeSummary(when: Conditions, targets: Targets): string {
  const parts = [
    ...SCOPES.flatMap(({ key }) =>
      when[key].length > 0 ? [when[key].map((id) => nameOf(id, targets[key])).join(" or ")] : [],
    ),
    ...(when.models.length > 0 ? [when.models.join(" or ")] : []),
  ];
  return parts.length > 0 ? parts.join(" · ") : "Always";
}

function parseModels(text: string): string[] {
  return text
    .split(",")
    .map((glob) => glob.trim())
    .filter((glob) => glob.length > 0);
}

function ScopeEditor({
  when,
  targets,
  readOnly,
  onChange,
}: {
  when: Conditions;
  targets: Targets;
  readOnly: boolean;
  onChange: (when: Conditions) => void;
}) {
  // Keep the raw text so a trailing comma survives while the user types.
  const [models, setModels] = useState(when.models.join(", "));
  // Follow a change made elsewhere, such as loading the latest rules.
  if (parseModels(models).join(",") !== when.models.join(",")) setModels(when.models.join(", "));
  const modelsId = useId();
  return (
    <div className="flex flex-col gap-3 rounded-md bg-muted/40 p-3">
      {SCOPES.map(({ key, label, any }) => {
        // Show saved ids bb no longer lists, so they can still be removed.
        const stale = when[key]
          .filter((id) => !targets[key].some((target) => target.id === id))
          .map((id) => ({ id, name: id }));
        return (
          <div key={key} className="flex flex-wrap items-center gap-1">
            <span className="w-16 shrink-0 text-xs text-muted-foreground">{label}</span>
            <Toggle
              size="sm"
              className="h-6 min-w-0 px-2 text-xs"
              pressed={when[key].length === 0}
              disabled={readOnly}
              onPressedChange={() => onChange({ ...when, [key]: [] })}
            >
              {any}
            </Toggle>
            <ToggleGroup
              type="multiple"
              size="sm"
              aria-label={label}
              value={when[key]}
              disabled={readOnly}
              onValueChange={(ids) => onChange({ ...when, [key]: ids })}
              className="flex-wrap justify-start gap-1"
            >
              {[...targets[key], ...stale].map((target) => (
                <ToggleGroupItem
                  key={target.id}
                  value={target.id}
                  className="h-6 min-w-0 px-2 text-xs"
                >
                  {target.name}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>
        );
      })}
      <div className="flex items-center gap-1">
        <Label
          htmlFor={modelsId}
          className="w-16 shrink-0 text-xs font-normal text-muted-foreground"
        >
          Model
        </Label>
        <Input
          id={modelsId}
          value={models}
          placeholder="Any model, or globs like claude-opus-*, gpt-5*"
          className="h-7 font-mono text-xs"
          disabled={readOnly}
          onChange={(event) => {
            setModels(event.target.value);
            onChange({ ...when, models: parseModels(event.target.value) });
          }}
        />
      </div>
    </div>
  );
}

export const RuleCard = memo(function RuleCard({
  rule,
  targets,
  initiallyOpen,
  selected = false,
  readOnly = false,
  onChange,
  onDelete,
}: {
  rule: Rule;
  targets: Targets;
  initiallyOpen: boolean;
  /** The store refuses edits: every control shows the stored rule and cannot change it. */
  readOnly?: boolean;
  /** The rule the sidebar opened: scrolled into view and outlined. */
  selected?: boolean;
  onChange: (rule: Rule) => void;
  onDelete: (id: string) => void;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const label = rule.name.trim() || "Untitled rule";
  const scope = scopeSummary(rule.when, targets);
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected) card.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  return (
    <Collapsible
      ref={card}
      open={open}
      onOpenChange={setOpen}
      data-rule={rule.id}
      aria-current={selected || undefined}
      className={`flex flex-col gap-3 rounded-lg border p-3 ${selected ? "border-primary" : "border-border"} ${rule.enabled ? "" : "opacity-60"}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 basis-48 items-center gap-2">
          <Switch
            checked={rule.enabled}
            disabled={readOnly}
            aria-label={`${label} enabled`}
            onCheckedChange={(enabled) => onChange({ ...rule, enabled })}
          />
          <Input
            value={rule.name}
            maxLength={80}
            aria-label="Rule name"
            placeholder="Untitled rule"
            disabled={readOnly}
            className="h-7 min-w-0 flex-1 border-transparent bg-transparent px-1 text-sm font-medium shadow-none hover:border-input"
            onChange={(event) => onChange({ ...rule, name: event.target.value })}
          />
        </div>
        <div className="ml-auto flex max-w-full items-center gap-1">
          <CollapsibleTrigger asChild>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 max-w-[14rem] gap-1 px-2 text-xs text-muted-foreground sm:max-w-[50%]"
              aria-label={`Scope: ${scope}`}
            >
              <Icon name="Filter" className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate" title={scope}>
                {scope}
              </span>
              <Icon
                name="ChevronDown"
                className={`size-3.5 shrink-0 transition-transform ${open ? "rotate-180" : ""}`}
                aria-hidden
              />
            </Button>
          </CollapsibleTrigger>
          <CompactButton
            size="icon-sm"
            variant="ghost"
            tone="danger"
            aria-label={`Delete ${label}`}
            disabled={readOnly}
            onClick={() => setConfirmDelete(true)}
          >
            <Icon name="Trash2" className="size-3.5" aria-hidden />
          </CompactButton>
        </div>
      </div>
      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete rule?</AlertDialogTitle>
            <AlertDialogDescription>
              Remove "{label}" from agent instructions? This saves automatically.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction asChild>
              <Button
                variant="destructive"
                onClick={() => {
                  setConfirmDelete(false);
                  onDelete(rule.id);
                }}
              >
                Delete
              </Button>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <CollapsibleContent>
        <ScopeEditor
          when={rule.when}
          targets={targets}
          readOnly={readOnly}
          onChange={(when) => onChange({ ...rule, when })}
        />
      </CollapsibleContent>
      <MarkdownEditor
        aria-label={`${label} instructions`}
        value={rule.instructions}
        maxLength={MAX_INSTRUCTIONS_LENGTH}
        placeholder="Instructions for agents this rule applies to…"
        readOnly={readOnly}
        className="min-h-24 resize-y bg-background text-sm"
        onChange={(instructions) => onChange({ ...rule, instructions })}
      />
    </Collapsible>
  );
});

const rulesDraft = createRulesDraft({
  delayMs: AUTOSAVE_DELAY_MS,
  onFailed: (refused) => {
    // Also hand the refetch to the draft when no page is open to `receive` it. Refetching
    // inactive queries too cancels any fetch begun before the refusal, so a state that
    // arrives after it was computed after it.
    void (async () => {
      await queryClient.invalidateQueries({ queryKey: queryKey("rules"), refetchType: "all" });
      const state = queryClient.getQueryState<RulesState>(queryKey("rules"));
      if (state?.data) rulesDraft.receive(state.data, state.dataUpdatedAt);
    })();
    // The catalog shares the block, so its views catch up at once too.
    if (refused) void queryClient.invalidateQueries({ queryKey: queryKey("catalog") });
  },
  // A late response must not replace a newer revision another writer stored.
  onStored: (stored) =>
    queryClient.setQueryData<RulesState>(queryKey("rules"), (cached) =>
      cached && cached.revision >= stored.revision ? cached : stored,
    ),
});

export const rulesDraftSnapshotForTest = () => rulesDraft.snapshot();

export function resetRulesDraftForTest() {
  justAdded = null;
  rulesDraft.resetForTest();
}

/**
 * The draft for `server`, the rules query's data; `receivedAt` gives when it arrived. That is
 * read only while a refusal is shown: reading a query's `dataUpdatedAt` re-renders its page on
 * every refetch, even one with unchanged data.
 */
export function useRulesDraft(server: RulesState, receivedAt: () => number) {
  const client = useAgentInstructionsRpc();
  rulesDraft.connect((input) => client.call("saveRules", input));
  const { draft, conflict, error, refused, save, block } = useSyncExternalStore(
    rulesDraft.subscribe,
    () => rulesDraft.snapshotFor(server),
  );
  // Keyed on the arrival time too while refused: a refetch with unchanged data keeps
  // `server`'s identity, yet may be what lifts the refusal.
  const stamp = refused ? receivedAt() : undefined;
  useLayoutEffect(() => rulesDraft.receive(server, stamp), [server, stamp]);
  return {
    draft,
    setDraft: rulesDraft.edit,
    error,
    refused,
    block,
    conflict,
    status: save === "idle" ? "Saved" : "Saving…",
    takeTheirs: rulesDraft.takeTheirs,
    keepMine: rulesDraft.keepMine,
  };
}

/** The rule added last, from the editor or the sidebar; its card opens with its scope shown. */
let justAdded: string | null = null;

/** Appends an empty rule and opens it, from the editor or the Global sidebar. */
function useAddRule(draft: Rule[], setDraft: (rules: Rule[]) => void) {
  const navigate = useBbNavigate();
  return () => {
    const rule: Rule = {
      id: newRuleId(),
      name: "",
      enabled: true,
      instructions: "",
      when: ANYWHERE,
    };
    justAdded = rule.id;
    setDraft([...draft, rule]);
    navigate.toPluginPanel("instructions", { subPath: ruleRoute(rule.id) });
  };
}

// Stable card handlers always edit the latest draft, including changes in other cards.
function changeRule(next: Rule) {
  rulesDraft.edit(rulesDraft.snapshot().draft.map((rule) => (rule.id === next.id ? next : rule)));
}

function deleteRule(id: string) {
  rulesDraft.edit(rulesDraft.snapshot().draft.filter((rule) => rule.id !== id));
}

function RulesEditor({
  server,
  receivedAt,
  targets,
  selected,
}: {
  server: RulesState;
  receivedAt: () => number;
  targets: Targets;
  selected: string | null;
}) {
  const { draft, setDraft, error, refused, block, conflict, status, takeTheirs, keepMine } =
    useRulesDraft(server, receivedAt);
  const addRule = useAddRule(draft, setDraft);
  const readOnly = block.readOnly === true;
  const compact = useIsCompactViewport();
  const [showAllOnCompact, setShowAllOnCompact] = useState(false);
  const [prevSelected, setPrevSelected] = useState(selected);
  if (selected !== prevSelected) {
    setPrevSelected(selected);
    setShowAllOnCompact(false);
  }
  const selectedRule = selected ? draft.find((candidate) => candidate.id === selected) : undefined;
  const visibleRules =
    compact && selectedRule !== undefined && !showAllOnCompact ? [selectedRule] : draft;
  // A refusal reverts the control the user just changed, which may sit far below the notice.
  // Centred, so the sticky back bar on a phone cannot cover it and the banner shows above it.
  // Once the block clears, Add rule is the control to go back to.
  const add = useRef<HTMLButtonElement>(null);
  const returnTo = useCallback(() => add.current, []);
  const notice = useRefusalFocus<HTMLDivElement>(refused, { scroll: "center", returnTo });

  return (
    <div className="flex flex-col gap-3">
      {block.blocked !== undefined && <BlockedAlert reason={block.blocked} readOnly={readOnly} />}
      {error !== null && (
        <Alert variant="destructive" role="alert" {...notice}>
          <AlertDescription className="min-w-0 break-words">
            {refused
              ? `${NOT_SAVED_READ_ONLY} Showing the stored rules.`
              : `Not saved yet. ${error}`}
          </AlertDescription>
        </Alert>
      )}
      {draft.length === 0 && (
        <EmptyState message="No rules yet. A rule with no scope applies to every agent." />
      )}
      {visibleRules.map((rule) => (
        <RuleCard
          key={rule.id}
          rule={rule}
          targets={targets}
          initiallyOpen={rule.id === justAdded}
          selected={rule.id === selected}
          readOnly={readOnly}
          onChange={changeRule}
          onDelete={deleteRule}
        />
      ))}
      {compact && selectedRule !== undefined && draft.length > 1 && (
        <Button
          size="sm"
          variant="ghost"
          className="self-start text-xs text-muted-foreground"
          onClick={() => setShowAllOnCompact((current) => !current)}
        >
          {showAllOnCompact ? "Focus selected rule" : `Show all ${draft.length} rules`}
        </Button>
      )}
      {conflict !== null && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>Rules changed elsewhere since this page loaded.</AlertDescription>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={takeTheirs}>
              Discard my edits
            </Button>
            <Button size="sm" variant="outline" disabled={readOnly} onClick={keepMine}>
              Overwrite with mine
            </Button>
          </div>
        </Alert>
      )}
      <div className="flex min-h-8 items-center justify-between gap-4">
        <Button
          ref={add}
          size="sm"
          variant="outline"
          className={`gap-1 ${TOUCH_TARGET}`}
          disabled={readOnly}
          onClick={addRule}
        >
          <Icon name="Plus" className="size-3.5" aria-hidden />
          Add rule
        </Button>
        <SaveStatus
          refused={refused}
          failed={error !== null || conflict !== null}
          readOnly={readOnly}
          status={status}
        />
      </div>
    </div>
  );
}

/** The rules' save state, beside Add rule. */
function SaveStatus(props: {
  refused: boolean;
  failed: boolean;
  readOnly: boolean;
  status: string;
}) {
  const text = props.refused
    ? NOT_SAVED_READ_ONLY
    : props.failed
      ? "Not saved"
      : props.readOnly
        ? "Read-only"
        : props.status;
  return (
    <output
      className={`text-xs ${props.failed ? "text-destructive-text" : "text-muted-foreground"}`}
    >
      {text}
    </output>
  );
}

function Loaded({ selected }: { selected: string | null }) {
  // Refetches on every visit, so the editor starts from the stored rules.
  const rules = useRpcQuery("rules", null);
  const targets = useRpcQuery("targets", null);
  if (rules.isError || targets.isError) {
    return (
      <Alert variant="destructive" role="alert">
        <AlertDescription>{(rules.error ?? targets.error)?.message}</AlertDescription>
      </Alert>
    );
  }
  if (!rules.data || !targets.data) {
    return <p className="text-xs text-muted-foreground">Loading…</p>;
  }
  return (
    <RulesEditor
      server={rules.data}
      receivedAt={() => rules.dataUpdatedAt}
      targets={targets.data}
      selected={selected}
    />
  );
}

export function RulesPage({ selected }: { selected: string | null }) {
  return (
    <QueryClientProvider client={queryClient}>
      <div className="h-full min-h-0 overflow-y-auto p-4 md:p-5">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
          <p className="text-sm text-muted-foreground">
            Rules appended to agent instructions. Scope a rule to a machine, provider, model, or
            project. Changes apply when a thread's agent session next starts.
          </p>
          <Loaded selected={selected} />
        </div>
      </div>
    </QueryClientProvider>
  );
}

const NO_TARGETS: Targets = { hosts: [], providers: [], projects: [] };

/** The Global sidebar's Rules section: each rule with its scope, then a row that adds one. */
export function RulesSection({ subPath }: { subPath: string }) {
  const rules = useRpcQuery("rules", null);
  return (
    <section className="pe-section" aria-label="Rules">
      <h3 className="pe-label">Rules</h3>
      {rules.data ? (
        <RuleRows
          server={rules.data}
          receivedAt={() => rules.dataUpdatedAt}
          selected={parseRulesRoute(subPath)?.rule ?? null}
        />
      ) : rules.isError ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{rules.error.message}</AlertDescription>
        </Alert>
      ) : (
        <Item asChild size="row">
          <button type="button" disabled aria-hidden="true">
            <Skeleton className="h-3 w-3/5" />
          </button>
        </Item>
      )}
    </section>
  );
}

function RuleRows({
  server,
  receivedAt,
  selected,
}: {
  server: RulesState;
  receivedAt: () => number;
  selected: string | null;
}) {
  // The shared draft, so names typed in the editor show here before they save.
  const { draft, setDraft, block } = useRulesDraft(server, receivedAt);
  const addRule = useAddRule(draft, setDraft);
  const targets = useRpcQuery("targets", null).data ?? NO_TARGETS;
  const navigate = useBbNavigate();
  return (
    <>
      {draft.map((rule) => {
        const scope = scopeSummary(rule.when, targets);
        return (
          <Item key={rule.id} asChild size="row" className="relative">
            <button
              type="button"
              aria-current={rule.id === selected || undefined}
              title={scope}
              onClick={() =>
                navigate.toPluginPanel("instructions", { subPath: ruleRoute(rule.id) })
              }
            >
              <ItemContent>
                <ItemTitle>{rule.name.trim() || "Untitled rule"}</ItemTitle>
              </ItemContent>
              {!rule.enabled && (
                <Badge variant="outline" className="py-0">
                  off
                </Badge>
              )}
              {scope !== "Always" && (
                <Badge
                  variant="secondary"
                  className="block min-w-0 max-w-[55%] shrink truncate py-0"
                >
                  {scope}
                </Badge>
              )}
            </button>
          </Item>
        );
      })}
      <Item asChild size="row">
        <button type="button" disabled={block.readOnly === true} onClick={addRule}>
          <ItemTitle>+ New rule</ItemTitle>
        </button>
      </Item>
    </>
  );
}
