/**
 * Selecting several Changes and acting on them at once, as Linear's lists do:
 * a checkbox in each row, shift-click for a range, and one bar that names how
 * many are selected, offers what applies to them, and clears them. The
 * Changes list and the stack's lists share the selection hook, the row
 * checkbox and the bar; `../bulk.ts` decides what each action applies to.
 */
import {
  experimental_copyToClipboard as copyToClipboard,
  experimental_Icon as Icon,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import type { ForgeAction } from "../../core/change.ts";
import type { ChangeKey } from "../../core/ids.ts";
import { sourceControlContract } from "../../contract/rpc.ts";
import {
  clickSelection,
  eachText,
  MAX_SELECTED,
  planBulk,
  pruneSelection,
  refusalText,
  runEach,
  targetLabel,
  type BulkKind,
  type BulkTarget,
} from "../bulk.ts";
import { Confirm } from "../branch-actions.tsx";
import { cx, plural } from "../format.ts";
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
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { surface } from "@bb-plugins/ui/surface";
import { ReviewHostContext, useKeyedFailure } from "./hooks.ts";
import { Chevron } from "./icons.tsx";
import { ScrollBox } from "./scroll-box.tsx";

// ── Selection ──────────────────────────────────────────────────────────

const NONE: ReadonlySet<ChangeKey> = new Set();

export type BulkSelection = {
  selected: ReadonlySet<ChangeKey>;
  /** The selected keys in list order, then any the list hides. */
  keys: readonly ChangeKey[];
  /** Selected but filtered out of the list. */
  hidden: number;
  /** Checkboxes show: something is selected, or Select is on. */
  selecting: boolean;
  /** The bar shows: while selecting, and while a confirm, run or outcome pins it. */
  open: boolean;
  /** Select mode, where a tap on a touch row checks it. */
  mode: boolean;
  /** The last check or range would have passed `MAX_SELECTED`. */
  limited: boolean;
  /** A confirm or run holds the selection: checks, Select all and clearing wait for it. */
  locked: boolean;
  setMode: (on: boolean) => void;
  /** Turns Select on with `keys` checked, as a stack's Select does with its open pull requests. */
  start: (keys: readonly ChangeKey[]) => void;
  /** A long press on a touch row: Select turns on with that row checked. */
  press: (key: ChangeKey) => void;
  hold: (on: boolean) => void;
  /** Keeps the bar while a confirm, run or outcome shows, however the selection changes. */
  pin: (on: boolean) => void;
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
 * One list's selection, in `scope` (see `useScopeRun`). `order` is the rows as the list shows them, which
 * ranges follow; `present` is every Change the list holds, filtered or not.
 * A selected key that leaves `present` is dropped for good, so it does not
 * come back checked.
 */
export function useBulkSelection(
  order: readonly ChangeKey[],
  present: ReadonlySet<ChangeKey>,
  scope: string,
): BulkSelection {
  const [state, setState] = useState(NONE);
  const [mode, setModeState] = useState(false);
  const [limited, setLimited] = useState(false);
  const [locked, setLocked] = useState(false);
  const [pinned, setPinned] = useState(false);
  // A run or outcome this scope's bar left behind brings the bar back when the list remounts.
  const active = useScopePinned(scope);
  const selected = pruneSelection(state, present);
  // Adjusts state while rendering, so the dropped key is gone before anything reads it.
  if (selected !== state) setState(selected);
  const anchor = useRef<ChangeKey | null>(null);
  const held = useRef(false);
  const live = useRef({ selected, order });
  useLayoutEffect(() => {
    live.current = { selected, order };
  });
  const check = useCallback((key: ChangeKey, shift: boolean) => {
    if (held.current) return;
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
    if (held.current) return;
    const now = live.current;
    const [next, cut] = capped(new Set([...now.selected, ...now.order]), now.order);
    setLimited(cut);
    setState(next);
  }, []);
  const hold = useCallback((on: boolean) => {
    held.current = on;
    setLocked(on);
  }, []);
  const clear = useCallback(() => {
    if (held.current) return;
    anchor.current = null;
    setLimited(false);
    setModeState(false);
    setState(NONE);
  }, []);
  const setMode = useCallback(
    (on: boolean) => {
      if (on) setModeState(true);
      else clear();
    },
    [clear],
  );
  const start = useCallback((keys: readonly ChangeKey[]) => {
    if (held.current) return;
    const [next, cut] = capped(new Set(keys), live.current.order);
    anchor.current = null;
    setLimited(cut);
    setModeState(true);
    setState(next);
  }, []);
  const press = useCallback((key: ChangeKey) => {
    if (held.current) return;
    setModeState(true);
    const now = live.current;
    if (now.selected.has(key)) return;
    const [next, cut] = capped(new Set([...now.selected, key]), now.order);
    anchor.current = key;
    setLimited(cut);
    setState(next);
  }, []);
  const { keys, hidden } = useMemo(() => {
    const shown = order.filter((key) => selected.has(key));
    const inOrder = new Set(shown);
    const rest = [...selected].filter((key) => !inOrder.has(key));
    return { keys: [...shown, ...rest], hidden: rest.length };
  }, [order, selected]);
  return {
    selected,
    keys,
    hidden,
    selecting: mode || selected.size > 0,
    open: mode || selected.size > 0 || pinned || active,
    mode,
    limited,
    locked,
    setMode,
    start,
    press,
    hold,
    pin: setPinned,
    check,
    selectAll,
    clear,
  };
}

/**
 * Keys on a focused row or its checkbox, as in Linear: X checks the row,
 * Cmd/Ctrl+A checks every row shown. Escape clears through the list's escape
 * layer.
 */
export function selectionKeys(
  event: KeyboardEvent<HTMLElement>,
  key: ChangeKey,
  selection: Pick<BulkSelection, "check" | "selectAll">,
) {
  const letter = event.key.toLowerCase();
  const command = event.metaKey || event.ctrlKey;
  if (letter === "x" && !command && !event.altKey) {
    event.preventDefault();
    selection.check(key, event.shiftKey);
  } else if (letter === "a" && command && !event.altKey) {
    event.preventDefault();
    selection.selectAll();
  }
}

/** How long a touch rests on a row before Select turns on, and how far it may drift meanwhile. */
export const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 10;

/** How long after a long press's lift its click may still arrive. */
const LIFT_CLICK_MS = 400;

/**
 * A long press on a touch row calls `onPress`, and the click its lift sends is
 * swallowed wherever it lands: once Select turns on, the row's checkbox shows
 * over its state glyph, so the lift's click may hit the checkbox, not the row.
 * Nothing on the row changes while the finger rests: no fill or mark until
 * Select turns on. A mouse or pen never presses.
 */
export function useLongPress(key: ChangeKey, onPress: (key: ChangeKey) => void) {
  const press = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null);
  /** The touch that pressed; only its lift's click is swallowed. */
  const pointer = useRef<number | null>(null);
  /** Removes the document listener that swallows the lift's click. */
  const unswallow = useRef<(() => void) | null>(null);
  const cancel = useCallback(() => {
    if (press.current) clearTimeout(press.current.timer);
    press.current = null;
  }, []);
  /** The pressing finger lifted: its click comes now or never. */
  const lifted = useCallback(
    (event: PointerEvent) => {
      if (event.pointerId !== pointer.current) return;
      cancel();
      const stop = unswallow.current;
      if (stop) setTimeout(stop, LIFT_CLICK_MS);
    },
    [cancel],
  );
  /** A scroll or the system took the touch: no click follows, so nothing is swallowed. */
  const cancelled = useCallback(
    (event: PointerEvent) => {
      if (event.pointerId !== pointer.current) return;
      cancel();
      unswallow.current?.();
    },
    [cancel],
  );
  useEffect(
    () => () => {
      cancel();
      unswallow.current?.();
    },
    [cancel],
  );
  return useMemo(
    () => ({
      onPointerDown: (event: PointerEvent) => {
        cancel();
        unswallow.current?.();
        if (event.pointerType !== "touch") return;
        const doc = event.currentTarget.ownerDocument;
        const id = event.pointerId;
        pointer.current = id;
        const timer = setTimeout(() => {
          press.current = null;
          const swallow = (click: Event) => {
            // A click that names another pointer is another gesture's.
            const from = (click as Partial<globalThis.PointerEvent>).pointerId;
            if (typeof from === "number" && from > 0 && from !== id) return;
            click.preventDefault();
            click.stopPropagation();
            stop();
          };
          const stop = () => {
            doc.removeEventListener("click", swallow, true);
            if (unswallow.current === stop) unswallow.current = null;
          };
          doc.addEventListener("click", swallow, true);
          unswallow.current = stop;
          onPress(key);
        }, LONG_PRESS_MS);
        press.current = { timer, x: event.clientX, y: event.clientY };
      },
      onPointerMove: (event: PointerEvent) => {
        const start = press.current;
        if (!start) return;
        if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > LONG_PRESS_SLOP_PX)
          cancel();
      },
      onPointerUp: lifted,
      onPointerCancel: cancelled,
      onContextMenu: (event: MouseEvent) => {
        if (unswallow.current || press.current) event.preventDefault();
      },
    }),
    [key, onPress, cancel, lifted, cancelled],
  );
}

/** The row-key handler `selectionKeys` gives a list, stable across renders. */
export function useSelectionKeys(selection: Pick<BulkSelection, "check" | "selectAll">) {
  const { check, selectAll } = selection;
  return useCallback(
    (event: KeyboardEvent<HTMLElement>, key: ChangeKey) =>
      selectionKeys(event, key, { check, selectAll }),
    [check, selectAll],
  );
}

/**
 * A row's checkbox. A shift-click extends the range from the last row
 * checked. It sits beside the row's own button, which keeps navigating. Until
 * Select is on, a touch screen's tap goes through it to the row, since it
 * shows only on hover or focus.
 */
export const RowCheck = memo(function RowCheck({
  rowKey,
  checked,
  selecting,
  label,
  onCheck,
  onKey,
  className,
}: {
  rowKey: ChangeKey;
  checked: boolean;
  selecting: boolean;
  label: string;
  onCheck: (key: ChangeKey, shift: boolean) => void;
  onKey?: (event: KeyboardEvent<HTMLElement>, key: ChangeKey) => void;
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
      onKeyDown={onKey ? (event: KeyboardEvent<HTMLElement>) => onKey(event, rowKey) : undefined}
      className={cx(!selecting && "pointer-coarse:pointer-events-none", className)}
    />
  );
});

/** A stack's pull requests still open or in draft: what its Select checks. */
export function openStackKeys(
  entries: readonly { key: ChangeKey; number: number | null; state: string }[],
): ChangeKey[] {
  return entries
    .filter((entry) => entry.number !== null && (entry.state === "open" || entry.state === "draft"))
    .map((entry) => entry.key);
}

/** A stack's selection: its branches in the order the section lists them. */
export function useStackSelection(keys: readonly ChangeKey[], scope: string): BulkSelection {
  const present = useMemo(() => new Set(keys), [keys]);
  return useBulkSelection(keys, present, scope);
}

/**
 * Select / Done in a stack's header, as a quiet text action beside its other
 * links. Select checks every pull request still open in the stack.
 */
export function SelectLink({
  selection,
  open,
  testId,
}: {
  selection: BulkSelection;
  open: readonly ChangeKey[];
  testId: string;
}) {
  return (
    <Button
      type="button"
      variant="link"
      size="sm"
      data-testid={testId}
      aria-pressed={selection.selecting}
      disabled={selection.locked}
      onClick={() => (selection.selecting ? selection.clear() : selection.start(open))}
      className={cx(
        TEXT_LINK,
        "whitespace-nowrap max-md:min-w-11 max-md:min-h-11 pointer-coarse:min-w-11 pointer-coarse:min-h-11",
        COARSE_TARGET_CLASS,
      )}
    >
      {selection.selecting ? "Done" : "Select"}
    </Button>
  );
}

// ── Runs, by scope ─────────────────────────────────────────────────────

/**
 * The window's bulk runs, by the surface that started them: the Changes list,
 * a change's rail, or its Stack tab. A run's progress and outcome live here,
 * not in the bar, so a bar that unmounts mid-run loses nothing and the next bar
 * to mount for that scope shows them. Dismiss and Clear clear a scope's
 * outcome. A scope with no run, no pending result and no outcome has no entry,
 * so the map holds only live work and a late answer for a cleared scope finds
 * nothing to land on.
 */
type ScopeRun = {
  run: Run | null;
  outcome: Outcome | null;
  id: number;
  /** Action `id` still owes its outcome, as a copy waiting on the clipboard does. */
  pending: boolean;
};

const IDLE: ScopeRun = { run: null, outcome: null, id: 0, pending: false };
const runs = new Map<string, ScopeRun>();
/** Each action, question or dismissal takes the next number; a late answer for an older one is dropped. */
let lastId = 0;
/** Whether any bulk run is writing in this window: one at a time, from any surface. */
let running = false;
/** Scopes whose mounted bar holds a question, counted per bar. */
const asking = new Map<string, number>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function updateRun(scope: string, next: Partial<ScopeRun>) {
  const entry = { ...(runs.get(scope) ?? IDLE), ...next };
  if (entry.run === null && entry.outcome === null && !entry.pending) runs.delete(scope);
  else runs.set(scope, entry);
  notify();
}

/**
 * A new action in `scope`, or a Dismiss or Clear: its old outcome goes now, and
 * so does its entry unless a run goes on or this action's result is `pending`.
 * Answers the action's number.
 */
function beginRun(scope: string, pending = false): number {
  lastId += 1;
  updateRun(scope, { outcome: null, id: lastId, pending });
  return lastId;
}

/** The scopes the registry holds an entry for; for tests. */
export const bulkRunScopes = (): string[] => [...runs.keys()];

/** Whether `id` is still `scope`'s latest action. */
const isLatest = (scope: string, id: number) => runs.get(scope)?.id === id;

function useScopeRun(scope: string): ScopeRun {
  return useSyncExternalStore(subscribe, () => runs.get(scope) ?? IDLE);
}

/** Forgets the runs and outcomes a test left behind. */
export function resetBulkRuns() {
  running = false;
  runs.clear();
  asking.clear();
  notify();
}

const useAnyRun = () => useSyncExternalStore(subscribe, () => running);

/** Runs `write` unless another bulk run is going; whether it ran. */
async function exclusive(write: () => Promise<void>): Promise<boolean> {
  if (running) return false;
  running = true;
  notify();
  try {
    await write();
  } finally {
    running = false;
    notify();
  }
  return true;
}

function holdAsk(scope: string): () => void {
  asking.set(scope, (asking.get(scope) ?? 0) + 1);
  notify();
  return () => {
    const left = (asking.get(scope) ?? 1) - 1;
    if (left > 0) asking.set(scope, left);
    else asking.delete(scope);
    notify();
  };
}

/**
 * Whether `scope` holds a question, run or outcome the reader has not
 * dismissed. A page that would otherwise stop drawing the surface, as the
 * Stack tab does when its stack folds, keeps drawing it meanwhile.
 */
export function useScopePinned(scope: string): boolean {
  return useSyncExternalStore(subscribe, () => {
    const entry = runs.get(scope);
    return asking.has(scope) || Boolean(entry && (entry.run || entry.outcome !== null));
  });
}

/** The Changes list's scope: the nav draws it, in the sidebar or a phone's drawer. */
export const CHANGES_LIST_SCOPE = "changes-list";
/**
 * The review a scope belongs to: the thread whose side panel shows it, or the
 * review page. Thread B never sees, answers or dismisses thread A's run.
 */
function useReviewOwner(): string {
  const threadId = useContext(ReviewHostContext)?.threadId;
  return threadId ? `thread:${threadId}` : "page";
}

/** A change's rail, in this review. */
export function useRailScope(key: ChangeKey): string {
  return `rail:${useReviewOwner()}:${key}`;
}

/** The Stack tab's scope for the Change it opened on, in this review. */
export function useStackOverviewScope(key: ChangeKey): string {
  return `stack-overview:${useReviewOwner()}:${key}`;
}

// ── Bar ────────────────────────────────────────────────────────────────

/** Close's question: the pull requests it closes, and the selected ones it leaves open. */
type Ask = { targets: BulkTarget[]; leftOut: string[] };

type Run = { label: string; done: number; total: number };

/** What the last action did, in a sentence or a few. */
type Outcome = string;

const ACTION: Record<BulkKind, ForgeAction> = {
  ready: { kind: "setDraft", draft: false },
  draft: { kind: "setDraft", draft: true },
  close: { kind: "close" },
};

const RUNNING: Record<BulkKind, string> = {
  ready: "Marking ready",
  draft: "Converting to draft",
  close: "Closing",
};

const sameKeys = (asked: readonly ChangeKey[], selected: ReadonlySet<ChangeKey>) =>
  asked.length === selected.size && asked.every((key) => selected.has(key));

/** What each action applies to, read while the Actions menu is open. */
function useBulkRead(keys: readonly ChangeKey[], wanted: boolean) {
  const details = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "changeDetail",
    keys: keys as ChangeKey[],
    enabled: wanted && keys.length > 0,
  });
  const plan = useMemo(() => planBulk(keys, details.data), [keys, details.data]);
  const refresh = useRpcMutation({ contract: sourceControlContract, method: "refreshChange" });
  const [retrying, setRetrying] = useState(false);
  const reading = plan.reading || retrying;
  const unread = useKeyedFailure(details, wanted ? keys.join() : null) !== null;
  const failed = !retrying && (plan.reading ? unread : plan.failed.length > 0);
  /** Reads again what failed: a pull request on GitHub, then every Change's details. */
  const retry = () => {
    setRetrying(true);
    void Promise.allSettled(plan.failed.map((key) => refresh.mutate({ key })))
      .then(details.refetch)
      .finally(() => setRetrying(false));
  };
  return { plan, reading, failed, retrying, retry };
}

/**
 * What the selection can do, and the runs that do it. Each write is pinned to
 * the head the reader saw when they chose the action; Close asks once more
 * first. The details load only while the Actions menu is open.
 */
function useBulkActions(selection: BulkSelection, scope: string) {
  const { keys, hold, pin } = selection;
  const [wanted, setWanted] = useState(false);
  const read = useBulkRead(keys, wanted);
  const forge = useRpcMutation({ contract: sourceControlContract, method: "changeForgeAction" });
  const navigate = useBbNavigate();
  const calls = useRef({ forge: forge.mutate });
  useLayoutEffect(() => {
    calls.current = { forge: forge.mutate };
  });
  // Progress and outcome live with the scope, so they outlast this bar; see `useScopeRun`.
  const { run, outcome: stored } = useScopeRun(scope);
  const [ask, setAskState] = useState<Ask | null>(null);
  /** Why an open question went away. It belongs to the question, so it stays with this bar. */
  const [note, setNote] = useState<Outcome | null>(null);
  const outcome = note ?? stored;
  /** The selection a question was asked about; it stands only while the selection matches. */
  const [askedKeys, setAskedKeys] = useState<readonly ChangeKey[] | null>(null);
  const liveKeys = useRef(keys);
  useLayoutEffect(() => {
    liveKeys.current = keys;
  });
  const begin = useCallback(
    (pending = false) => {
      setNote(null);
      return beginRun(scope, pending);
    },
    [scope],
  );
  const dismiss = useCallback(() => {
    begin();
  }, [begin]);
  const setAsk = useCallback(
    (next: Ask | null) => {
      begin();
      setAskState(next);
      setAskedKeys(next ? liveKeys.current : null);
    },
    [begin],
  );
  // A refresh that adds or drops a selected Change cancels the question: its answer was about
  // another list. Adjusted while rendering, so the stale question never paints.
  if (ask && askedKeys && !sameKeys(askedKeys, selection.selected)) {
    setAskState(null);
    setAskedKeys(null);
    setNote("The selection changed, so nothing was written. Choose the action again.");
  }
  const anyRun = useAnyRun();
  const busy = ask !== null || run !== null;
  useLayoutEffect(() => hold(busy), [hold, busy]);
  useLayoutEffect(() => pin(busy || outcome !== null), [pin, busy, outcome]);
  useEffect(
    () => () => {
      hold(false);
      pin(false);
    },
    [hold, pin],
  );

  // Runs are exclusive and the menu is shut while one goes, so their outcomes need no order check.
  const each = useCallback(
    (kind: BulkKind, targets: readonly BulkTarget[]) => {
      void exclusive(async () => {
        setAsk(null);
        updateRun(scope, { run: { label: RUNNING[kind], done: 0, total: targets.length } });
        try {
          const result = await runEach(
            targets,
            async (target) =>
              refusalText(
                await calls.current.forge({
                  key: target.key,
                  action: ACTION[kind],
                  expected: { number: target.number, head: target.head },
                }),
              ),
            (done) =>
              updateRun(scope, { run: { label: RUNNING[kind], done, total: targets.length } }),
          );
          updateRun(scope, { outcome: eachText(kind, result) });
        } finally {
          updateRun(scope, { run: null });
        }
      });
    },
    [setAsk, scope],
  );

  const openLinks = useCallback(
    (links: readonly { url: string }[]) => {
      begin();
      for (const link of links) navigate.openUrl(link.url);
    },
    [navigate, begin],
  );

  const copyLinks = useCallback(
    (links: readonly { url: string }[]) => {
      const text = links.map((link) => link.url).join("\n");
      // The old outcome goes now, so a copy still pending never reads as the last one's success.
      const id = begin(true);
      // bb answers false for a write it could not make; a throw means the same.
      void Promise.resolve()
        .then(() => copyToClipboard({ text }))
        .catch(() => false)
        .then((copied) => {
          // A later action, a later copy, or a Dismiss or Clear (which drops the entry) owns
          // the outcome now.
          if (isLatest(scope, id))
            updateRun(scope, {
              pending: false,
              outcome: copied
                ? `Copied ${plural(links.length, "link")}.`
                : "Couldn't copy the links.",
            });
          return undefined;
        });
    },
    [begin, scope],
  );

  return {
    ...read,
    run,
    outcome,
    /** A question or its cancel note shows: both live only in this bar. */
    local: ask !== null || note !== null,
    dismiss,
    ask,
    setAsk,
    anyRun,
    want: setWanted,
    each,
    openLinks,
    copyLinks,
  };
}

/**
 * One menu entry: its label, and how many selected pull requests it applies to. Until every
 * selected Change is read it counts none and runs on none.
 */
function ActionItem({
  bulk: { reading, failed },
  label,
  count,
  hint,
  disabled = count === 0,
  destructive = false,
  onSelect,
  testId,
}: {
  bulk: BulkActions;
  label: string;
  count: number;
  hint?: string;
  disabled?: boolean;
  destructive?: boolean;
  onSelect: () => void;
  testId: string;
}) {
  return (
    <DropdownMenuItem
      data-testid={testId}
      variant={destructive ? "destructive" : "default"}
      disabled={reading || disabled}
      title={
        reading
          ? failed
            ? undefined
            : "Still reading the selected changes"
          : disabled
            ? hint
            : undefined
      }
      onSelect={onSelect}
      className="min-w-0 gap-3"
    >
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
        {!reading ? count : failed ? null : <Skeleton className="h-3 w-4" />}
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

/** A list of pull requests or reasons inside a confirm, one per line. */
function Lines({ items, testId }: { items: readonly string[]; testId: string }) {
  return (
    <div className="min-w-0 basis-full">
      <ScrollBox className="max-h-32">
        <ul data-testid={testId} className="m-0 flex flex-col gap-0.5 ps-4 text-xs">
          {items.map((item) => (
            <li key={item} className="min-w-0 break-words">
              {item}
            </li>
          ))}
        </ul>
      </ScrollBox>
    </div>
  );
}

function Progress({ text }: { text: string }) {
  return (
    <p className="m-0 flex items-center gap-2 text-muted-foreground" aria-live="polite">
      <Pending pending />
      <span className="min-w-0 truncate tabular-nums">{text}</span>
    </p>
  );
}

/** Close's question, naming each pull request it closes. */
const ANOTHER_RUN = "Another bulk action is still writing. Wait for it to finish.";

function askPanel(bulk: BulkActions, ask: Ask): ReactNode {
  return (
    <Confirm
      tone="destructive"
      prompt={`Close ${plural(ask.targets.length, "pull request")} without merging? Each can be reopened on GitHub.`}
      label={`Close ${ask.targets.length}`}
      pending={false}
      blocked={bulk.anyRun ? ANOTHER_RUN : null}
      onConfirm={() => bulk.each("close", ask.targets)}
      onCancel={() => bulk.setAsk(null)}
    >
      <Lines items={ask.targets.map(targetLabel)} testId="sc-bulk-close-targets" />
      {ask.leftOut.length > 0 ? (
        <p className="m-0 basis-full text-xs text-muted-foreground">
          Left open: {ask.leftOut.join(", ")}.
        </p>
      ) : null}
    </Confirm>
  );
}

/** What opens above the pill: a question, a run's progress, or its outcome. */
function bulkPanel(bulk: BulkActions): ReactNode {
  const { ask, run, outcome } = bulk;
  if (run)
    return <Progress text={`${run.label} ${Math.min(run.done + 1, run.total)} of ${run.total}…`} />;
  if (ask) return askPanel(bulk, ask);
  if (!outcome) return null;
  return (
    <div className="flex min-w-0 items-start gap-2">
      {/* Twenty refusals run long: the outcome scrolls in its own region so the bar stays in reach. */}
      <div className="min-w-0 flex-1">
        <ScrollBox className="max-h-32" testId="sc-bulk-outcome-scroll">
          <output
            data-testid="sc-bulk-outcome"
            className="block min-w-0 break-words text-foreground"
          >
            {outcome}
          </output>
        </ScrollBox>
      </div>
      <CompactButton
        size="sm"
        variant="ghost"
        aria-label="Dismiss"
        className={cx("size-6 shrink-0 px-0", COARSE_TARGET_CLASS)}
        onClick={() => bulk.dismiss()}
      >
        <Icon name="X" className="size-3.5" aria-hidden />
      </CompactButton>
    </div>
  );
}

/** Actions: each action with how many selected Changes it applies to. */
function BulkMenu({
  bulk,
  keys,
  disabled,
}: {
  bulk: BulkActions;
  keys: readonly ChangeKey[];
  disabled: boolean;
}) {
  const { plan } = bulk;
  return (
    <DropdownMenu onOpenChange={bulk.want}>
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
        {bulk.failed || bulk.retrying ? (
          <>
            <DropdownMenuItem
              data-testid="sc-bulk-retry"
              disabled={bulk.retrying}
              onSelect={(event) => {
                event.preventDefault();
                bulk.retry();
              }}
            >
              <span className="min-w-0 truncate">
                {bulk.retrying ? "Retrying…" : "Couldn't read every change. Retry"}
              </span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        ) : null}
        <ActionItem
          bulk={bulk}
          testId="sc-bulk-ready"
          label="Mark ready for review"
          count={plan.ready.length}
          hint="None of these are drafts you can mark ready."
          onSelect={() => bulk.each("ready", plan.ready)}
        />
        <ActionItem
          bulk={bulk}
          testId="sc-bulk-draft"
          label="Convert to draft"
          count={plan.draft.length}
          hint="Only your own open pull requests convert to draft."
          onSelect={() => bulk.each("draft", plan.draft)}
        />
        <DropdownMenuSeparator />
        <ActionItem
          bulk={bulk}
          testId="sc-bulk-open"
          label="Open on GitHub"
          count={plan.links.length}
          // In a web browser bb opens a link with window.open, and one click opens one tab.
          disabled={keys.length !== 1 || plan.links.length !== 1}
          hint={
            keys.length > 1
              ? "A browser opens one tab per click. Copy the links to open several."
              : "This one has no pull request yet."
          }
          onSelect={() => bulk.openLinks(plan.links.slice(0, 1))}
        />
        <ActionItem
          bulk={bulk}
          testId="sc-bulk-copy"
          label="Copy links"
          count={plan.links.length}
          hint="None of these have a pull request yet."
          onSelect={() => bulk.copyLinks(plan.links)}
        />
        <DropdownMenuSeparator />
        <ActionItem
          bulk={bulk}
          testId="sc-bulk-close"
          label="Close pull requests"
          count={plan.close.length}
          hint="Only your own open pull requests close from here."
          destructive
          onSelect={() => bulk.setAsk({ targets: plan.close, leftOut: plan.closeLeftOut })}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * "3 selected · Actions · ×". `float` hovers over a list's end with a shadow;
 * `inline` sits in a section's flow. A confirm, progress or outcome opens
 * above the pill, and the bar stays while one shows, whatever the selection
 * does meanwhile.
 */
export function BulkBar({
  selection,
  variant,
  scope,
  className,
}: {
  selection: BulkSelection;
  variant: "float" | "inline";
  /** The surface's scope: its runs and outcomes outlast the bar there; see `useScopeRun`. */
  scope: string;
  className?: string;
}) {
  const bulk = useBulkActions(selection, scope);
  const { local } = bulk;
  useEffect(() => (local ? holdAsk(scope) : undefined), [scope, local]);
  const working = bulk.run !== null || bulk.ask !== null;
  const shadow = variant === "float" ? "shadow-lg" : "shadow-none";
  const count = selection.keys.length;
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
        <BulkMenu
          bulk={bulk}
          keys={selection.keys}
          disabled={working || bulk.anyRun || count === 0}
        />
        <CompactButton
          size="sm"
          variant="ghost"
          aria-label={count === 0 ? "Stop selecting" : "Clear selection"}
          data-testid="sc-bulk-clear"
          disabled={working}
          className={cx("w-7 shrink-0 px-0", COARSE_TARGET_CLASS, "max-md:pointer-coarse:w-11")}
          onClick={() => {
            bulk.dismiss();
            selection.clear();
          }}
        >
          <Icon name="X" className="size-3.5" aria-hidden />
        </CompactButton>
      </div>
    </div>
  );
}
