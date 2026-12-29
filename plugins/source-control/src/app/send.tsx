/**
 * Sending (board A4): the review page's destination toggle and Send button
 * with its tray, the sent batch's pill and the rail's banner, and the
 * compact line the thread tab's and the chat's cards show after "Fix N
 * selected". The tray is a view of the Change's one shared review entry: the
 * items checked anywhere and the pending drafts.
 *
 * A send mints its batch id once; Retry sends a queued or failed batch again
 * under its own id, so nothing is ever sent twice. Nothing retries by itself.
 */
import {
  ThreadTitle,
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import {
  memo,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { describeProblem } from "../core/change.ts";
import type { ChangeKey } from "../core/ids.ts";
import type {
  AgentTarget,
  BatchTarget,
  BatchView,
  ChangeReview,
  Destination,
  Draft,
  ReviewItem,
} from "../core/items.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { cx, plural } from "./format.ts";
import { useChangeReview, useReviewActions, useSend, type SendActions } from "./review-data.ts";
import {
  batchLabel,
  batchThread,
  draftSpot,
  itemTitle,
  latestBatch,
  placeLabel,
  sendableDrafts,
  type StableReview,
} from "./review-model.ts";
import { PriorityChip, RunGlyph } from "./review-ui.tsx";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { Alert } from "@bb-plugins/ui/alert";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { FieldError } from "@bb-plugins/ui/field";
import { Item } from "@bb-plugins/ui/item";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Badge } from "@bb-plugins/ui/badge";
import { Popover, PopoverContent, PopoverTrigger } from "@bb-plugins/ui/popover";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import {
  COARSE_ROW_CLASS,
  COARSE_TARGET_CLASS,
  Hint,
  INLINE_HIT_CLASS,
  ReasonHint,
  REVIEW_TARGET,
  SECTION_LABEL_CLASS,
  TEXT_LINK,
} from "./ui.tsx";
import { BotIcon, Chevron, GitHubMark } from "./page/icons.tsx";
import { FocusContext, type Spot } from "./page/review-focus.ts";
import { ReviewHostContext } from "./page/hooks.ts";

/** The review's send actions keep the theme's accent, not the default foreground fill. */
const PRIMARY =
  "bg-(--primary) px-3 font-semibold text-primary-foreground enabled:hover:bg-(--primary) enabled:hover:opacity-90";

type BatchGlyphKind = "running" | "failed" | "done" | "verify" | "stopped";
type BatchActionKind = "view" | "retry" | "stop" | "open-thread" | null;

type BatchPresentation = {
  failed: boolean;
  glyph: BatchGlyphKind;
  bannerCheck: boolean;
  bannerOneLine: boolean;
  hint: string | null;
  pillAction: BatchActionKind;
  bannerAction: BatchActionKind;
  lineAction: BatchActionKind;
  bannerText: (thread: ReactNode) => ReactNode;
};

/** View-model for a batch's 7 phases across BatchPill, BatchBanner, and BatchLine. */
function describeBatch(batch: BatchView): BatchPresentation {
  const count = batch.itemIds.length + batch.draftIds.length;
  switch (batch.phase) {
    case "sending":
      return {
        failed: false,
        glyph: "running",
        bannerCheck: false,
        bannerOneLine: true,
        hint: null,
        pillAction: "open-thread",
        bannerAction: null,
        lineAction: "open-thread",
        bannerText: (thread) => (
          <>
            Sending {count} to {thread}…
          </>
        ),
      };
    case "fixing":
      return {
        failed: false,
        glyph: "running",
        bannerCheck: true,
        bannerOneLine: true,
        hint: null,
        pillAction: "open-thread",
        bannerAction: "stop",
        lineAction: "stop",
        bannerText: (thread) => (
          <>
            Sent {count} to {thread}
          </>
        ),
      };
    case "verify":
      return {
        failed: false,
        glyph: "verify",
        bannerCheck: false,
        bannerOneLine: false,
        hint: null,
        pillAction: "open-thread",
        bannerAction: "open-thread",
        lineAction: "open-thread",
        bannerText: () => (
          <>The agent made a new commit. Verify the {plural(count, "fix", "fixes")}.</>
        ),
      };
    case "stopped":
      return {
        failed: false,
        glyph: "stopped",
        bannerCheck: false,
        bannerOneLine: false,
        hint: null,
        pillAction: "open-thread",
        bannerAction: "open-thread",
        lineAction: "open-thread",
        bannerText: () =>
          batch.agent === "idle" ? (
            <>The agent replied without a new commit.</>
          ) : (
            <>The agent stopped without a new commit.</>
          ),
      };
    case "posted":
      return {
        failed: false,
        glyph: "done",
        bannerCheck: true,
        bannerOneLine: false,
        hint: null,
        pillAction: "view",
        bannerAction: "view",
        lineAction: "open-thread",
        bannerText: () => <>Posted {plural(count, "comment")} to GitHub</>,
      };
    case "queued":
    case "failed": {
      const text = problemText(batch);
      return {
        failed: true,
        glyph: batch.phase === "queued" ? "running" : "failed",
        bannerCheck: false,
        bannerOneLine: false,
        hint: text,
        pillAction: "retry",
        bannerAction: "retry",
        lineAction: "retry",
        bannerText: () => <>{text}</>,
      };
    }
  }
}

/** A sent batch's mark: the dashed ring while it is under way, never a "done" tick for an agent. */
function PhaseGlyph({ glyph }: { glyph: BatchGlyphKind }) {
  if (glyph === "running" || glyph === "failed" || glyph === "done")
    return <RunGlyph state={glyph} />;
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden className="shrink-0">
      <circle
        cx="6"
        cy="6"
        r="4.4"
        fill="none"
        stroke={glyph === "verify" ? "var(--primary)" : "var(--tertiary-foreground)"}
        strokeWidth="1.4"
      />
    </svg>
  );
}

/** The thread's title, or "the agent thread" while bb's thread list does not have it. */
export function ThreadName({
  threadId,
  title,
}: {
  threadId: string | null;
  title?: string | null;
}) {
  if (title) return <>{title}</>;
  if (!threadId) return <>a new agent thread</>;
  return (
    // bb renders the title as `whitespace-pre truncate` segments meant for a flex row:
    // an inline flex box lets them shrink to the line instead of overflowing it. The
    // mention-pill rule mirrors bb's own `.bb-thread-title .prompt-mention-pill`.
    <span className="inline-flex max-w-full min-w-0 items-baseline overflow-hidden empty:before:content-['the_agent_thread'] [&_.prompt-mention-pill]:min-w-10 [&_.prompt-mention-pill]:flex-[1_1_0%] [&_.prompt-mention-pill]:max-w-max">
      <ThreadTitle threadId={threadId} />
    </span>
  );
}

// ── Batch outcome: pill, banner, compact line ─────────────────────────

type BatchCommands = {
  retry(): void;
  stop(): void;
  openThread: (() => void) | null;
  busy: boolean;
  error: string | null;
};

type BatchCommandState = {
  busy: boolean;
  error: string | null;
};

const IDLE_BATCH_COMMAND: BatchCommandState = { busy: false, error: null };
const batchCommandStates = new Map<string, BatchCommandState>();
const batchCommandListeners = new Map<string, Set<() => void>>();
const batchInFlight = new Set<string>();

function subscribeBatchCommand(id: string | null, listener: () => void): () => void {
  if (!id) return () => {};
  let set = batchCommandListeners.get(id);
  if (!set) {
    set = new Set();
    batchCommandListeners.set(id, set);
  }
  set.add(listener);
  return () => {
    const current = batchCommandListeners.get(id);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) batchCommandListeners.delete(id);
  };
}

function getBatchCommandState(id: string | null): BatchCommandState {
  if (!id) return IDLE_BATCH_COMMAND;
  return batchCommandStates.get(id) ?? IDLE_BATCH_COMMAND;
}

function setBatchCommandState(id: string, state: BatchCommandState | null) {
  if (state === null) batchCommandStates.delete(id);
  else batchCommandStates.set(id, state);
  const listeners = batchCommandListeners.get(id);
  if (listeners) {
    for (const listener of listeners) listener();
  }
}

async function runBatchCommand(id: string, work: () => Promise<string | null>) {
  if (batchInFlight.has(id)) return;
  batchInFlight.add(id);
  setBatchCommandState(id, { busy: true, error: null });
  let text: string | null;
  try {
    text = await work();
  } catch (reason) {
    text = reason instanceof Error ? reason.message : "The request failed.";
  } finally {
    batchInFlight.delete(id);
  }
  setBatchCommandState(id, text ? { busy: false, error: text } : null);
}

/** For tests: forget every in-flight or failed batch command state in this window. */
export function resetBatchCommands() {
  const ids = new Set([...batchCommandStates.keys(), ...batchCommandListeners.keys()]);
  batchCommandStates.clear();
  batchInFlight.clear();
  for (const id of ids) {
    const listeners = batchCommandListeners.get(id);
    if (listeners) {
      for (const listener of listeners) listener();
    }
  }
}

/** Retry, Stop and Open thread for one batch, shared across pill, banner and card line. */
function useBatchCommands(send: SendActions, batch: BatchView | null): BatchCommands {
  const navigate = useBbNavigate();
  const batchId = batch?.id ?? null;
  const subscribe = useCallback(
    (listener: () => void) => subscribeBatchCommand(batchId, listener),
    [batchId],
  );
  const getSnapshot = useCallback(() => getBatchCommandState(batchId), [batchId]);
  const state = useSyncExternalStore(subscribe, getSnapshot, () => IDLE_BATCH_COMMAND);
  const thread = batch ? batchThread(batch) : null;
  return useMemo(
    () => ({
      retry: () => {
        if (batch) void runBatchCommand(batch.id, async () => (await send.retry(batch), null));
      },
      stop: () => {
        if (batch)
          void runBatchCommand(batch.id, async () => {
            const result = await send.stop(batch.id);
            return result.ok ? null : result.message;
          });
      },
      openThread: thread ? () => navigate.toThread(thread, { split: true }) : null,
      busy: state.busy,
      error: state.error,
    }),
    [batch, send, thread, navigate, state.busy, state.error],
  );
}

function problemText(batch: BatchView): string {
  // A failed send carries bb's answer; describeProblem would call it a failed read.
  return batch.problem
    ? batch.problem.kind === "failed"
      ? `Couldn't send. ${batch.problem.detail}`
      : describeProblem(batch.problem)
    : batch.phase === "queued"
      ? "Waiting for its destination to answer."
      : "It was not sent.";
}

function BatchAction({
  kind,
  batch,
  commands,
  appearance,
  hideOpenThread = false,
}: {
  kind: BatchActionKind;
  batch: BatchView;
  commands: BatchCommands;
  appearance: "link" | "outline";
  hideOpenThread?: boolean;
}) {
  if (kind === "view") {
    if (!batch.url) return null;
    return (
      <Button
        variant={appearance}
        size="sm"
        className={
          appearance === "link"
            ? cx(TEXT_LINK, "relative", INLINE_HIT_CLASS)
            : cx("h-7 shrink-0", COARSE_TARGET_CLASS)
        }
        asChild
      >
        <a href={batch.url} target="_blank" rel="noreferrer">
          View
        </a>
      </Button>
    );
  }
  if (kind === "retry") {
    return appearance === "link" ? (
      <Button
        variant="link"
        size="sm"
        className={cx(TEXT_LINK, "relative", INLINE_HIT_CLASS)}
        disabled={commands.busy}
        onClick={commands.retry}
        data-testid="sc-batch-retry"
      >
        Retry
      </Button>
    ) : (
      <CompactButton
        variant="outline"
        size="sm"
        className={cx("shrink-0", COARSE_TARGET_CLASS)}
        disabled={commands.busy}
        onClick={commands.retry}
        data-testid="sc-batch-retry"
      >
        Retry
      </CompactButton>
    );
  }
  if (kind === "stop") {
    const label = commands.busy ? "Stopping…" : "Stop agent";
    return appearance === "link" ? (
      <Button
        variant="link"
        size="sm"
        className={cx(TEXT_LINK, "relative", INLINE_HIT_CLASS)}
        disabled={commands.busy}
        onClick={commands.stop}
      >
        {label}
      </Button>
    ) : (
      <CompactButton
        variant="outline"
        size="sm"
        className={cx("shrink-0", COARSE_TARGET_CLASS)}
        disabled={commands.busy}
        onClick={commands.stop}
        data-testid="sc-batch-stop"
      >
        {label}
      </CompactButton>
    );
  }
  if (kind === "open-thread" && !hideOpenThread && commands.openThread) {
    return appearance === "link" ? (
      <Button
        variant="link"
        size="sm"
        className={cx(TEXT_LINK, "relative", INLINE_HIT_CLASS)}
        onClick={commands.openThread}
      >
        Open thread
      </Button>
    ) : (
      <CompactButton
        variant="outline"
        size="sm"
        className={cx("shrink-0", COARSE_TARGET_CLASS)}
        onClick={commands.openThread}
      >
        Open thread
      </CompactButton>
    );
  }
  return null;
}

/** The header's pill once a batch is sent (board A4): "Agent working on 2 · Open thread". */
function BatchPill({ batch, commands }: { batch: BatchView; commands: BatchCommands }) {
  const view = describeBatch(batch);
  return (
    <Badge
      variant="outline"
      className="h-6 min-w-0 gap-2 px-3"
      data-testid="sc-batch-pill"
      data-phase={batch.phase}
    >
      <PhaseGlyph glyph={view.glyph} />
      <Hint label={view.hint}>
        <span className="min-w-0 truncate text-xs leading-4 font-semibold text-foreground">
          {batchLabel(batch)}
        </span>
      </Hint>
      <BatchAction kind={view.pillAction} batch={batch} commands={commands} appearance="link" />
    </Badge>
  );
}

function SentCheck() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden className="shrink-0">
      <circle cx="7" cy="7" r="6" fill="var(--success)" />
      <path
        d="M4.2 7.2L6.2 9.1L9.8 5.2"
        fill="none"
        stroke="var(--background)"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** The batch above the rail's Review section (board A4's confirmation). */
export const BatchBanner = memo(function BatchBanner({
  changeKey,
  batch,
}: {
  changeKey: ChangeKey;
  batch: BatchView;
}) {
  const send = useSend(changeKey);
  const commands = useBatchCommands(send, batch);
  const view = describeBatch(batch);
  const thread = <ThreadName threadId={batchThread(batch)} />;
  return (
    <Alert
      role="none"
      className="flex min-w-0 flex-col gap-1"
      data-testid="sc-batch-banner"
      data-phase={batch.phase}
    >
      <div className="flex min-w-0 items-center gap-2">
        {view.bannerCheck ? <SentCheck /> : <PhaseGlyph glyph={view.glyph} />}
        <span
          className={cx(
            "min-w-0 flex-1 text-[13px] leading-5",
            // "Sent N to <thread>" stays on one line; the thread title truncates.
            view.bannerOneLine ? "flex items-baseline whitespace-pre" : "[overflow-wrap:anywhere]",
            view.failed ? "text-warning" : "text-foreground",
          )}
        >
          {view.bannerText(thread)}
        </span>
        <BatchAction
          kind={view.bannerAction}
          batch={batch}
          commands={commands}
          appearance="outline"
        />
      </div>
      {commands.error ? <FieldError>{commands.error}</FieldError> : null}
    </Alert>
  );
});

/** A card's compact report on its last batch: mark, label, then Retry, Stop or Open thread. */
export function BatchLine({
  changeKey,
  batch,
  here,
}: {
  changeKey: ChangeKey;
  batch: BatchView;
  /** The card is in the batch's own thread: no Open thread. */
  here: boolean;
}) {
  const send = useSend(changeKey);
  const commands = useBatchCommands(send, batch);
  const view = describeBatch(batch);
  return (
    <span
      className="flex min-w-0 items-center gap-2"
      data-testid="sc-batch-line"
      data-phase={batch.phase}
    >
      <PhaseGlyph glyph={view.glyph} />
      <Hint label={view.hint}>
        <span className="min-w-0 truncate text-xs leading-4 font-semibold text-foreground">
          {batchLabel(batch)}
        </span>
      </Hint>
      <BatchAction
        kind={view.lineAction}
        batch={batch}
        commands={commands}
        appearance="link"
        hideOpenThread={here}
      />
      {commands.error ? (
        <span role="alert" className="min-w-0 truncate text-xs leading-4 text-warning">
          {commands.error}
        </span>
      ) : null}
    </span>
  );
}

// ── Fix N selected (thread tab and chat cards) ────────────────────────

export type FixSelected = {
  count: number;
  fix(): void;
  pending: boolean;
  error: string | null;
  dismissError(): void;
};

/** The checked items, not already being fixed, sent to `threadId` as one agent batch. */
export function useFixSelected(
  changeKey: ChangeKey,
  stable: StableReview,
  head: string | null,
  threadId: string,
): FixSelected {
  const send = useSend(changeKey);
  const scope = `${changeKey}\0${threadId}`;
  const [errorState, setErrorState] = useState<{ scope: string; text: string } | null>(null);
  const fixingRef = useRef(false);
  const ids = useMemo(
    () =>
      stable.items
        .filter((item) => stable.selected.has(item.id) && !stable.fixing.has(item.id))
        .map((item) => item.id),
    [stable.items, stable.selected, stable.fixing],
  );
  if (errorState !== null && (errorState.scope !== scope || ids.length === 0)) {
    setErrorState(null);
  }
  const dismissError = useCallback(() => setErrorState(null), []);
  const fix = useCallback(() => {
    if (ids.length === 0 || !head || fixingRef.current) return;
    fixingRef.current = true;
    setErrorState(null);
    send
      .send({
        head,
        itemIds: ids,
        draftIds: [],
        destination: "agent",
        target: { kind: "thread", threadId },
      })
      .catch((reason: unknown) =>
        setErrorState({
          scope,
          text: reason instanceof Error ? reason.message : "Couldn't send.",
        }),
      )
      .finally(() => {
        fixingRef.current = false;
      });
  }, [ids, head, send, threadId, scope]);
  const error = ids.length > 0 && errorState?.scope === scope ? errorState.text : null;
  return {
    count: ids.length,
    pending: send.pending,
    error,
    fix,
    dismissError,
  };
}

// ── The review page's controls and tray ───────────────────────────────

/** Why GitHub can't take this review, or null when it can. `forge` is GitHub's read of the Change, once in. */
export function githubBlocked(
  key: ChangeKey,
  number: number | null,
  forge: ChangeReview["forge"] | undefined,
): string | null {
  if (!forge) return READING_PR;
  if (number === null) {
    if (forge.at !== null || !key.startsWith("gh:"))
      return "This change has no pull request on GitHub yet.";
    return forge.problem
      ? `Couldn't read the pull request. ${describeProblem(forge.problem)}`
      : READING_PR;
  }
  if (forge.problem?.kind === "no-site") return describeProblem(forge.problem);
  return null;
}
const READING_PR = "Reading the pull request";

const SEGMENT = "min-w-0 rounded-sm whitespace-nowrap data-[state=on]:font-semibold";
/**
 * Desktop's tab row, or the floating review bar, whose controls a finger gets 44px of under any
 * coarse pointer: the bar shows by its container's width, so a tablet's narrow panel has it too.
 */
const SEGMENT_SIZE = {
  row: `h-6 px-3 text-xs leading-4 ${COARSE_TARGET_CLASS} max-md:pointer-coarse:min-w-11 max-md:pointer-coarse:px-3.5`,
  bar: "h-7 px-2.5 text-[13px] leading-5 pointer-coarse:size-11 pointer-coarse:px-0",
} as const;
type ControlSize = keyof typeof SEGMENT_SIZE;

/** Where the review goes: the agent, or GitHub when the Change has a pull request there. */
function DestinationToggle({
  destination,
  blocked,
  size,
  onChange,
}: {
  /** Null until the saved choice is known. */
  destination: Destination | null;
  blocked: string | null;
  size: ControlSize;
  onChange: (destination: Destination) => void;
}) {
  const segment = cx(SEGMENT, SEGMENT_SIZE[size]);
  return (
    <ToggleGroup
      type="single"
      aria-label="Review goes to"
      value={destination ?? ""}
      disabled={destination === null}
      // A single group reports "" when its pressed item is pressed again: one destination stays chosen.
      onValueChange={(next) => {
        if (next) onChange(next as Destination);
      }}
      className={cx(
        "shrink-0 gap-0 rounded-md bg-surface-raised",
        size === "bar" ? "p-0.5" : "p-1",
      )}
    >
      <ToggleGroupItem
        value="agent"
        aria-label="Agent"
        data-testid="sc-destination-agent"
        className={segment}
      >
        {size === "bar" ? (
          <span aria-hidden className="hidden pointer-coarse:inline-flex">
            <BotIcon />
          </span>
        ) : null}
        <span className={size === "bar" ? "pointer-coarse:sr-only" : undefined}>Agent</span>
      </ToggleGroupItem>
      <ReasonHint reason={blocked}>
        <ToggleGroupItem
          value="github"
          aria-label="GitHub"
          disabled={blocked !== null}
          data-testid="sc-destination-github"
          className={segment}
        >
          {size === "bar" ? (
            <span aria-hidden className="hidden pointer-coarse:inline-flex">
              <GitHubMark />
            </span>
          ) : null}
          <span className={size === "bar" ? "pointer-coarse:sr-only" : undefined}>GitHub</span>
        </ToggleGroupItem>
      </ReasonHint>
    </ToggleGroup>
  );
}

/** A tray row's text: a button that shows its spot on the diff, or plain text off the review page. */
function TrayPick({
  spot,
  onReveal,
  className,
  children,
}: {
  spot: Spot;
  onReveal: ((spot: Spot) => void) | null;
  className: string;
  children: ReactNode;
}) {
  if (!onReveal) return <span className={className}>{children}</span>;
  return (
    <button
      type="button"
      data-testid="sc-tray-reveal"
      onClick={() => onReveal(spot)}
      className={cx(
        className,
        "group/pick cursor-pointer rounded-sm border-0 bg-transparent p-0 text-start max-md:min-h-11 pointer-coarse:min-h-11",
      )}
    >
      {children}
    </button>
  );
}

const TrayItem = memo(function TrayItem({
  item,
  onRemove,
  onReveal,
}: {
  item: ReviewItem;
  onRemove: (id: string) => void;
  onReveal: ((spot: Spot) => void) | null;
}) {
  const title = itemTitle(item);
  return (
    <Item
      asChild
      size="row"
      className={cx("min-h-8 min-w-0 shrink-0", COARSE_ROW_CLASS)}
      data-testid="sc-tray-item"
      data-item={item.id}
    >
      <li>
        {item.priority !== null ? <PriorityChip priority={item.priority} /> : null}
        <TrayPick
          spot={item}
          onReveal={onReveal}
          className={cx("flex min-w-0 flex-1 items-center gap-2", COARSE_ROW_CLASS)}
        >
          <span
            className="min-w-0 flex-1 truncate text-[13px] leading-5 text-foreground group-hover/pick:underline"
            title={title}
          >
            {title}
          </span>
          <span
            title={placeLabel(item.anchor)}
            className="max-w-1/2 min-w-0 truncate text-xs leading-4 text-(--tertiary-foreground)"
          >
            {placeLabel(item.anchor)}
          </span>
        </TrayPick>
        <Button
          variant="link"
          size="sm"
          className={cx(TEXT_LINK, REVIEW_TARGET, "max-md:px-2 pointer-coarse:px-2")}
          onClick={() => onRemove(item.id)}
        >
          Remove
        </Button>
      </li>
    </Item>
  );
});

const TrayDraft = memo(function TrayDraft({
  draft,
  on,
  spot,
  onRemove,
  onReveal,
}: {
  draft: Draft;
  /** What it answers, or where it sits. */
  on: string;
  spot: Spot;
  onRemove: (id: string) => void;
  onReveal: ((spot: Spot) => void) | null;
}) {
  return (
    <Item
      asChild
      size="row"
      className={cx("min-w-0 shrink-0", COARSE_ROW_CLASS)}
      data-testid="sc-tray-draft"
      data-draft={draft.id}
    >
      <li>
        <TrayPick
          spot={spot}
          onReveal={onReveal}
          className="flex min-w-0 flex-1 flex-col justify-center gap-1"
        >
          <span
            title={draft.body}
            className="truncate text-[13px] leading-5 text-foreground group-hover/pick:underline"
          >
            {draft.body}
          </span>
          <span className="truncate text-xs leading-4 text-(--tertiary-foreground)" title={on}>
            {on}
          </span>
        </TrayPick>
        <Button
          variant="link"
          size="sm"
          className={cx(TEXT_LINK, REVIEW_TARGET, "leading-5 max-md:px-2 pointer-coarse:px-2")}
          onClick={() => onRemove(draft.id)}
        >
          Remove
        </Button>
      </li>
    </Item>
  );
});

function TargetPicker({
  targets,
  target,
  error,
  onPick,
  onRetry,
}: {
  targets: readonly AgentTarget[] | undefined;
  target: BatchTarget | null;
  error: string | null;
  onPick: (target: BatchTarget) => void;
  onRetry: () => void;
}) {
  return (
    <div
      className="min-h-0 overflow-y-auto overscroll-contain p-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      data-testid="sc-tray-targets"
    >
      {targets === undefined ? (
        error ? (
          <div className={cx("flex items-center gap-2 px-2", COARSE_ROW_CLASS)}>
            <p className="m-0 min-w-0 flex-1 text-xs leading-4 text-muted-foreground [overflow-wrap:anywhere]">
              Couldn't list threads. {error}
            </p>
            <Button
              variant="link"
              size="sm"
              className={cx(TEXT_LINK, REVIEW_TARGET, "max-md:px-2 pointer-coarse:px-2")}
              onClick={onRetry}
            >
              Try again
            </Button>
          </div>
        ) : (
          <div
            aria-busy="true"
            aria-label="Listing threads"
            className="flex flex-col gap-2 px-2 py-1"
          >
            <Skeleton className="h-3 w-48" />
            <Skeleton className="h-3 w-40" />
          </div>
        )
      ) : (
        <ul className="m-0 list-none p-0">
          {targets.map((entry) => (
            <li key={entry.threadId}>
              <Item
                asChild
                size="row"
                className={cx("min-h-8 min-w-0 cursor-pointer", COARSE_ROW_CLASS)}
              >
                <button
                  type="button"
                  aria-current={target?.kind === "thread" && target.threadId === entry.threadId}
                  onClick={() => onPick({ kind: "thread", threadId: entry.threadId })}
                >
                  <BotIcon size={12} strokeWidth={2.2} />
                  <span className="min-w-0 flex-1 truncate" title={entry.title ?? undefined}>
                    <ThreadName threadId={entry.threadId} title={entry.title} />
                  </span>
                  {entry.relation ? (
                    <span className="shrink-0 whitespace-nowrap text-[11px] leading-4 text-(--tertiary-foreground)">
                      {RELATION_LABEL[entry.relation]}
                    </span>
                  ) : null}
                </button>
              </Item>
            </li>
          ))}
        </ul>
      )}
      <Item asChild size="row" className={cx("min-h-8 min-w-0 cursor-pointer", COARSE_ROW_CLASS)}>
        <button
          type="button"
          data-testid="sc-tray-new-thread"
          aria-current={target?.kind === "new-thread"}
          onClick={() => onPick({ kind: "new-thread" })}
        >
          <span aria-hidden className="w-3 shrink-0 text-center">
            +
          </span>
          <span className="min-w-0 truncate">New thread in this project</span>
        </button>
      </Item>
    </div>
  );
}

/** Why a thread is offered first, as its row says it. */
const RELATION_LABEL: Record<NonNullable<AgentTarget["relation"]>, string> = {
  branch: "On this branch",
  checkout: "In this checkout",
  opener: "This thread",
};

/** The tray's agent target: the kept one, else the first thread offered first, else a new thread. */
function agentTarget(
  kept: BatchTarget | null,
  targets: readonly AgentTarget[] | undefined,
): BatchTarget | null {
  if (kept && kept.kind !== "pull-request") return kept;
  if (!targets) return null;
  const first = targets.find((target) => target.relation !== null);
  return first ? { kind: "thread", threadId: first.threadId } : { kind: "new-thread" };
}

function trayNote(facts: {
  error: string | null;
  agent: boolean;
  target: BatchTarget | null;
  isDraft: boolean;
  number: number | null;
}): string {
  if (facts.error) return `Couldn't send. ${facts.error}`;
  if (!facts.agent) return `This posts one review on #${facts.number} for the commit you read.`;
  const where = facts.target?.kind === "new-thread" ? "a new thread" : "that thread";
  const draft = facts.isDraft && facts.number !== null ? ` #${facts.number} stays a draft.` : "";
  return `The agent works in ${where} and replies to each comment here.${draft}`;
}

/** The destination stays visible as the selections scroll underneath it. */
function TrayRecipient({
  controls,
  target,
  targets,
  failed,
  onRetry,
}: {
  controls: SendControlState;
  target: BatchTarget | null;
  targets: readonly AgentTarget[] | undefined;
  failed: boolean;
  onRetry: () => void;
}) {
  const { number, destination, picking, setPicking } = controls;
  const agent = destination === "agent";
  const title =
    target?.kind === "thread"
      ? targets?.find((entry) => entry.threadId === target.threadId)?.title
      : null;
  let recipient: ReactNode = "GitHub";
  if (!agent) recipient = number !== null ? `#${number} on GitHub` : "GitHub";
  else if (!target)
    recipient = failed ? (
      "Couldn't list threads"
    ) : (
      <Skeleton aria-label="Choosing a thread" className="h-3 w-24" />
    );
  else if (target.kind === "new-thread") recipient = "New thread";
  else if (target.kind === "thread") recipient = title || <ThreadName threadId={target.threadId} />;
  return (
    <div className="flex min-w-0 shrink-0 items-center gap-2 border-b border-solid border-border-hairline px-4 py-3 pointer-coarse:py-1">
      <span className="shrink-0 whitespace-nowrap text-xs leading-4 text-(--tertiary-foreground)">
        Going to
      </span>
      <span
        className="flex h-6 min-w-0 items-center gap-2 rounded-full bg-surface-raised px-2 text-foreground"
        data-testid="sc-tray-recipient"
      >
        {agent ? (
          <BotIcon size={12} strokeWidth={2.2} />
        ) : (
          <span className="inline-flex shrink-0 [&_svg]:size-3">
            <GitHubMark />
          </span>
        )}
        <span
          className="min-w-0 truncate text-xs leading-4 font-semibold"
          title={typeof recipient === "string" ? recipient : undefined}
        >
          {recipient}
        </span>
      </span>
      <span className="min-w-0 flex-1" />
      {failed && !target ? (
        <Button
          variant="link"
          size="sm"
          className={cx(TEXT_LINK, REVIEW_TARGET, "whitespace-nowrap")}
          onClick={onRetry}
        >
          Try again
        </Button>
      ) : null}
      {agent ? (
        <Button
          variant="link"
          size="sm"
          className={cx(TEXT_LINK, REVIEW_TARGET, "whitespace-nowrap")}
          aria-expanded={picking}
          data-testid="sc-tray-change-thread"
          onClick={() => setPicking((value) => !value)}
        >
          {picking ? "Cancel" : "Change thread"}
        </Button>
      ) : null}
    </div>
  );
}

/** "Findings to fix · n" and "Your comments · n" (unsent drafts), each row with Remove. */
function TrayLists({
  stable,
  items,
  drafts,
  excludedCount,
  onRemoveItem,
  onExclude,
  onRestoreDrafts,
  onReveal,
}: {
  stable: StableReview;
  items: readonly ReviewItem[];
  drafts: readonly Draft[];
  excludedCount: number;
  onRemoveItem: (id: string) => void;
  onExclude: (id: string) => void;
  onRestoreDrafts: () => void;
  /** Closes the tray and scrolls the diff to a row's line; null off the review page. */
  onReveal: ((spot: Spot) => void) | null;
}) {
  const byId = useMemo(() => new Map(stable.items.map((item) => [item.id, item])), [stable.items]);
  const excludedRow =
    excludedCount > 0 ? (
      <div
        className={cx(
          "flex min-w-0 items-center justify-between gap-2 border-t border-solid border-border-hairline px-4 py-2 text-xs leading-4 text-muted-foreground",
          COARSE_ROW_CLASS,
        )}
        data-testid="sc-tray-excluded"
      >
        <span className="min-w-0 truncate">Excluded ({excludedCount})</span>
        <Button
          variant="link"
          size="sm"
          data-testid="sc-tray-restore-drafts"
          className={cx(
            TEXT_LINK,
            REVIEW_TARGET,
            "whitespace-nowrap max-md:px-2 pointer-coarse:px-2",
          )}
          onClick={onRestoreDrafts}
        >
          Restore
        </Button>
      </div>
    ) : null;
  if (items.length + drafts.length === 0)
    return (
      <>
        <EmptyState
          className="mx-4 my-3"
          messageClassName="m-0"
          message="Nothing to send yet. Check findings in the review, or leave a comment on a line."
        />
        {excludedRow}
      </>
    );
  return (
    <>
      {items.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1 px-4 pt-3 pb-2">
          <div className="pb-1">
            <h3 className={cx(SECTION_LABEL_CLASS, "truncate")}>
              Findings to fix · {items.length}
            </h3>
          </div>
          <ul className="m-0 -mx-2 list-none p-0">
            {items.map((item) => (
              <TrayItem key={item.id} item={item} onRemove={onRemoveItem} onReveal={onReveal} />
            ))}
          </ul>
        </div>
      ) : null}
      {drafts.length > 0 ? (
        <div
          className={cx(
            "flex min-w-0 flex-col gap-1 px-4 pt-2 pb-3",
            items.length > 0 && "border-t border-solid border-border-hairline",
          )}
        >
          <div className="pb-1">
            <h3 className={cx(SECTION_LABEL_CLASS, "truncate")}>Your comments · {drafts.length}</h3>
          </div>
          <ul className="m-0 -mx-2 list-none p-0">
            {drafts.map((draft) => {
              const answers = draft.replyTo ? byId.get(draft.replyTo) : undefined;
              return (
                <TrayDraft
                  key={draft.id}
                  draft={draft}
                  on={answers ? `On ${itemTitle(answers)}` : `On ${placeLabel(draft.anchor)}`}
                  spot={draftSpot(draft, byId)}
                  onRemove={onExclude}
                  onReveal={onReveal}
                />
              );
            })}
          </ul>
        </div>
      ) : null}
      {excludedRow}
    </>
  );
}

/** The tray before the review is read: nothing in it is known to be sent, or not. */
function TrayUnread({ error, onRetry }: { error: string | null; onRetry: () => void }) {
  if (error)
    return (
      <div className={cx("flex items-center gap-2 px-4 py-3", COARSE_ROW_CLASS)} role="alert">
        <p className="m-0 min-w-0 flex-1 text-xs leading-4 text-muted-foreground [overflow-wrap:anywhere]">
          Couldn't read this review. {error}
        </p>
        <Button
          variant="link"
          size="sm"
          className={cx(TEXT_LINK, REVIEW_TARGET, "max-md:px-2 pointer-coarse:px-2")}
          onClick={onRetry}
        >
          Try again
        </Button>
      </div>
    );
  return (
    <div
      aria-busy="true"
      aria-label="Reading this review"
      className="flex flex-col gap-2 px-4 py-3"
    >
      <Skeleton className="h-4 w-64 max-w-full" />
      <Skeleton className="h-4 w-48 max-w-full" />
    </div>
  );
}

function Tray({ controls, isDraft }: { controls: SendControlState; isDraft: boolean }) {
  const {
    changeKey,
    stable,
    destination,
    number,
    items,
    drafts,
    actions,
    submitError: error,
    review,
  } = controls;
  const agent = destination === "agent";
  // In a thread's side panel, that thread answers a Change no thread is on (a branch named by its path).
  const opener = useContext(ReviewHostContext)?.threadId;
  const targetsQuery = useRpcQuery({
    contract: sourceControlContract,
    method: "agentTargets",
    input: opener ? { key: changeKey, opener } : { key: changeKey },
    enabled: agent && review.review !== undefined,
  });
  const targets = targetsQuery.data?.targets;
  const prTarget: BatchTarget | null = number !== null ? { kind: "pull-request", number } : null;
  const target = agent ? agentTarget(stable.tray.target, targets) : prTarget;
  const onRemoveItem = useCallback((id: string) => actions.setSelected([id], false), [actions]);
  const focus = useContext(FocusContext);
  const { setTrayOpen } = controls;
  const onReveal = useMemo(
    () =>
      focus
        ? (spot: Spot) => {
            setTrayOpen(false);
            focus.reveal(spot);
          }
        : null,
    [focus, setTrayOpen],
  );
  if (!review.review) return <TrayUnread error={review.error} onRetry={review.refetch} />;
  return (
    <>
      <TrayRecipient
        controls={controls}
        target={target}
        targets={targets}
        failed={targetsQuery.error !== null}
        onRetry={() => void targetsQuery.refetch()}
      />
      {agent && controls.picking ? (
        <TargetPicker
          targets={targets}
          target={target}
          error={targetsQuery.error?.message ?? null}
          onPick={(picked) => {
            controls.setPicking(false);
            controls.clearSubmitError();
            actions.setTray({ destination, target: picked });
          }}
          onRetry={() => void targetsQuery.refetch()}
        />
      ) : (
        <>
          <div className="min-h-0 overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <TrayLists
              stable={stable}
              items={items}
              drafts={drafts}
              excludedCount={controls.excludedCount}
              onRemoveItem={onRemoveItem}
              onExclude={controls.excludeDraft}
              onRestoreDrafts={controls.restoreDrafts}
              onReveal={onReveal}
            />
          </div>
          <div className="flex min-w-0 shrink-0 items-center gap-3 border-t border-solid border-border-hairline bg-surface-recessed px-4 py-3">
            <p
              className={cx(
                "m-0 max-h-20 min-w-0 flex-1 overflow-y-auto text-xs leading-4 [overflow-wrap:anywhere] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
                error ? "text-warning" : "text-(--tertiary-foreground)",
              )}
              data-testid="sc-tray-note"
              role={error ? "alert" : undefined}
            >
              {error || target ? (
                trayNote({ error, agent, target, isDraft, number })
              ) : targetsQuery.error ? (
                "Pick where this goes with Change thread."
              ) : (
                <Skeleton className="h-4 w-48 max-w-full" />
              )}
            </p>
            <Button
              size="sm"
              variant="default"
              data-testid="sc-tray-send"
              disabled={!controls.canSubmit || target === null}
              onClick={() => {
                if (target) void controls.submit(target);
              }}
              className={cx("h-7 whitespace-nowrap", PRIMARY, COARSE_TARGET_CLASS)}
            >
              {sendLabel(controls.pending, agent, controls.count)}
            </Button>
          </div>
        </>
      )}
    </>
  );
}

function sendLabel(pending: boolean, agent: boolean, count: number): string {
  if (pending) return "Sending…";
  if (count === 0) return agent ? "Send" : "Submit";
  return agent ? `Send ${count}` : `Submit ${count}`;
}

const EMPTY_EXCLUDED: ReadonlySet<string> = new Set();

/** The checked items and pending drafts a send would carry. */
function useTraySelection(
  stable: StableReview,
  destination: Destination,
  excluded: ReadonlySet<string>,
) {
  const items = useMemo(
    () =>
      stable.items.filter(
        (item) =>
          stable.selected.has(item.id) &&
          !stable.fixing.has(item.id) &&
          // GitHub already has its own threads: a GitHub review carries pending drafts only.
          destination === "agent",
      ),
    [stable.items, stable.selected, stable.fixing, destination],
  );
  const sendable = useMemo(() => sendableDrafts(stable.drafts), [stable.drafts]);
  const drafts = useMemo(
    () => sendable.filter((draft) => !excluded.has(draft.id)),
    [sendable, excluded],
  );
  const excludedCount = sendable.length - drafts.length;
  return { items, drafts, excludedCount };
}

/** The Send button's words; in the bar its toggle sits beside it and already names the destination. */
function triggerLabel(destination: Destination, count: number, bar: boolean): string {
  if (destination === "github") return bar ? "Submit" : "Submit to GitHub";
  const send = count > 0 ? `Send ${count}` : "Send";
  return bar ? send : `${send} to agent`;
}

/** The pill shows while a batch is under way, and after it until something new is checked. */
function showsPill(batch: BatchView | null, count: number): batch is BatchView {
  if (!batch) return false;
  const settled = batch.phase === "posted" || batch.phase === "stopped" || batch.phase === "verify";
  return !settled || count === 0;
}

/** One send session per open Change. The row and sticky bar can remount as the reader moves. */
export function useSendControls(changeKey: ChangeKey, number: number | null, head: string | null) {
  const review = useChangeReview(changeKey);
  const { stable } = review;
  const actions = useReviewActions(changeKey);
  const send = useSend(changeKey);
  const [open, setOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const [submitErrorState, setSubmitErrorState] = useState<{
    key: ChangeKey;
    text: string;
  } | null>(null);
  const [excludedState, setExcludedState] = useState<{
    key: ChangeKey;
    ids: ReadonlySet<string>;
  }>(() => ({ key: changeKey, ids: EMPTY_EXCLUDED }));
  const submittingRef = useRef(false);
  const clearSubmitError = useCallback(() => setSubmitErrorState(null), []);
  const setTrayOpen = useCallback((next: boolean) => {
    setOpen(next);
    if (!next) {
      setPicking(false);
      setSubmitErrorState(null);
    }
  }, []);
  const excludeDraft = useCallback(
    (id: string) =>
      setExcludedState((old) => {
        const base = old.key === changeKey ? old.ids : EMPTY_EXCLUDED;
        return { key: changeKey, ids: new Set(base).add(id) };
      }),
    [changeKey],
  );
  const restoreDrafts = useCallback(
    () => setExcludedState({ key: changeKey, ids: EMPTY_EXCLUDED }),
    [changeKey],
  );
  const excluded = excludedState.key === changeKey ? excludedState.ids : EMPTY_EXCLUDED;
  const blocked = review.error
    ? `Couldn't read this review. ${review.error}`
    : githubBlocked(changeKey, number, review.review?.forge);
  // Not read yet, or saved for a pull request GitHub has not named yet.
  const loading =
    blocked === READING_PR && (!review.review || stable.tray.destination === "github");
  const destination: Destination =
    stable.tray.destination === "github" && blocked === null ? "github" : "agent";
  const { items, drafts, excludedCount } = useTraySelection(stable, destination, excluded);
  const batch = latestBatch(stable.batches);
  const commands = useBatchCommands(send, batch);
  const count = items.length + drafts.length;
  const pending = send.pending || commands.busy;
  const canSubmit = count > 0 && head !== null && !pending;
  const submitError = submitErrorState?.key === changeKey ? submitErrorState.text : null;
  const submit = async (target: BatchTarget) => {
    if (!canSubmit || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitErrorState(null);
    try {
      await send.send({
        head,
        itemIds: items.map((item) => item.id),
        draftIds: drafts.map((draft) => draft.id),
        destination,
        target,
      });
      setTrayOpen(false);
      setExcludedState({ key: changeKey, ids: EMPTY_EXCLUDED });
    } catch (reason) {
      setSubmitErrorState({
        key: changeKey,
        text: reason instanceof Error ? reason.message : "Couldn't send.",
      });
    } finally {
      submittingRef.current = false;
    }
  };
  return {
    changeKey,
    number,
    review,
    loading,
    stable,
    actions,
    open,
    setTrayOpen,
    picking,
    setPicking,
    destination,
    blocked,
    items,
    drafts,
    excludedCount,
    excludeDraft,
    restoreDrafts,
    batch,
    commands,
    count,
    pending,
    canSubmit,
    submit,
    submitError,
    clearSubmitError,
  };
}

type SendControlState = ReturnType<typeof useSendControls>;

/** Where the review goes, the batch pill, and the trigger for its send tray. */
export function SendControls({
  controls,
  isDraft,
  size,
}: {
  controls: SendControlState;
  isDraft: boolean;
  size: ControlSize;
}) {
  const { stable, actions, open, setTrayOpen, blocked, destination, batch, commands, count } =
    controls;
  const { review, loading } = controls;
  const pill = showsPill(batch, count);
  const bar = size === "bar";
  const label = triggerLabel(destination, count, bar);
  return (
    <div
      className={cx(
        "flex min-w-0 flex-wrap items-center self-center",
        // A narrow bar keeps destination and send together, even if the item pager wraps.
        bar ? "max-w-full shrink-0 justify-center gap-1.5" : "ms-auto justify-end gap-2 py-1",
      )}
      data-testid="sc-send-controls"
    >
      <span className="hidden shrink-0 text-xs leading-4 text-muted-foreground @6xl:inline">
        Review goes to
      </span>
      <DestinationToggle
        destination={loading || !review.review ? null : destination}
        blocked={blocked}
        size={size}
        onChange={(next) => {
          controls.clearSubmitError();
          actions.setTray({ destination: next, target: stable.tray.target });
        }}
      />
      {pill ? <BatchPill batch={batch} commands={commands} /> : null}
      {/* The pending batch can temporarily remove every selected item from the tray. */}
      {open || !pill || count > 0 ? (
        <Popover open={open} onOpenChange={setTrayOpen}>
          <PopoverTrigger asChild>
            <Button
              size="sm"
              variant="default"
              data-testid="sc-send"
              disabled={loading && !open}
              aria-busy={loading || undefined}
              // Matches the destination toggle's 32px on desktop, and reaches 44px under coarse pointers.
              className={cx(
                PRIMARY,
                "relative h-8 gap-2 whitespace-nowrap",
                bar
                  ? "text-[13px] [&_svg]:size-3.5 pointer-coarse:min-w-11 pointer-coarse:min-h-11 pointer-coarse:px-2.5"
                  : cx("[&_svg]:size-3", COARSE_TARGET_CLASS),
              )}
            >
              {loading ? (
                <Skeleton aria-label={label} className={cx("h-3", bar ? "w-10" : "w-24")} />
              ) : (
                <>
                  {destination === "agent" && !bar ? <BotIcon size={13} strokeWidth={2.2} /> : null}
                  {label}
                </>
              )}
              <Chevron stroke="currentColor" />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            sideOffset={8}
            collisionPadding={8}
            aria-label="Send tray"
            mobileTitle="Send tray"
            data-testid="sc-tray"
            className="flex max-h-[min(80dvh,var(--radix-popover-content-available-height,80dvh))] flex-col overflow-hidden p-0 md:w-[440px] md:max-w-[calc(100vw-2rem)]"
          >
            <Tray controls={controls} isDraft={isDraft} />
          </PopoverContent>
        </Popover>
      ) : null}
      {commands.error ? (
        <FieldError className="min-w-0 truncate" title={commands.error}>
          {commands.error}
        </FieldError>
      ) : null}
    </div>
  );
}
