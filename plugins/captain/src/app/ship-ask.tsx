/**
 * Ship-ask review surface inside the Needs you banner, plus an in-bb diff
 * dialog backed by BB's host `experimental_Diff` renderer.
 *
 * Renders immediately from the slim `ShipPreview` on `AskItem`, refreshes live
 * head-moved and CI checks via `shipReview`, and loads patches on demand via
 * `shipDiff` (pinned to the snapshot's `mergeBase..head`).
 */
import {
  experimental_Diff as HostDiff,
  experimental_useRpcQuery as useRpcQuery,
} from "@get-bb/plugin-sdk/app";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { surface } from "@bb-plugins/ui/surface";
import type { AskItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import {
  HOLD_ANSWER,
  SHIP_ANSWER,
  shortSha,
  type ShipChecks,
  type ShipCommit,
  type ShipFile,
  type ShipFilePatch,
  type ShipFileStatus,
  type ShipHeadMoved,
  type ShipPreview,
  type ShipReviewResult,
  type ShipSummary,
} from "../contract/ship.ts";
import {
  DISCLOSURE_TOGGLE,
  FOCUS_OUTLINE,
  HORIZONTAL_SCROLL,
  TAP,
  TEXT_ACTION_PRESS,
} from "./banner-tokens.ts";
import { GithubPrLink } from "./pr-link.tsx";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@bb-plugins/ui/dialog";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";

const COMMITS_PREVIEW = 4;
const FILES_PREVIEW = 6;
const EAGER_DIFF_CARDS = 3;

const FILE_STATUS_META: Readonly<
  Record<ShipFileStatus, { letter: string; label: string; tone: string }>
> = {
  added: { letter: "A", label: "Added", tone: "text-success-foreground" },
  modified: { letter: "M", label: "Modified", tone: "text-warning-text" },
  deleted: { letter: "D", label: "Deleted", tone: "text-destructive-text" },
  renamed: { letter: "R", label: "Renamed", tone: "text-muted-foreground" },
  copied: { letter: "C", label: "Copied", tone: "text-muted-foreground" },
};

type DiffTarget = { kind: "all" } | { kind: "commits" } | { kind: "file"; path: string };

function pickFocusReturnTarget(
  trigger: HTMLElement | null,
  viewDiff: HTMLButtonElement | null,
): HTMLElement | null {
  if (trigger?.isConnected && trigger !== document.body) return trigger;
  return viewDiff?.isConnected ? viewDiff : null;
}

/** `Ship KEY: ` or a pre-rename ask's `Merge KEY: `: the verb the server wrote. */
const SHIP_TEXT_VERB = /^(Ship|Merge) /u;

/**
 * The ship ask's title in full. The server cuts `Ship KEY: <title>` (before
 * the rename, `Merge KEY: <title>`) to an ask's 80 characters with a trailing
 * `…`; given that task's whole title, and when the cut text is its start,
 * show the whole one under the same verb.
 */
export function shipAskTitle(
  text: string,
  taskKey: string | null,
  taskTitle: string | null | undefined,
): string {
  if (taskKey === null || taskTitle == null || !text.endsWith("…")) return text;
  const verb = SHIP_TEXT_VERB.exec(text)?.[1];
  if (verb === undefined) return text;
  const full = `${verb} ${taskKey}: ${taskTitle.replace(/\s+/gu, " ").trim()}`;
  const cut = text.slice(0, -1).trimEnd();
  return full.length > cut.length && full.startsWith(cut) ? full : text;
}

/** The title is cut: any overflow, even one pixel, hides text that only More shows. */
export function shipTitleClipped(node: HTMLElement): boolean {
  return node.scrollWidth > node.clientWidth;
}

/**
 * The ship ask's title, on one line; a longer one truncates and shows More,
 * which opens it in full. A cut title takes the task's whole title from the
 * banner's `activeTasks` read, or, for a task outside it, from one
 * `shipTaskTitle` read. The ResizeObserver measures after layout and sets the
 * toggle's `hidden` before paint, as the banner's Detail does, so More paints
 * with the text it belongs to; should More go while it holds focus, as when
 * the banner widens, `onToggleGone` first keeps focus in the banner.
 */
export function ShipTitle({
  captainId,
  askId,
  text,
  taskKey,
  activeTitle,
  onToggleGone,
  keyAfter = null,
}: {
  captainId: string;
  askId: string;
  text: string;
  taskKey: string | null;
  /** The task's title from the banner's `activeTasks` read, when it is there. */
  activeTitle: string | undefined;
  onToggleGone: () => void;
  /**
   * The task key, for a ship ask whose text omits it: it follows the title on
   * its line, as an ordinary ask's key does, and keeps up to 40% of the row.
   */
  keyAfter?: string | null;
}) {
  const fromActive = shipAskTitle(text, taskKey, activeTitle);
  const needsRead = fromActive === text && taskKey !== null && text.endsWith("…");
  const input = useMemo(() => ({ captainId, askId }), [captainId, askId]);
  const read = useRpcQuery({
    contract: captainContract,
    method: "shipTaskTitle",
    input,
    enabled: needsRead,
  });
  const shown = needsRead ? shipAskTitle(text, taskKey, read.data?.title) : fromActive;
  const [open, setOpen] = useState(false);
  const titleRef = useRef<HTMLParagraphElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const node = titleRef.current;
    const toggle = toggleRef.current;
    if (node === null || toggle === null || open) return;
    if (typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(() => {
      const fits = !shipTitleClipped(node);
      if (fits && toggle.contains(document.activeElement)) onToggleGone();
      toggle.hidden = fits;
    });
    sizes.observe(node);
    return () => sizes.disconnect();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a new title is measured afresh.
  }, [open, shown, onToggleGone]);
  return (
    <div className="flex min-w-0 flex-col items-start">
      {keyAfter === null ? (
        <p
          ref={titleRef}
          id={id}
          dir="auto"
          data-testid="ship-title"
          // More, below, shows the whole title.
          data-captain-disclosed=""
          className={cn(
            "m-0 text-xs leading-snug font-medium text-foreground",
            keyAfter === null ? "w-full" : "min-w-0",
            open ? "wrap-anywhere" : "truncate",
          )}
        >
          {shown}
        </p>
      ) : (
        <div className="flex w-full min-w-0 items-baseline gap-1.5" data-testid="captain-title-row">
          <p
            ref={titleRef}
            id={id}
            dir="auto"
            data-testid="ship-title"
            // More, below, shows the whole title.
            data-captain-disclosed=""
            className={cn(
              "m-0 text-xs leading-snug font-medium text-foreground",
              keyAfter === null ? "w-full" : "min-w-0",
              open ? "wrap-anywhere" : "truncate",
            )}
          >
            {shown}
          </p>
          <span
            data-testid="captain-task-key"
            className="max-w-2/5 shrink-0 truncate font-mono text-2xs text-muted-foreground"
            title={keyAfter}
          >
            {keyAfter}
          </span>
        </div>
      )}
      <CompactButton
        ref={toggleRef}
        type="button"
        size="xs"
        // Plain: an open disclosure turns its ink to foreground, never a selected fill.
        variant="plain"
        hidden
        aria-controls={id}
        aria-expanded={open}
        className={cn(
          TAP,
          surface.bannerHover,
          TEXT_ACTION_PRESS,
          DISCLOSURE_TOGGLE,
          "font-normal",
        )}
        onClick={() => setOpen((value) => !value)}
      >
        {open ? "Less" : "More"}
        <Icon name={open ? "ChevronUp" : "ChevronDown"} aria-hidden className="size-3!" />
      </CompactButton>
    </div>
  );
}

export type ShipReviewQueryState = {
  data: ShipReviewResult | undefined;
  error: { message: string } | null;
  refetch: () => unknown;
};

export function ShipAskBody({
  captainId,
  item,
  review,
  caution,
  onAnswer,
  disabled,
}: {
  captainId: string;
  item: AskItem;
  review: ShipReviewQueryState;
  caution: boolean;
  /** Optional Ship / Don't ship callbacks exposed inside the diff dialog footer. */
  onAnswer?: (answer: typeof SHIP_ANSWER | typeof HOLD_ANSWER) => void;
  disabled?: boolean;
}) {
  const [showAllCommits, setShowAllCommits] = useState(false);
  const [showAllFiles, setShowAllFiles] = useState(false);
  const [diffTarget, setDiffTarget] = useState<DiffTarget | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const viewDiffRef = useRef<HTMLButtonElement | null>(null);
  const wasDialogOpenRef = useRef(false);

  const selectDiff = (next: DiffTarget | null) => {
    if (next !== null && diffTarget === null && document.activeElement instanceof HTMLElement) {
      returnFocusRef.current = document.activeElement;
    }
    setDiffTarget(next);
  };

  useEffect(() => {
    const isOpen = diffTarget !== null;
    if (wasDialogOpenRef.current && !isOpen) {
      const target = pickFocusReturnTarget(returnFocusRef.current, viewDiffRef.current);
      returnFocusRef.current = null;
      target?.focus();
    }
    wasDialogOpenRef.current = isOpen;
  }, [diffTarget]);

  const summary = review.data?.summary ?? null;
  const preview = summary ?? item.ship ?? null;
  const loading = preview === null && review.data === undefined && review.error === null;
  const errorMessage =
    review.error?.message ?? review.data?.unavailableReason ?? preview?.unavailableReason ?? null;

  const head = preview?.head ?? item.head ?? null;
  const verdict = preview?.verdict ?? item.verdict ?? null;

  return (
    <div
      className="col-start-2 flex min-w-0 flex-col gap-2 max-sm:col-span-2 max-sm:col-start-1"
      data-testid="captain-ship-ask"
      data-ship-head={head ?? undefined}
    >
      {loading ? (
        <ShipSkeleton head={head} verdict={verdict} isPr={item.shipPath === "pr"} />
      ) : preview !== null ? (
        <ShipAskLoaded
          captainId={captainId}
          item={item}
          preview={preview}
          summary={summary}
          errorMessage={errorMessage}
          caution={caution}
          showAllCommits={showAllCommits}
          showAllFiles={showAllFiles}
          diffTarget={diffTarget}
          viewDiffRef={viewDiffRef}
          onToggleCommits={() => setShowAllCommits((value) => !value)}
          onToggleFiles={() => setShowAllFiles((value) => !value)}
          onSelectDiff={selectDiff}
          onRetry={() => void review.refetch()}
          onAnswer={onAnswer}
          disabled={disabled}
        />
      ) : (
        <UnavailableRow
          message={errorMessage ?? "Ship review details unavailable"}
          detail={item.detail}
          onRetry={() => void review.refetch()}
        />
      )}
    </div>
  );
}

/**
 * The ask reads top to bottom as where the work goes (path and sha), then the
 * evidence (review, CI trouble, what changed), then the banner's actions
 * below, which also hold the Source Control and review links.
 * Nothing here draws its own box: the banner card is the one surface, and
 * groups part by spacing and, on desktop, one hairline above the lists.
 */
function ShipAskLoaded({
  captainId,
  item,
  preview,
  summary,
  errorMessage,
  caution,
  showAllCommits,
  showAllFiles,
  diffTarget,
  viewDiffRef,
  onToggleCommits,
  onToggleFiles,
  onSelectDiff,
  onRetry,
  onAnswer,
  disabled,
}: {
  captainId: string;
  item: AskItem;
  preview: ShipSummary | ShipPreview;
  summary: ShipSummary | null;
  errorMessage: string | null;
  caution: boolean;
  showAllCommits: boolean;
  showAllFiles: boolean;
  diffTarget: DiffTarget | null;
  viewDiffRef: RefObject<HTMLButtonElement | null>;
  onToggleCommits: () => void;
  onToggleFiles: () => void;
  onSelectDiff: (target: DiffTarget | null) => void;
  onRetry: () => void;
  onAnswer?: (answer: typeof SHIP_ANSWER | typeof HOLD_ANSWER) => void;
  disabled?: boolean;
}) {
  const { commitCount, fileCount } = previewCounts(summary, preview);
  const hasChanges = commitCount > 0 || fileCount > 0;
  const openAll = () => onSelectDiff({ kind: "all" });
  return (
    <>
      <div className={GROUP} data-ship-group="where">
        <ShipHeaderLine summary={preview} />
      </div>
      <div className={GROUP} data-ship-group="evidence">
        <VerificationStrip summary={preview} errorMessage={errorMessage} onRetry={onRetry} />
        {preview.headMoved !== null ? (
          <HeadMovedNote moved={preview.headMoved} head={preview.head} hasFiles={fileCount > 0} />
        ) : null}
        {hasChanges ? (
          <WorkSummaryRow
            commitCount={commitCount}
            fileCount={fileCount}
            filesTruncated={preview.filesTruncated}
            totalAdditions={preview.totalAdditions}
            totalDeletions={preview.totalDeletions}
            diffAvailable={preview.diffAvailable}
            viewDiffRef={viewDiffRef}
            onOpenAll={openAll}
            onOpenCommits={() => onSelectDiff({ kind: "commits" })}
          />
        ) : errorMessage !== null ? (
          <UnavailableRow message={errorMessage} detail={item.detail} onRetry={onRetry} />
        ) : (
          <p className="m-0 text-xs leading-snug text-muted-foreground">
            No file changes between <code className="font-mono">{preview.targetBranch}</code> and{" "}
            <code className="font-mono">{shortSha(preview.head)}</code>.
          </p>
        )}
      </div>
      {hasChanges ? (
        <DesktopWorkArea
          preview={preview}
          summary={summary}
          commitCount={commitCount}
          fileCount={fileCount}
          errorMessage={errorMessage}
          showAllCommits={showAllCommits}
          showAllFiles={showAllFiles}
          onToggleCommits={onToggleCommits}
          onToggleFiles={onToggleFiles}
          onOpenFile={(path) => onSelectDiff({ kind: "file", path })}
          onRetry={onRetry}
        />
      ) : null}
      {diffTarget !== null ? (
        <ShipDiffDialog
          captainId={captainId}
          askId={item.id}
          summary={summary}
          preview={preview}
          errorMessage={errorMessage}
          caution={caution}
          target={diffTarget}
          onSelectTarget={onSelectDiff}
          onClose={() => onSelectDiff(null)}
          onRetry={onRetry}
          onAnswer={onAnswer}
          disabled={disabled}
        />
      ) : null}
    </>
  );
}

/** One group of related lines: tight inside (4px), the ask's 8px gap between groups. */
const GROUP = "flex min-w-0 flex-col gap-1";

/**
 * Desktop lists of commits and files, under one hairline instead of a box.
 * Phones skip them: the counts row opens the same lists in the diff dialog.
 */
const DESKTOP_LISTS = cn(surface.divider, "flex min-w-0 flex-col gap-2 pt-2 max-sm:hidden");

function DesktopWorkArea({
  preview,
  summary,
  commitCount,
  fileCount,
  errorMessage,
  showAllCommits,
  showAllFiles,
  onToggleCommits,
  onToggleFiles,
  onOpenFile,
  onRetry,
}: {
  preview: ShipSummary | ShipPreview;
  summary: ShipSummary | null;
  commitCount: number;
  fileCount: number;
  errorMessage: string | null;
  showAllCommits: boolean;
  showAllFiles: boolean;
  onToggleCommits: () => void;
  onToggleFiles: () => void;
  onOpenFile: (path: string) => void;
  onRetry: () => void;
}) {
  if (summary !== null) {
    return (
      <DesktopWorkList
        summary={summary}
        showAllCommits={showAllCommits}
        showAllFiles={showAllFiles}
        onToggleCommits={onToggleCommits}
        onToggleFiles={onToggleFiles}
        onOpenFile={onOpenFile}
      />
    );
  }
  if (errorMessage !== null) {
    return <DesktopWorkListError errorMessage={errorMessage} onRetry={onRetry} />;
  }
  return (
    <DesktopWorkListSkeleton
      commitCount={commitCount}
      fileCount={fileCount}
      filesTruncated={preview.filesTruncated}
      diffAvailable={preview.diffAvailable}
    />
  );
}

/** Shared head-moved warning in the diff dialog. */
function HeadMovedAlert({ moved, head }: { moved: ShipHeadMoved; head: string }) {
  const actor = moved.source === "pr" ? "PR" : "Branch";
  return (
    <Alert variant="warning" role="none" className="mt-1 px-2.5 py-1.5 text-xs">
      <Icon name="AlertTriangle" aria-hidden className="size-3.5 shrink-0" />
      <AlertDescription className="text-xs leading-snug">
        {actor} moved to <code className="font-mono">{shortSha(moved.currentHead)}</code>
        {` — this diff shows only reviewed ${shortSha(head)}.`}
      </AlertDescription>
    </Alert>
  );
}

/** The banner's head-moved warning: a tinted line among the evidence, not a nested box. */
function HeadMovedNote({
  moved,
  head,
  hasFiles,
}: {
  moved: ShipHeadMoved;
  head: string;
  hasFiles: boolean;
}) {
  const actor = moved.source === "pr" ? "PR" : "Branch";
  const tail = hasFiles
    ? ` · showing reviewed ${shortSha(head)} only`
    : ` · reviewed ${shortSha(head)} needs re-review`;
  return (
    <p
      className="m-0 flex min-w-0 items-start gap-1.5 text-xs leading-snug text-warning-text"
      data-testid="ship-head-moved"
    >
      <Icon name="AlertTriangle" aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 break-words">
        {actor} moved to <code className="font-mono">{shortSha(moved.currentHead)}</code>
        {tail}
      </span>
    </p>
  );
}

function countLabel(count: number, singular: string, plural: string, truncated: boolean): string {
  return `${count}${truncated ? "+" : ""} ${count === 1 ? singular : plural}`;
}

/**
 * What changed, on one line at every width: the file count, the line totals,
 * and View diff. View diff opens the change, or its commits when no patch can
 * load; the dialog switches between the two.
 */
function WorkSummaryRow({
  commitCount,
  fileCount,
  filesTruncated,
  totalAdditions,
  totalDeletions,
  diffAvailable,
  viewDiffRef,
  onOpenAll,
  onOpenCommits,
}: {
  commitCount: number;
  fileCount: number;
  filesTruncated: boolean;
  totalAdditions: number;
  totalDeletions: number;
  diffAvailable: boolean;
  viewDiffRef: RefObject<HTMLButtonElement | null>;
  onOpenAll: () => void;
  onOpenCommits: () => void;
}) {
  const showDiffButton = diffAvailable || commitCount > 0;
  return (
    <div
      className="flex min-w-0 items-center justify-between gap-2 text-xs tabular-nums"
      data-testid="ship-work-summary"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 text-muted-foreground">
        <span>{countLabel(fileCount, "file", "files", filesTruncated)}</span>
        <span className="inline-flex items-center gap-1.5 font-mono">
          <span className="text-success-foreground">+{totalAdditions}</span>
          <span className="text-destructive-text">−{totalDeletions}</span>
        </span>
      </div>
      {showDiffButton ? (
        <CompactButton
          ref={viewDiffRef}
          type="button"
          size="xs"
          variant="ghost"
          tone="muted"
          className={cn(
            TAP,
            surface.bannerHover,
            TEXT_ACTION_PRESS,
            "-mr-1.5 h-6 shrink-0 gap-1 px-1.5 text-xs hover:text-foreground",
          )}
          onClick={diffAvailable ? onOpenAll : onOpenCommits}
        >
          <Icon name="FileDiff" aria-hidden className="size-3.5!" />
          <span>View diff</span>
        </CompactButton>
      ) : null}
    </div>
  );
}

/** Desktop lists' error line when `shipReview` fails while a preview exists (never stays on a skeleton). */
function DesktopWorkListError({
  errorMessage,
  onRetry,
}: {
  errorMessage: string;
  onRetry: () => void;
}) {
  return (
    <div
      className={cn(
        DESKTOP_LISTS,
        "flex-row items-center justify-between gap-2 text-xs text-muted-foreground",
      )}
      data-testid="ship-worklist-error"
    >
      <span className="min-w-0 break-words">Couldn’t load commits and files: {errorMessage}</span>
      <CompactButton
        type="button"
        size="xs"
        variant="ghost"
        tone="muted"
        className={cn(TAP, surface.bannerHover, TEXT_ACTION_PRESS, "-mr-1.5 h-6 shrink-0 px-1.5")}
        onClick={onRetry}
      >
        Retry
      </CompactButton>
    </div>
  );
}

/** A list section's label and its Show all toggle, on a fixed-height line. */
function ListHeading({
  label,
  count,
  limit,
  expanded,
  onToggle,
}: {
  label: string;
  count: number;
  limit: number;
  expanded?: boolean;
  onToggle?: () => void;
}) {
  return (
    <div className="flex h-6 items-center justify-between gap-2 px-1.5 text-2xs font-medium text-muted-foreground pointer-coarse:h-11">
      <span>{label}</span>
      {count > limit && onToggle !== undefined ? (
        <CompactButton
          type="button"
          size="xs"
          variant="ghost"
          tone="muted"
          className={cn(
            TAP,
            surface.bannerHover,
            TEXT_ACTION_PRESS,
            "-mr-1.5 h-6 px-1.5 text-2xs font-normal",
          )}
          onClick={onToggle}
        >
          {expanded ? "Show fewer" : `Show all ${count}`}
        </CompactButton>
      ) : null}
    </div>
  );
}

/**
 * Desktop list placeholder shown immediately from `ShipPreview` before `shipReview` resolves.
 * Reserves the exact commit and file row count so hydrating `DesktopWorkList` causes no layout jump.
 */
function DesktopWorkListSkeleton({
  commitCount,
  fileCount,
  filesTruncated,
  diffAvailable,
}: {
  commitCount: number;
  fileCount: number;
  filesTruncated: boolean;
  /** Loaded file rows are buttons, 44px on touch, only when a diff can open. */
  diffAvailable: boolean;
}) {
  const commitRows = Math.min(commitCount, COMMITS_PREVIEW);
  const fileRows = Math.min(fileCount, FILES_PREVIEW);
  const pulse = "animate-pulse rounded bg-muted motion-reduce:animate-none";
  return (
    <div className={DESKTOP_LISTS} data-testid="ship-worklist-skeleton" aria-busy="true">
      {commitRows > 0 ? (
        <div className="flex min-w-0 flex-col">
          <ListHeading label="Commits" count={commitCount} limit={COMMITS_PREVIEW} />
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {Array.from({ length: commitRows }, (_, index) => (
              <li
                key={`c-${index}`}
                className="flex min-w-0 items-baseline gap-2 px-1.5 text-xs leading-snug"
              >
                <span className={cn(pulse, "w-12 shrink-0 font-mono text-2xs")}>&nbsp;</span>
                <span className={cn(pulse, "min-w-0 flex-1")}>&nbsp;</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {fileRows > 0 ? (
        <div className="flex min-w-0 flex-col">
          <ListHeading
            label={filesTruncated ? "Files (first ones)" : "Files"}
            count={fileCount}
            limit={FILES_PREVIEW}
          />
          <ul className="m-0 flex max-h-44 list-none flex-col overflow-y-auto p-0">
            {Array.from({ length: fileRows }, (_, index) => (
              <li key={`f-${index}`} className={cn("min-w-0", index > 0 && surface.divider)}>
                <div
                  className={cn(
                    "flex min-w-0 items-center gap-2 px-1.5 py-1 text-xs",
                    diffAvailable && "pointer-coarse:min-h-11",
                  )}
                >
                  <span className={cn(pulse, "w-3 shrink-0 text-2xs")}>&nbsp;</span>
                  <span className={cn(pulse, "min-w-0 flex-1")}>&nbsp;</span>
                  <span className={cn(pulse, "w-12 shrink-0 text-2xs")}>&nbsp;</span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function DesktopWorkList({
  summary,
  showAllCommits,
  showAllFiles,
  onToggleCommits,
  onToggleFiles,
  onOpenFile,
}: {
  summary: ShipSummary;
  showAllCommits: boolean;
  showAllFiles: boolean;
  onToggleCommits: () => void;
  onToggleFiles: () => void;
  onOpenFile: (path: string) => void;
}) {
  if (summary.commits.length === 0 && summary.files.length === 0) return null;
  return (
    <div className={DESKTOP_LISTS} data-testid="ship-worklist">
      {summary.commits.length > 0 ? (
        <CommitsSection
          commits={summary.commits}
          expanded={showAllCommits}
          onToggle={onToggleCommits}
        />
      ) : null}
      {summary.files.length > 0 ? (
        <FilesSection
          files={summary.files}
          truncated={summary.filesTruncated}
          expanded={showAllFiles}
          diffAvailable={summary.diffAvailable}
          onToggleExpanded={onToggleFiles}
          onOpenFile={onOpenFile}
        />
      ) : null}
    </div>
  );
}

/**
 * Where the ask ships: the path in words with the reviewed short sha, and for
 * a PR its title on the next line. Each is one line that truncates, its whole
 * text in its tooltip.
 */
function ShipHeaderLine({ summary }: { summary: ShipSummary | ShipPreview }) {
  const { path, pr, targetBranch, head } = summary;
  const isDirect = path === "direct";
  const showPr = !isDirect && pr !== null;
  const where = showPr
    ? `Ships PR #${pr.number} into ${targetBranch}`
    : isDirect
      ? `Ships directly to ${targetBranch}, no PR`
      : `Target ${targetBranch}`;
  const headerTitle = `${where} · ${shortSha(head)}${showPr && pr.state === "draft" ? " · Draft" : ""}`;
  return (
    <div
      className="flex min-w-0 flex-col gap-0.5 text-xs leading-snug"
      data-testid="ship-path-line"
    >
      {/*
        On touch every path line is a 44px row, the PR link's target height,
        so a PR and a direct ship space their lines alike.
      */}
      <div className="flex min-w-0 items-center pointer-coarse:min-h-11">
        <p className="m-0 min-w-0 truncate text-foreground" title={headerTitle}>
          {showPr ? (
            <>
              Ships{" "}
              <GithubPrLink
                pr={pr}
                data-testid="ship-pr-link"
                className={cn(
                  TAP,
                  TEXT_ACTION_PRESS,
                  "inline-flex items-center rounded-sm font-mono font-medium tabular-nums underline underline-offset-2 decoration-muted-foreground/50 hover:decoration-foreground",
                )}
                title={`Open PR #${pr.number} on GitHub: ${pr.title}`}
              />{" "}
              into <code className="font-mono">{targetBranch}</code>
            </>
          ) : isDirect ? (
            <>
              Ships directly to <code className="font-mono">{targetBranch}</code>, no PR
            </>
          ) : (
            <>
              Target <code className="font-mono">{targetBranch}</code>
            </>
          )}
          <span className="text-muted-foreground">
            {" · "}
            <span className="font-mono" title={head} data-testid="ship-head-sha">
              {shortSha(head)}
            </span>
            {showPr && pr.state === "draft" ? " · Draft" : null}
          </span>
        </p>
      </div>
      {showPr ? (
        <p
          dir="auto"
          title={pr.title}
          className="m-0 min-w-0 truncate text-muted-foreground"
          data-testid="ship-pr-title"
        >
          {pr.title}
        </p>
      ) : null}
    </div>
  );
}

/** A status's text tone; the icon beside it carries the same meaning for color-blind readers. */
type StatusTone = "success" | "warning" | "danger" | "muted";

/**
 * Text tokens, not the fill colours: `success-foreground`, `warning-text` and
 * `destructive-text` are the themes' tones that hold 4.5:1 on the banner in
 * Light and Dark, where `success` and `destructive` are tuned for fills.
 */
const TONE_CLASS: Record<StatusTone, string> = {
  success: "text-success-foreground",
  warning: "text-warning-text",
  danger: "text-destructive-text",
  muted: "text-muted-foreground",
};

/**
 * CI needs saying only when it is not a clean pass: a fresh all-passed result
 * is the expected case, so the ask drops it. Failing, pending, stale, missing
 * and unavailable checks still show, since those are why Ship is demoted.
 */
function checksNeedSaying(status: ShipChecks["status"], stale: boolean): boolean {
  return status !== "passed" || stale;
}

/** Review verdict and any CI trouble as tinted icon-and-text statuses, not pills. */
function VerificationStrip({
  summary,
  errorMessage,
  onRetry,
}: {
  summary: ShipSummary | ShipPreview;
  errorMessage: string | null;
  onRetry: () => void;
}) {
  const verdictStatus = formatVerdict(summary.verdict, summary.reviewRounds);
  const effectiveStale = summary.checksStale || errorMessage !== null;
  // The label and its per-check tooltip are built only for a badge that shows.
  const checkStatus = checksNeedSaying(summary.checks.status, effectiveStale)
    ? formatChecks(summary.checks, effectiveStale, summary.checksCapturedAt)
    : null;
  const showRetry = summary.checks.status === "unavailable" || effectiveStale;
  if (verdictStatus === null && checkStatus === null && errorMessage === null) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1" data-testid="ship-verification-strip">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs leading-snug">
        {verdictStatus !== null ? (
          <span
            className={cn("inline-flex min-w-0 items-center gap-1", TONE_CLASS[verdictStatus.tone])}
            data-testid="ship-verdict"
          >
            <Icon name={verdictStatus.icon} aria-hidden className="size-3.5 shrink-0" />
            <span>{verdictStatus.label}</span>
          </span>
        ) : null}
        {checkStatus !== null ? (
          <span
            className={cn(
              "inline-flex max-w-full min-w-0 items-center gap-1",
              TONE_CLASS[checkStatus.tone],
            )}
            // The label truncates, so the tooltip leads with it whole.
            title={
              checkStatus.tooltip === undefined
                ? checkStatus.label
                : `${checkStatus.label}\n${checkStatus.tooltip}`
            }
            data-testid="ship-checks-badge"
            data-check-status={summary.checks.status}
            data-check-stale={effectiveStale ? "true" : undefined}
          >
            <Icon name={checkStatus.icon} aria-hidden className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate">{checkStatus.label}</span>
          </span>
        ) : null}
        {showRetry ? (
          <CompactButton
            type="button"
            size="xs"
            variant="ghost"
            tone="muted"
            className={cn(TAP, surface.bannerHover, TEXT_ACTION_PRESS, "-ml-1.5 h-6 px-1.5")}
            onClick={onRetry}
          >
            Retry
          </CompactButton>
        ) : null}
      </div>
      {errorMessage !== null ? (
        <p className="m-0 text-xs leading-snug text-warning-text" data-testid="ship-error-reason">
          {errorMessage}
        </p>
      ) : null}
    </div>
  );
}

function formatVerdict(
  verdict: ShipSummary["verdict"],
  rounds: number | null,
): { tone: StatusTone; icon: string; label: string } | null {
  if (verdict === "passed") {
    const roundText = rounds === null ? null : `${rounds} ${rounds === 1 ? "round" : "rounds"}`;
    return {
      tone: "success",
      icon: "Check",
      label: roundText === null ? "Review passed" : `Review passed · ${roundText}`,
    };
  }
  if (verdict === "skipped") {
    return {
      tone: "warning",
      icon: "AlertTriangle",
      label: "Review skipped",
    };
  }
  return null;
}

function formatTime(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function formatChecks(
  checks: ShipChecks,
  stale: boolean,
  capturedAt: number | null,
): {
  tone: StatusTone;
  icon: string;
  label: string;
  tooltip: string | undefined;
} {
  const details =
    checks.items.length === 0
      ? undefined
      : checks.items.map((item) => `${item.name}: ${item.state}`).join("\n");
  const base = baseChecksStatus(checks, details);
  if (!stale || checks.status === "unavailable") return base;
  const stamp = capturedAt === null ? "stale" : `stale · ${formatTime(capturedAt)}`;
  return {
    tone: checks.status === "failed" ? "danger" : "muted",
    icon: base.icon,
    label: `${base.label} (${stamp})`,
    tooltip: base.tooltip
      ? `Live check refresh failed; showing snapshot (${stamp})\n${base.tooltip}`
      : `Live check refresh failed; showing snapshot (${stamp})`,
  };
}

function baseChecksStatus(
  checks: ShipChecks,
  details: string | undefined,
): {
  tone: StatusTone;
  icon: string;
  label: string;
  tooltip: string | undefined;
} {
  switch (checks.status) {
    case "passed":
      return {
        tone: "success",
        icon: "CircleCheck",
        label:
          checks.total > 0
            ? `${checks.total} ${checks.total === 1 ? "check" : "checks"} passed`
            : "Checks passed",
        tooltip: details,
      };
    case "pending":
      return {
        tone: "warning",
        icon: "Clock",
        label:
          checks.total > 0
            ? `${checks.pending}/${checks.total} ${checks.total === 1 ? "check" : "checks"} pending`
            : "Checks pending",
        tooltip: details,
      };
    case "failed": {
      const failedNames = checks.items
        .filter((item) => item.state === "failed")
        .map((item) => item.name);
      const suffix = formatFailedCheckNames(failedNames);
      return {
        tone: "danger",
        icon: "AlertCircle",
        label: `${checks.failed} ${checks.failed === 1 ? "check" : "checks"} failed${suffix}`,
        tooltip: details,
      };
    }
    case "none":
      return { tone: "muted", icon: "Circle", label: "No CI checks", tooltip: undefined };
    case "unavailable":
      return {
        tone: "muted",
        icon: "AlertTriangle",
        label: "Checks unavailable",
        tooltip: undefined,
      };
  }
}

function formatFailedCheckNames(names: readonly string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return ` (${names[0]})`;
  return ` (${names.slice(0, 2).join(", ")}${names.length > 2 ? "…" : ""})`;
}

function CommitsSection({
  commits,
  expanded,
  onToggle,
}: {
  commits: readonly ShipSummary["commits"][number][];
  expanded: boolean;
  onToggle: () => void;
}) {
  const shown = expanded ? commits : commits.slice(0, COMMITS_PREVIEW);
  return (
    <div className="flex min-w-0 flex-col" data-testid="ship-commits">
      <ListHeading
        label="Commits"
        count={commits.length}
        limit={COMMITS_PREVIEW}
        expanded={expanded}
        onToggle={onToggle}
      />
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        {shown.map((commit) => (
          <li
            key={commit.sha}
            className="flex min-w-0 items-baseline gap-2 px-1.5 text-xs leading-snug"
          >
            <span
              className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums"
              title={commit.sha}
            >
              {shortSha(commit.sha)}
            </span>
            <span className="min-w-0 flex-1 truncate text-foreground" title={commit.subject}>
              {commit.subject}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function FilesSection({
  files,
  truncated,
  expanded,
  diffAvailable,
  onToggleExpanded,
  onOpenFile,
}: {
  files: readonly ShipFile[];
  truncated: boolean;
  expanded: boolean;
  diffAvailable: boolean;
  onToggleExpanded: () => void;
  onOpenFile: (path: string) => void;
}) {
  const shown = expanded ? files : files.slice(0, FILES_PREVIEW);
  return (
    <div className="flex min-w-0 flex-col" data-testid="ship-files">
      <ListHeading
        label={truncated ? "Files (first ones)" : "Files"}
        count={files.length}
        limit={FILES_PREVIEW}
        expanded={expanded}
        onToggle={onToggleExpanded}
      />
      <ul
        aria-label="Changed files"
        className="m-0 flex max-h-44 list-none flex-col overflow-y-auto p-0"
      >
        {shown.map((file, index) => (
          <li key={file.path} className={cn("min-w-0", index > 0 && surface.divider)}>
            <FileRow
              file={file}
              diffAvailable={diffAvailable}
              onOpen={() => onOpenFile(file.path)}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

function FileRow({
  file,
  diffAvailable,
  onOpen,
}: {
  file: ShipFile;
  diffAvailable: boolean;
  onOpen: () => void;
}) {
  const status = FILE_STATUS_META[file.status];
  const { dir, name } = splitFilePath(file.path);
  const content = (
    <>
      <span
        className={cn("w-3 shrink-0 text-center font-mono text-2xs font-medium", status.tone)}
        title={status.label}
      >
        <span aria-hidden>{status.letter}</span>
        <span className="sr-only">{status.label}</span>
      </span>
      <span className="flex min-w-0 flex-1 items-baseline font-mono text-xs" title={file.path}>
        {dir !== "" ? (
          <span className="min-w-0 shrink truncate text-muted-foreground">{dir}</span>
        ) : null}
        <span
          className={cn(
            "max-w-full shrink-0 truncate text-foreground",
            file.status === "deleted" && "line-through",
          )}
        >
          {name}
        </span>
      </span>
      {file.binary ? (
        <span className="shrink-0 font-mono text-2xs text-muted-foreground">binary</span>
      ) : (
        <span className="flex shrink-0 items-center gap-1.5 font-mono text-2xs tabular-nums">
          <span
            className={file.additions === 0 ? "text-muted-foreground" : "text-success-foreground"}
          >
            +{file.additions}
          </span>
          <span
            className={file.deletions === 0 ? "text-muted-foreground" : "text-destructive-text"}
          >
            −{file.deletions}
          </span>
        </span>
      )}
      {diffAvailable ? (
        <Icon name="ChevronRight" aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      ) : null}
    </>
  );

  if (!diffAvailable) {
    return <div className="flex min-w-0 items-center gap-2 px-1.5 py-1 text-xs">{content}</div>;
  }
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`Open diff for ${file.path}`}
      className={cn(
        TAP,
        FOCUS_OUTLINE,
        surface.bannerHover,
        "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-sm px-1.5 py-1 text-start text-xs transition-colors motion-reduce:transition-none",
      )}
    >
      {content}
    </button>
  );
}

/**
 * Before any preview is known (an ask from before previews were cached):
 * the reviewed head and verdict if the queue has them, and placeholders the
 * height of each row the loaded ask draws, so it lands without moving the
 * actions below. Touch rows are 44px like their controls: the path line and
 * the counts row. A PR path reserves its title's line too.
 */
function ShipSkeleton({
  head,
  verdict,
  isPr,
}: {
  head: string | null;
  verdict: ShipSummary["verdict"];
  isPr: boolean;
}) {
  const pulse = "animate-pulse rounded bg-muted motion-reduce:animate-none";
  return (
    <div
      className="flex min-w-0 flex-col gap-2"
      aria-busy="true"
      aria-label="Loading ship review"
      data-testid="ship-loading"
    >
      <div className={GROUP}>
        <div className="flex min-w-0 flex-col gap-0.5 text-xs leading-snug">
          <div className="flex h-[1lh] items-center gap-1.5 pointer-coarse:h-11">
            <span className={cn(pulse, "h-3 w-40")} />
            {head !== null ? (
              <span className="font-mono text-muted-foreground">{shortSha(head)}</span>
            ) : null}
          </div>
          {isPr ? (
            <div className="flex h-[1lh] items-center">
              <span className={cn(pulse, "h-3 w-48")} />
            </div>
          ) : null}
        </div>
      </div>
      <div className={GROUP}>
        <div className="flex h-[1lh] items-center gap-3 text-xs leading-snug">
          {verdict !== null ? (
            <span
              className={cn(
                "inline-flex items-center gap-1",
                verdict === "passed" ? TONE_CLASS.success : TONE_CLASS.warning,
              )}
            >
              <Icon
                name={verdict === "passed" ? "Check" : "AlertTriangle"}
                aria-hidden
                className="size-3.5 shrink-0"
              />
              {verdict === "passed" ? "Review passed" : "Review skipped"}
            </span>
          ) : null}
          <span className={cn(pulse, "h-3 w-24")} />
        </div>
        <div className="flex h-6 items-center pointer-coarse:h-11">
          <span className={cn(pulse, "h-3 w-36")} />
        </div>
      </div>
    </div>
  );
}

function UnavailableRow({
  message,
  detail,
  onRetry,
}: {
  message: string;
  detail: string;
  onRetry: () => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1" data-testid="ship-unavailable">
      <div className="flex min-w-0 items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="flex min-w-0 items-start gap-1.5">
          <Icon
            name="AlertTriangle"
            aria-hidden
            className="mt-0.5 size-3.5 shrink-0 text-warning-text"
          />
          <span className="break-words">{message}</span>
        </span>
        <CompactButton
          type="button"
          size="xs"
          variant="ghost"
          tone="muted"
          className={cn(TAP, surface.bannerHover, TEXT_ACTION_PRESS, "-mr-1.5 h-6 shrink-0 px-1.5")}
          onClick={onRetry}
        >
          Retry
        </CompactButton>
      </div>
      {detail.trim() !== "" ? (
        <p className="m-0 text-xs leading-snug text-muted-foreground">{detail}</p>
      ) : null}
    </div>
  );
}

function previewCounts(
  summary: ShipSummary | null,
  preview: ShipSummary | ShipPreview,
): { commitCount: number; fileCount: number } {
  const commitCount =
    summary !== null
      ? summary.commits.length
      : "commits" in preview
        ? preview.commits.length
        : preview.commitCount;
  const fileCount =
    summary !== null
      ? summary.files.length
      : "files" in preview
        ? preview.files.length
        : preview.fileCount;
  return { commitCount, fileCount };
}

function diffHeading(preview: ShipSummary | ShipPreview, showPr: boolean): string {
  if (showPr && preview.pr !== null) {
    return `Ships PR #${preview.pr.number} into ${preview.targetBranch} · ${preview.pr.title}`;
  }
  return preview.path === "direct"
    ? `Ships directly to ${preview.targetBranch}, no PR`
    : `Target ${preview.targetBranch}`;
}

function DiffDialogHeader({
  preview,
  showPr,
  commitCount,
  fileCount,
}: {
  preview: ShipSummary | ShipPreview;
  showPr: boolean;
  commitCount: number;
  fileCount: number;
}) {
  return (
    <DialogHeader className="shrink-0 gap-1.5 border-b border-border px-4 py-3 pr-10">
      <DialogTitle className="truncate text-sm font-medium">
        {diffHeading(preview, showPr)}
      </DialogTitle>
      <DialogDescription className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <span className="font-mono">
          {preview.targetBranch} ← {shortSha(preview.head)}
        </span>
        {commitCount > 0 ? (
          <>
            <span aria-hidden>·</span>
            <span className="tabular-nums">
              {commitCount} {commitCount === 1 ? "commit" : "commits"}
            </span>
          </>
        ) : null}
        <span aria-hidden>·</span>
        <span className="tabular-nums">
          {fileCount} {fileCount === 1 ? "file" : "files"}
        </span>
        <span className="font-mono text-success">+{preview.totalAdditions}</span>
        <span className="font-mono text-destructive">−{preview.totalDeletions}</span>
      </DialogDescription>
      {preview.headMoved !== null ? (
        <HeadMovedAlert moved={preview.headMoved} head={preview.head} />
      ) : null}
    </DialogHeader>
  );
}

function ShipDiffDialog({
  captainId,
  askId,
  summary,
  preview,
  errorMessage,
  caution,
  target,
  onSelectTarget,
  onClose,
  onRetry,
  onAnswer,
  disabled,
}: {
  captainId: string;
  askId: string;
  summary: ShipSummary | null;
  preview: ShipSummary | ShipPreview;
  errorMessage: string | null;
  caution: boolean;
  target: DiffTarget;
  onSelectTarget: (next: DiffTarget) => void;
  onClose: () => void;
  onRetry: () => void;
  onAnswer?: (answer: typeof SHIP_ANSWER | typeof HOLD_ANSWER) => void;
  disabled?: boolean;
}) {
  const path = target.kind === "file" ? target.path : null;
  const input = useMemo(() => ({ captainId, askId, path }), [captainId, askId, path]);
  const diff = useRpcQuery({
    contract: captainContract,
    method: "shipDiff",
    input,
    enabled: target.kind !== "commits",
  });

  const showPr = preview.path !== "direct" && preview.pr !== null;
  const commits = summary?.commits ?? [];
  const files = summary?.files ?? [];
  const { commitCount, fileCount } = previewCounts(summary, preview);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="flex h-[min(85vh,52rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(64rem,calc(100%-3rem))]"
        data-testid="captain-ship-diff-dialog"
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        <DiffDialogHeader
          preview={preview}
          showPr={showPr}
          commitCount={commitCount}
          fileCount={fileCount}
        />

        {files.length > 1 || commitCount > 0 ? (
          <DiffFileTabs
            files={files}
            fileCount={fileCount}
            commitCount={commitCount}
            diffAvailable={preview.diffAvailable}
            target={target}
            onSelectTarget={onSelectTarget}
          />
        ) : null}

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto bg-background p-4">
          {target.kind === "commits" ? (
            <DiffCommitsList
              commits={summary !== null ? commits : null}
              truncated={preview.commitsTruncated}
              errorMessage={errorMessage}
              onRetry={onRetry}
            />
          ) : (
            <DiffDialogBody
              diff={diff}
              isAllFiles={target.kind === "all"}
              onSelectFile={(filePath) => onSelectTarget({ kind: "file", path: filePath })}
            />
          )}
        </div>

        <DiffDialogFooter
          pr={showPr ? preview.pr : null}
          caution={caution}
          disabled={disabled}
          onAnswer={onAnswer}
          onClose={onClose}
        />
      </DialogContent>
    </Dialog>
  );
}

function DiffFileTabs({
  files,
  fileCount,
  commitCount,
  diffAvailable,
  target,
  onSelectTarget,
}: {
  files: readonly ShipFile[];
  fileCount: number;
  commitCount: number;
  diffAvailable: boolean;
  target: DiffTarget;
  onSelectTarget: (next: DiffTarget) => void;
}) {
  return (
    <div
      className={cn(
        HORIZONTAL_SCROLL,
        "flex shrink-0 items-center gap-1 border-b border-border bg-muted/30 px-4 py-1.5",
      )}
      role="tablist"
      aria-label="Diff views"
    >
      {diffAvailable && fileCount > 0 ? (
        <CompactButton
          type="button"
          role="tab"
          size="xs"
          variant={target.kind === "all" ? "default" : "ghost"}
          tone={target.kind === "all" ? "default" : "muted"}
          aria-selected={target.kind === "all"}
          className={cn(TAP, "shrink-0")}
          onClick={() => onSelectTarget({ kind: "all" })}
        >
          All files ({fileCount})
        </CompactButton>
      ) : null}
      {commitCount > 0 ? (
        <CompactButton
          type="button"
          role="tab"
          size="xs"
          variant={target.kind === "commits" ? "default" : "ghost"}
          tone={target.kind === "commits" ? "default" : "muted"}
          aria-selected={target.kind === "commits"}
          className={cn(TAP, "shrink-0")}
          onClick={() => onSelectTarget({ kind: "commits" })}
        >
          Commits ({commitCount})
        </CompactButton>
      ) : null}
      {diffAvailable
        ? files.map((file) => {
            const active = target.kind === "file" && target.path === file.path;
            const { name } = splitFilePath(file.path);
            return (
              <CompactButton
                key={file.path}
                type="button"
                role="tab"
                size="xs"
                variant={active ? "default" : "ghost"}
                tone={active ? "default" : "muted"}
                aria-selected={active}
                title={file.path}
                className={cn(TAP, "max-w-52 shrink-0 font-mono")}
                onClick={() => onSelectTarget({ kind: "file", path: file.path })}
              >
                <span className="truncate">{name}</span>
              </CompactButton>
            );
          })
        : null}
    </div>
  );
}

function DiffCommitsList({
  commits,
  truncated,
  errorMessage,
  onRetry,
}: {
  commits: readonly ShipCommit[] | null;
  truncated: boolean;
  errorMessage: string | null;
  onRetry: () => void;
}) {
  if (commits === null) {
    if (errorMessage !== null) {
      return (
        <Alert variant="destructive" role="alert" data-testid="ship-dialog-commits-error">
          <AlertDescription className="flex items-center justify-between gap-2">
            <span>Couldn’t load commits: {errorMessage}</span>
            <Button size="sm" variant="outline" className={TAP} onClick={onRetry}>
              Retry
            </Button>
          </AlertDescription>
        </Alert>
      );
    }
    return (
      <div className="flex flex-col gap-2" aria-busy="true" aria-label="Loading commits">
        <div className="h-5 w-48 animate-pulse rounded bg-muted motion-reduce:animate-none" />
        <div className="h-5 w-72 animate-pulse rounded bg-muted motion-reduce:animate-none" />
      </div>
    );
  }
  if (commits.length === 0) {
    return (
      <p className="m-0 text-xs text-muted-foreground">No commits recorded in this snapshot.</p>
    );
  }
  return (
    <section
      className={cn(surface.edge, "flex shrink-0 flex-col overflow-hidden rounded-md bg-popover")}
      data-testid="ship-dialog-commits"
    >
      <ul className="m-0 flex list-none flex-col p-0">
        {commits.map((commit, index) => (
          <li
            key={commit.sha}
            className={cn(
              "flex min-w-0 items-baseline gap-2.5 px-3 py-2 text-xs leading-snug",
              index > 0 && surface.divider,
            )}
          >
            <code
              className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums"
              title={commit.sha}
            >
              {shortSha(commit.sha)}
            </code>
            <span className="min-w-0 flex-1 truncate text-foreground" title={commit.subject}>
              {commit.subject}
            </span>
          </li>
        ))}
      </ul>
      {truncated ? (
        <p className={cn(surface.divider, "m-0 px-3 py-1.5 text-2xs text-muted-foreground")}>
          Showing the snapshot’s first {commits.length} commits.
        </p>
      ) : null}
    </section>
  );
}

function DiffDialogBody({
  diff,
  isAllFiles,
  onSelectFile,
}: {
  diff: {
    data:
      | { files: ShipFilePatch[]; truncated: boolean; unavailableReason: string | null }
      | undefined;
    error: { message: string } | null;
    refetch: () => unknown;
  };
  isAllFiles: boolean;
  onSelectFile: (path: string) => void;
}) {
  if (diff.error !== null) {
    return (
      <Alert variant="destructive" role="alert">
        <AlertDescription className="flex items-center justify-between gap-2">
          <span>{diff.error.message}</span>
          <Button size="sm" variant="outline" className={TAP} onClick={() => void diff.refetch()}>
            Retry
          </Button>
        </AlertDescription>
      </Alert>
    );
  }
  if (diff.data === undefined) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true" aria-label="Loading diff">
        <div className="h-6 w-64 animate-pulse rounded bg-muted motion-reduce:animate-none" />
        <div className="h-48 w-full animate-pulse rounded-md bg-muted motion-reduce:animate-none" />
      </div>
    );
  }
  if (diff.data.unavailableReason !== null && diff.data.files.length === 0) {
    return (
      <Alert variant="destructive" role="alert">
        <AlertDescription>{diff.data.unavailableReason}</AlertDescription>
      </Alert>
    );
  }
  return (
    <>
      {diff.data.truncated ? (
        <Alert role="none" className="shrink-0 px-3 py-2 text-xs">
          <AlertDescription className="text-xs">
            Large diff: some files were skipped from the combined view. Pick a file tab above to
            load its patch.
          </AlertDescription>
        </Alert>
      ) : null}
      {diff.data.files.map((file, index) => (
        <LazyDiffFileCard
          key={file.path}
          file={file}
          eager={!isAllFiles || index < EAGER_DIFF_CARDS}
          onOpenSingle={() => onSelectFile(file.path)}
        />
      ))}
    </>
  );
}

function DiffDialogFooter({
  pr,
  caution,
  disabled,
  onAnswer,
  onClose,
}: {
  pr: ShipSummary["pr"];
  caution: boolean;
  disabled?: boolean;
  onAnswer?: (answer: typeof SHIP_ANSWER | typeof HOLD_ANSWER) => void;
  onClose: () => void;
}) {
  return (
    <DialogFooter className="shrink-0 items-center justify-between border-t border-border px-4 py-2.5 sm:justify-between">
      <div className="flex items-center gap-2">
        {pr !== null ? (
          <GithubPrLink
            pr={pr}
            className={cn(
              TAP,
              "inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline",
            )}
          >
            <Icon name="ExternalLink" aria-hidden className="size-3.5" />
            <span>Open PR #{pr.number}</span>
          </GithubPrLink>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        {onAnswer && !disabled ? (
          <>
            <Button
              type="button"
              size="sm"
              variant={caution ? "outline" : "default"}
              className={TAP}
              onClick={() => {
                onAnswer(SHIP_ANSWER);
                onClose();
              }}
            >
              <Icon name="GitMerge" aria-hidden data-icon="inline-start" className="size-3.5!" />
              {SHIP_ANSWER}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={TAP}
              onClick={() => {
                onAnswer(HOLD_ANSWER);
                onClose();
              }}
            >
              Don’t ship
            </Button>
          </>
        ) : null}
        <Button type="button" size="sm" variant="ghost" className={TAP} onClick={onClose}>
          Close
        </Button>
      </div>
    </DialogFooter>
  );
}

/** Lazy-mounts offscreen diff cards in the "All files" view via IntersectionObserver. */
function LazyDiffFileCard({
  file,
  eager,
  onOpenSingle,
}: {
  file: ShipFilePatch;
  eager: boolean;
  onOpenSingle: () => void;
}) {
  const [mounted, setMounted] = useState(
    () => eager || typeof IntersectionObserver === "undefined",
  );
  const holderRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (mounted) return;
    const node = holderRef.current;
    if (node === null || typeof IntersectionObserver === "undefined") {
      setMounted(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setMounted(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [mounted]);

  if (!mounted) {
    return (
      <div
        ref={holderRef}
        className={cn(surface.edge, "h-28 shrink-0 rounded-md bg-muted/30")}
        aria-label={`Pending diff of ${file.path}`}
      />
    );
  }
  return <DiffFileCard file={file} onOpenSingle={onOpenSingle} />;
}

function DiffFileCard({ file, onOpenSingle }: { file: ShipFilePatch; onOpenSingle: () => void }) {
  const status = FILE_STATUS_META[file.status];
  const { dir, name } = splitFilePath(file.path);
  return (
    <section
      className={cn(
        surface.edge,
        "flex min-w-0 shrink-0 flex-col overflow-hidden rounded-md bg-popover",
      )}
      aria-label={`Diff of ${file.path}`}
    >
      <header className="flex min-w-0 items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-xs">
        <div className="flex min-w-0 items-baseline gap-2 font-mono" title={file.path}>
          <span className={cn("shrink-0 font-medium", status.tone)} title={status.label}>
            {status.letter}
          </span>
          <span className="flex min-w-0 items-baseline">
            {file.previousPath !== null ? (
              <span className="min-w-0 shrink truncate text-muted-foreground">
                {file.previousPath} →{" "}
              </span>
            ) : null}
            {dir !== "" ? (
              <span className="min-w-0 shrink truncate text-muted-foreground">{dir}</span>
            ) : null}
            <span className="shrink-0 text-foreground">{name}</span>
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2 font-mono text-2xs tabular-nums">
          {file.binary ? (
            <span className="text-muted-foreground">binary</span>
          ) : (
            <>
              <span className="text-success">+{file.additions}</span>
              <span className="text-destructive">−{file.deletions}</span>
            </>
          )}
        </div>
      </header>
      <DiffFileBody file={file} onOpenSingle={onOpenSingle} />
    </section>
  );
}

function DiffFileBody({ file, onOpenSingle }: { file: ShipFilePatch; onOpenSingle: () => void }) {
  if (file.binary) {
    return (
      <p className="m-0 px-3 py-2 text-xs text-muted-foreground">
        Binary file: no text diff available.
      </p>
    );
  }
  if (file.patch !== null && file.patch.trim() !== "") {
    return (
      <div className="min-w-0 overflow-x-auto bg-background text-xs">
        <HostDiff patch={file.patch} path={file.path} view="unified" overflow="scroll" />
      </div>
    );
  }
  if (file.unavailableReason !== null) {
    return (
      <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-muted-foreground">
        <span>{file.unavailableReason}</span>
        {file.truncated ? (
          <CompactButton
            type="button"
            size="xs"
            variant="outline"
            className={TAP}
            onClick={onOpenSingle}
          >
            Load file diff
          </CompactButton>
        ) : null}
      </div>
    );
  }
  return (
    <p className="m-0 px-3 py-2 text-xs text-muted-foreground">
      No line changes (mode or rename only).
    </p>
  );
}

function splitFilePath(path: string): { dir: string; name: string } {
  const index = path.lastIndexOf("/");
  if (index <= 0) return { dir: "", name: path };
  return { dir: path.slice(0, index + 1), name: path.slice(index + 1) };
}
