/**
 * Selecting several Changes and acting on them at once, as Linear's lists do:
 * a checkbox in each row, shift-click for a range, and one bar that names how
 * many are selected, offers what applies to them, and clears them. The
 * Changes list and the stack's lists share the selection hook, the row
 * checkbox and the bar; `../bulk.ts` decides what each action applies to.
 */
import {
  experimental_Icon as Icon,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
} from "@get-bb/plugin-sdk/app";
import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import type { ForgeAction } from "../../core/change.ts";
import type { ChangeKey } from "../../core/ids.ts";
import { sourceControlContract } from "../../contract/rpc.ts";
import {
  chainsText,
  clickSelection,
  eachText,
  MAX_SELECTED,
  mergeCount,
  planBulk,
  pruneSelection,
  runChain,
  runEach,
  type BulkKind,
  type BulkTarget,
  type ChainOutcome,
  type MergeChain,
} from "../bulk.ts";
import { Confirm } from "../branch-actions.tsx";
import { copyText } from "../clipboard.ts";
import { cx, plural } from "../format.ts";
import { runTrackedMerge, useChangeMerge } from "../merge.tsx";
import { COARSE_TARGET_CLASS, Pending, TEXT_LINK } from "../ui.tsx";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { Checkbox } from "@bb-plugins/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { surface } from "@bb-plugins/ui/surface";
import { Chevron } from "./icons.tsx";

// ── Selection ──────────────────────────────────────────────────────────

const NONE: ReadonlySet<ChangeKey> = new Set();

export type BulkSelection = {
  selected: ReadonlySet<ChangeKey>;
  /** The selected keys in list order, then any the list hides. */
  keys: readonly ChangeKey[];
  /** Selected but filtered out of the list. */
  hidden: number;
  /** Checkboxes show: something is selected, or a touch list turned Select on. */
  selecting: boolean;
  /** A touch list's Select mode, where a tap on a row checks it. */
  mode: boolean;
  /** The last check or range would have passed `MAX_SELECTED`. */
  limited: boolean;
  setMode: (on: boolean) => void;
  /** While a run writes, the selection holds: Escape, Done and × wait for its outcome. */
  hold: (on: boolean) => void;
  check: (key: ChangeKey, shift: boolean) => void;
  selectAll: () => void;
  clear: () => void;
};

/** Keeps the selection's first `MAX_SELECTED` keys in list order; whether any were left out. */
function capped(next: Set<ChangeKey>, order: readonly ChangeKey[]): [Set<ChangeKey>, boolean] {
  if (next.size <= MAX_SELECTED) return [next, false];
  const kept = new Set<ChangeKey>();
  for (const key of [...order, ...next]) {
    if (kept.size >= MAX_SELECTED) break;
    if (next.has(key)) kept.add(key);
  }
  return [kept, true];
}

/**
 * One list's selection. `order` is the rows as the list shows them, which
 * ranges follow; `present` is every Change the list holds, filtered or not,
 * and a selected key that leaves it is dropped.
 */
export function useBulkSelection(
  order: readonly ChangeKey[],
  present: ReadonlySet<ChangeKey>,
): BulkSelection {
  const [state, setState] = useState(NONE);
  const [mode, setMode] = useState(false);
  const [limited, setLimited] = useState(false);
  const selected = useMemo(() => pruneSelection(state, present), [state, present]);
  const anchor = useRef<ChangeKey | null>(null);
  const live = useRef({ selected, order });
  useLayoutEffect(() => {
    live.current = { selected, order };
  });
  const check = useCallback((key: ChangeKey, shift: boolean) => {
    const now = live.current;
    const [next, cut] = capped(
      clickSelection(now.selected, now.order, anchor.current, key, shift),
      now.order,
    );
    if (!shift || anchor.current === null) anchor.current = key;
    setLimited(cut);
    setState(next);
  }, []);
  const selectAll = useCallback(() => {
    const now = live.current;
    const [next, cut] = capped(new Set([...now.selected, ...now.order]), now.order);
    setLimited(cut);
    setState(next);
  }, []);
  const held = useRef(false);
  const hold = useCallback((on: boolean) => {
    held.current = on;
  }, []);
  const clear = useCallback(() => {
    if (held.current) return;
    anchor.current = null;
    setLimited(false);
    setMode(false);
    setState(NONE);
  }, []);
  const keys = useMemo(() => {
    const shown = order.filter((key) => selected.has(key));
    const inOrder = new Set(shown);
    return [...shown, ...[...selected].filter((key) => !inOrder.has(key))];
  }, [order, selected]);
  const hidden = keys.length - keys.filter((key) => order.includes(key)).length;
  return {
    selected,
    keys,
    hidden,
    selecting: mode || selected.size > 0,
    mode,
    limited,
    setMode,
    hold,
    check,
    selectAll,
    clear,
  };
}

/**
 * A row's checkbox. A shift-click extends the range from the last row
 * checked. It sits beside the row's own button, which keeps navigating.
 */
export const RowCheck = memo(function RowCheck({
  rowKey,
  checked,
  label,
  onCheck,
  className,
}: {
  rowKey: ChangeKey;
  checked: boolean;
  label: string;
  onCheck: (key: ChangeKey, shift: boolean) => void;
  className?: string;
}) {
  return (
    <Checkbox
      checked={checked}
      aria-label={label}
      data-testid="sc-row-check"
      data-key={rowKey}
      onClick={(event: MouseEvent) => {
        // The checkbox's own toggle would ignore Shift; the selection decides what it holds.
        event.preventDefault();
        onCheck(rowKey, event.shiftKey);
      }}
      className={className}
    />
  );
});

/** A stack's selection: its branches in the order the section lists them. */
export function useStackSelection(keys: readonly ChangeKey[]): BulkSelection {
  const present = useMemo(() => new Set(keys), [keys]);
  return useBulkSelection(keys, present);
}

/** Select / Done in a section's header, as a quiet text action beside its other links. */
export function SelectLink({ selection, testId }: { selection: BulkSelection; testId: string }) {
  return (
    <Button
      type="button"
      variant="link"
      size="sm"
      data-testid={testId}
      aria-pressed={selection.selecting}
      onClick={() => (selection.selecting ? selection.clear() : selection.setMode(true))}
      className={cx(TEXT_LINK, "whitespace-nowrap", COARSE_TARGET_CLASS)}
    >
      {selection.selecting ? "Done" : "Select"}
    </Button>
  );
}

// ── Bar ────────────────────────────────────────────────────────────────

type Ask =
  | { kind: "close"; targets: BulkTarget[] }
  | { kind: "merge"; chains: MergeChain[]; blocked: string[] };

type Run = { label: string; done: number; total: number };

const ACTION: Record<BulkKind, (target: BulkTarget) => ForgeAction> = {
  ready: () => ({ kind: "setDraft", draft: false }),
  draft: () => ({ kind: "setDraft", draft: true }),
  close: () => ({ kind: "close" }),
};

const RUNNING: Record<BulkKind, string> = {
  ready: "Marking ready",
  draft: "Converting to draft",
  close: "Closing",
};

const numbers = (targets: readonly { number: number }[]) =>
  targets.map((target) => `#${target.number}`).join(", ");

/** "#1, then #2 and #3 once GitHub moves each onto main." */
function mergeOrderText(chains: readonly MergeChain[]): string {
  return chains
    .map((chain) => {
      const [first, ...rest] = chain.targets;
      if (!first) return "";
      if (rest.length === 0) return `#${first.number} into ${chain.trunk}`;
      return `#${first.number} into ${chain.trunk}, then ${numbers(rest)} once GitHub moves each onto ${chain.trunk}`;
    })
    .join("; ");
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * What the selection can do, and the runs that do it. Each write is pinned to
 * the head the reader saw when they chose the action; Close and Merge ask
 * once more first.
 */
function useBulkActions(keys: readonly ChangeKey[], hold: (on: boolean) => void) {
  const details = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "changeDetail",
    keys: keys as ChangeKey[],
    enabled: keys.length > 0,
  });
  const plan = useMemo(() => planBulk(keys, details.data), [keys, details.data]);
  const forge = useRpcMutation({ contract: sourceControlContract, method: "changeForgeAction" });
  const policyRead = useRpcMutation({ contract: sourceControlContract, method: "mergePolicy" });
  const submit = useChangeMerge();
  const calls = useRef({ forge: forge.mutate, policy: policyRead.mutate });
  useLayoutEffect(() => {
    calls.current = { forge: forge.mutate, policy: policyRead.mutate };
  });
  const [run, setRun] = useState<Run | null>(null);
  const [outcome, setOutcome] = useState<string | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  // Clipboard writes leave the menu usable. A late result must not replace a newer action.
  const actionId = useRef(0);
  const beginAction = useCallback(() => {
    setAsk(null);
    setOutcome(null);
    return ++actionId.current;
  }, []);

  const copyLinks = async () => {
    const id = beginAction();
    const text = plan.links.map((link) => link.url).join("\n");
    const copied = await copyText(text);
    if (id === actionId.current) {
      setOutcome(
        copied ? `Copied ${plural(plan.links.length, "link")}.` : "Couldn't copy the links.",
      );
    }
  };

  const each = useCallback(
    async (kind: BulkKind, targets: readonly BulkTarget[]) => {
      hold(true);
      beginAction();
      setRun({ label: RUNNING[kind], done: 0, total: targets.length });
      const result = await runEach(
        targets,
        (target) =>
          calls.current.forge({
            key: target.key,
            action: ACTION[kind](target),
            expected: { number: target.number, head: target.head },
          }),
        (done) => setRun({ label: RUNNING[kind], done, total: targets.length }),
      );
      hold(false);
      setRun(null);
      setOutcome(eachText(kind, result));
    },
    [hold, beginAction],
  );

  const merge = useCallback(
    async (chains: readonly MergeChain[]) => {
      hold(true);
      beginAction();
      const total = mergeCount(chains);
      let done = 0;
      setRun({ label: "Merging", done, total });
      const outcomes: ChainOutcome[] = [];
      for (const chain of chains) {
        outcomes.push(
          await runChain(chain, {
            merge: (target) => runTrackedMerge(target, submit),
            policy: (target) =>
              calls.current
                .policy({ key: target.changeKey, number: target.number })
                .then((result) => (result.ok ? result.policy : null)),
            sleep,
            onStart: () => {
              done += 1;
              setRun({ label: "Merging", done: done - 1, total });
            },
          }),
        );
      }
      hold(false);
      setRun(null);
      setOutcome(chainsText(outcomes));
    },
    [submit, hold, beginAction],
  );

  return { plan, details, run, outcome, setOutcome, ask, setAsk, copyLinks, each, merge };
}

/** One menu entry: its label, and how many selected pull requests it applies to. */
function ActionItem({
  label,
  count,
  reading,
  hint,
  destructive = false,
  onSelect,
  testId,
}: {
  label: string;
  count: number;
  reading: boolean;
  hint?: string;
  destructive?: boolean;
  onSelect: () => void;
  testId: string;
}) {
  return (
    <DropdownMenuItem
      data-testid={testId}
      variant={destructive ? "destructive" : "default"}
      disabled={count === 0}
      title={count === 0 ? hint : undefined}
      onSelect={onSelect}
      className="min-w-0 gap-3"
    >
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
        {reading && count === 0 ? "…" : count}
      </span>
    </DropdownMenuItem>
  );
}

const PILL =
  "pointer-events-auto flex h-10 w-fit max-w-full min-w-0 items-center gap-1 rounded-xl bg-popover p-1 ps-3 text-popover-foreground max-md:pointer-coarse:h-auto";
const PANEL =
  "pointer-events-auto flex w-full max-w-90 min-w-0 flex-col gap-2 rounded-xl bg-popover p-2 text-xs leading-4 text-popover-foreground";

type BulkActions = ReturnType<typeof useBulkActions>;

/** "3 selected · 1 hidden", or the prompt of a Select mode with nothing checked yet. */
function countText({ keys, hidden, limited }: BulkSelection): string {
  if (keys.length === 0) return "Select changes";
  const parts = [`${keys.length} selected`];
  if (hidden > 0) parts.push(`${hidden} hidden`);
  if (limited) parts.push(`${MAX_SELECTED} max`);
  return parts.join(" · ");
}

/** What opens above the pill: Close's or Merge's question, a run's progress, or its outcome. */
function bulkPanel(bulk: BulkActions): ReactNode {
  const { ask, run, outcome } = bulk;
  const busy = run !== null;
  if (ask?.kind === "close")
    return (
      <Confirm
        tone="destructive"
        prompt={`Close ${plural(ask.targets.length, "pull request")} without merging? ${numbers(ask.targets)}. Each can be reopened on GitHub.`}
        label={`Close ${ask.targets.length}`}
        pending={busy}
        onConfirm={() => void bulk.each("close", ask.targets)}
        onCancel={() => bulk.setAsk(null)}
      />
    );
  if (ask?.kind === "merge") {
    const total = mergeCount(ask.chains);
    const left = ask.blocked.length > 0 ? ` Left out: ${ask.blocked.join(" ")}` : "";
    return (
      <Confirm
        tone="attention"
        prompt={`Squash and merge ${plural(total, "pull request")}? ${mergeOrderText(ask.chains)}.${left}`}
        label={`Merge ${total}`}
        pending={busy}
        onConfirm={() => void bulk.merge(ask.chains)}
        onCancel={() => bulk.setAsk(null)}
      />
    );
  }
  if (run)
    return (
      <p className="m-0 flex items-center gap-2 text-muted-foreground" aria-live="polite">
        <Pending pending />
        <span className="min-w-0 truncate tabular-nums">
          {run.label} {Math.min(run.done + 1, run.total)} of {run.total}…
        </span>
      </p>
    );
  if (!outcome) return null;
  return (
    <div className="flex min-w-0 items-start gap-2">
      <output data-testid="sc-bulk-outcome" className="min-w-0 flex-1 text-foreground">
        {outcome}
      </output>
      <CompactButton
        size="sm"
        variant="ghost"
        aria-label="Dismiss"
        className={cx("size-6 shrink-0 px-0", COARSE_TARGET_CLASS)}
        onClick={() => bulk.setOutcome(null)}
      >
        <Icon name="X" className="size-3.5" aria-hidden />
      </CompactButton>
    </div>
  );
}

/** Actions: each action with how many selected pull requests it applies to. */
function BulkMenu({ bulk, disabled }: { bulk: BulkActions; disabled: boolean }) {
  const { plan } = bulk;
  const merges = mergeCount(plan.merge);
  const mergeHint = plan.mergeBlocked[0]?.reason ?? "None of these are ready to merge.";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <CompactButton
          size="sm"
          variant="outline"
          data-testid="sc-bulk-actions"
          disabled={disabled}
          className={cx("shrink-0 gap-1", COARSE_TARGET_CLASS)}
        >
          Actions
          <Chevron />
        </CompactButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="center" side="top" className="min-w-52">
        <ActionItem
          testId="sc-bulk-ready"
          label="Mark ready for review"
          count={plan.ready.length}
          reading={plan.reading}
          hint="None of these are drafts you can mark ready."
          onSelect={() => void bulk.each("ready", plan.ready)}
        />
        <ActionItem
          testId="sc-bulk-draft"
          label="Convert to draft"
          count={plan.draft.length}
          reading={plan.reading}
          hint="Only your own open pull requests convert to draft."
          onSelect={() => void bulk.each("draft", plan.draft)}
        />
        <ActionItem
          testId="sc-bulk-merge"
          label="Merge"
          count={merges}
          reading={plan.reading}
          hint={mergeHint}
          onSelect={() =>
            bulk.setAsk({
              kind: "merge",
              chains: plan.merge,
              blocked: plan.mergeBlocked.map((each) => each.reason),
            })
          }
        />
        <DropdownMenuSeparator />
        <ActionItem
          testId="sc-bulk-copy"
          label="Copy links"
          count={plan.links.length}
          reading={plan.reading}
          hint="None of these have a pull request yet."
          onSelect={() => void bulk.copyLinks()}
        />
        <DropdownMenuSeparator />
        <ActionItem
          testId="sc-bulk-close"
          label="Close pull requests"
          count={plan.close.length}
          reading={plan.reading}
          hint="Only your own open pull requests close from here."
          destructive
          onSelect={() => bulk.setAsk({ kind: "close", targets: plan.close })}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * "3 selected · Actions · ×". `float` hovers over a list's end with a shadow;
 * `inline` sits in a section's flow. A confirm, progress or outcome opens
 * above the pill.
 */
export function BulkBar({
  selection,
  variant,
  className,
}: {
  selection: BulkSelection;
  variant: "float" | "inline";
  className?: string;
}) {
  const { keys, clear } = selection;
  const bulk = useBulkActions(keys, selection.hold);
  if (keys.length === 0 && !selection.mode) return null;
  const busy = bulk.run !== null;
  const shadow = variant === "float" ? "shadow-lg" : "shadow-none";
  const count = keys.length;
  const panel = bulkPanel(bulk);
  return (
    <div
      data-testid="sc-bulk"
      className={cx("flex min-w-0 flex-col items-center gap-2", className)}
    >
      {panel ? <div className={cx(surface.edge, PANEL, shadow)}>{panel}</div> : null}
      <div
        role="toolbar"
        aria-label="Bulk actions"
        data-testid="sc-bulk-bar"
        className={cx(surface.edge, PILL, shadow)}
      >
        <span
          aria-live="polite"
          data-testid="sc-bulk-count"
          className="min-w-0 truncate text-xs leading-4 whitespace-nowrap text-foreground tabular-nums"
        >
          {countText(selection)}
        </span>
        <BulkMenu bulk={bulk} disabled={busy || count === 0} />
        <CompactButton
          size="sm"
          variant="ghost"
          aria-label={count === 0 ? "Stop selecting" : "Clear selection"}
          data-testid="sc-bulk-clear"
          disabled={busy}
          className={cx("w-7 shrink-0 px-0", COARSE_TARGET_CLASS, "max-md:pointer-coarse:w-11")}
          onClick={clear}
        >
          <Icon name="X" className="size-3.5" aria-hidden />
        </CompactButton>
      </div>
    </div>
  );
}
