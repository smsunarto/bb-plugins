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
  UrlLink,
  experimental_useRpcQuery as useRpcQuery,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { surface } from "@bb-plugins/ui/surface";
import type { AskItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import {
  HOLD_ANSWER,
  SHIP_ANSWER,
  type ShipChecks,
  type ShipCommit,
  type ShipFile,
  type ShipFilePatch,
  type ShipFileStatus,
  type ShipHeadMoved,
  type ShipLinks,
  type ShipPreview,
  type ShipReviewResult,
  type ShipSummary,
} from "../contract/ship.ts";
import { HORIZONTAL_SCROLL, TAP } from "./banner-tokens.ts";
import { ShipLinksCard } from "./ship-links-card.tsx";
import { Alert, AlertDescription } from "./components/ui/alert.tsx";
import { Badge, type BadgeProps } from "./components/ui/badge.tsx";
import { Button, CompactButton } from "./components/ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./components/ui/dialog.tsx";
import { Icon } from "./components/ui/icon.tsx";
import { cn } from "./lib/utils.ts";

const COMMITS_PREVIEW = 4;
const FILES_PREVIEW = 6;
const EAGER_DIFF_CARDS = 3;

const FILE_STATUS_META: Readonly<
  Record<ShipFileStatus, { letter: string; label: string; tone: string }>
> = {
  added: { letter: "A", label: "Added", tone: "text-success" },
  modified: { letter: "M", label: "Modified", tone: "text-warning-text" },
  deleted: { letter: "D", label: "Deleted", tone: "text-destructive" },
  renamed: { letter: "R", label: "Renamed", tone: "text-muted-foreground" },
  copied: { letter: "C", label: "Copied", tone: "text-muted-foreground" },
};

type DiffTarget = { kind: "all" } | { kind: "commits" } | { kind: "file"; path: string };

function pickFocusReturnTarget(
  trigger: HTMLElement | null,
  desktopViewDiff: HTMLButtonElement | null,
  mobileViewDiff: HTMLButtonElement | null,
): HTMLElement | null {
  if (trigger?.isConnected && trigger !== document.body) return trigger;
  if (desktopViewDiff?.isConnected && desktopViewDiff.offsetParent !== null) return desktopViewDiff;
  if (mobileViewDiff?.isConnected && mobileViewDiff.offsetParent !== null) return mobileViewDiff;
  return desktopViewDiff ?? mobileViewDiff;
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
  const desktopViewDiffRef = useRef<HTMLButtonElement | null>(null);
  const mobileViewDiffRef = useRef<HTMLButtonElement | null>(null);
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
      const target = pickFocusReturnTarget(
        returnFocusRef.current,
        desktopViewDiffRef.current,
        mobileViewDiffRef.current,
      );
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
        <ShipSkeleton head={head} verdict={verdict} />
      ) : preview !== null ? (
        <ShipAskLoaded
          captainId={captainId}
          item={item}
          preview={preview}
          summary={summary}
          liveLinks={review.data?.links}
          errorMessage={errorMessage}
          caution={caution}
          showAllCommits={showAllCommits}
          showAllFiles={showAllFiles}
          diffTarget={diffTarget}
          desktopViewDiffRef={desktopViewDiffRef}
          mobileViewDiffRef={mobileViewDiffRef}
          onToggleCommits={() => setShowAllCommits((value) => !value)}
          onToggleFiles={() => setShowAllFiles((value) => !value)}
          onSelectDiff={selectDiff}
          onRetry={() => void review.refetch()}
          onAnswer={onAnswer}
          disabled={disabled}
        />
      ) : (
        <>
          <ShipLinksCard
            captainId={captainId}
            item={item}
            preview={null}
            liveLinks={review.data?.links}
          />
          <UnavailableRow
            message={errorMessage ?? "Ship review details unavailable"}
            detail={item.detail}
            onRetry={() => void review.refetch()}
          />
        </>
      )}
    </div>
  );
}

function ShipAskLoaded({
  captainId,
  item,
  preview,
  summary,
  liveLinks,
  errorMessage,
  caution,
  showAllCommits,
  showAllFiles,
  diffTarget,
  desktopViewDiffRef,
  mobileViewDiffRef,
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
  liveLinks: ShipLinks | undefined;
  errorMessage: string | null;
  caution: boolean;
  showAllCommits: boolean;
  showAllFiles: boolean;
  diffTarget: DiffTarget | null;
  desktopViewDiffRef: RefObject<HTMLButtonElement | null>;
  mobileViewDiffRef: RefObject<HTMLButtonElement | null>;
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
      <ShipHeaderLine summary={preview} />
      <VerificationStrip summary={preview} errorMessage={errorMessage} onRetry={onRetry} />
      <ShipLinksCard captainId={captainId} item={item} preview={preview} liveLinks={liveLinks} />
      {preview.headMoved !== null ? (
        <HeadMovedAlert moved={preview.headMoved} head={preview.head} hasFiles={fileCount > 0} />
      ) : null}
      {hasChanges ? (
        <>
          <CompactMobileSummaryBar
            commitCount={commitCount}
            commitsTruncated={preview.commitsTruncated}
            fileCount={fileCount}
            filesTruncated={preview.filesTruncated}
            totalAdditions={preview.totalAdditions}
            totalDeletions={preview.totalDeletions}
            diffAvailable={preview.diffAvailable}
            viewDiffRef={mobileViewDiffRef}
            onOpenAll={openAll}
            onOpenCommits={() => onSelectDiff({ kind: "commits" })}
          />
          <DesktopWorkArea
            preview={preview}
            summary={summary}
            commitCount={commitCount}
            fileCount={fileCount}
            errorMessage={errorMessage}
            showAllCommits={showAllCommits}
            showAllFiles={showAllFiles}
            viewDiffRef={desktopViewDiffRef}
            onToggleCommits={onToggleCommits}
            onToggleFiles={onToggleFiles}
            onOpenAll={openAll}
            onOpenFile={(path) => onSelectDiff({ kind: "file", path })}
            onRetry={onRetry}
          />
        </>
      ) : errorMessage !== null ? (
        <UnavailableRow message={errorMessage} detail={item.detail} onRetry={onRetry} />
      ) : (
        <p className="m-0 text-xs leading-snug text-muted-foreground">
          No file changes between <code className="font-mono">{preview.targetBranch}</code> and{" "}
          <code className="font-mono">{shortSha(preview.head)}</code>.
        </p>
      )}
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

function DesktopWorkArea({
  preview,
  summary,
  commitCount,
  fileCount,
  errorMessage,
  showAllCommits,
  showAllFiles,
  viewDiffRef,
  onToggleCommits,
  onToggleFiles,
  onOpenAll,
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
  viewDiffRef: RefObject<HTMLButtonElement | null>;
  onToggleCommits: () => void;
  onToggleFiles: () => void;
  onOpenAll: () => void;
  onOpenFile: (path: string) => void;
  onRetry: () => void;
}) {
  if (summary !== null) {
    return (
      <DesktopWorkList
        summary={summary}
        showAllCommits={showAllCommits}
        showAllFiles={showAllFiles}
        viewDiffRef={viewDiffRef}
        onToggleCommits={onToggleCommits}
        onToggleFiles={onToggleFiles}
        onOpenAll={onOpenAll}
        onOpenFile={onOpenFile}
      />
    );
  }
  if (errorMessage !== null) {
    return (
      <DesktopWorkListError
        commitCount={commitCount}
        commitsTruncated={preview.commitsTruncated}
        fileCount={fileCount}
        filesTruncated={preview.filesTruncated}
        totalAdditions={preview.totalAdditions}
        totalDeletions={preview.totalDeletions}
        diffAvailable={preview.diffAvailable}
        errorMessage={errorMessage}
        viewDiffRef={viewDiffRef}
        onOpenAll={onOpenAll}
        onRetry={onRetry}
      />
    );
  }
  return (
    <DesktopWorkListSkeleton
      commitCount={commitCount}
      commitsTruncated={preview.commitsTruncated}
      fileCount={fileCount}
      filesTruncated={preview.filesTruncated}
      totalAdditions={preview.totalAdditions}
      totalDeletions={preview.totalDeletions}
      diffAvailable={preview.diffAvailable}
      viewDiffRef={viewDiffRef}
      onOpenAll={onOpenAll}
    />
  );
}

/** Shared head-moved warning used by both the banner card and the diff dialog. */
function HeadMovedAlert({
  moved,
  head,
  hasFiles,
  inDialog = false,
}: {
  moved: ShipHeadMoved;
  head: string;
  hasFiles: boolean;
  inDialog?: boolean;
}) {
  const actor = moved.source === "pr" ? "PR" : "Branch";
  const tail = inDialog
    ? ` — this diff shows only reviewed ${shortSha(head)}.`
    : hasFiles
      ? ` · showing reviewed ${shortSha(head)} only`
      : ` · reviewed ${shortSha(head)} needs re-review`;
  return (
    <Alert
      variant="warning"
      role="none"
      className={cn("px-2.5 py-1.5 text-xs", inDialog && "mt-1")}
    >
      <Icon name="AlertTriangle" aria-hidden className="size-3.5 shrink-0" />
      <AlertDescription className="text-xs leading-snug">
        {actor} moved to <code className="font-mono">{shortSha(moved.currentHead)}</code>
        {tail}
      </AlertDescription>
    </Alert>
  );
}

/** Compact single-row summary shown on phones (`max-sm`) so commits/files open inside the dialog. */
function CompactMobileSummaryBar({
  commitCount,
  commitsTruncated,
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
  commitsTruncated: boolean;
  fileCount: number;
  filesTruncated: boolean;
  totalAdditions: number;
  totalDeletions: number;
  diffAvailable: boolean;
  viewDiffRef: RefObject<HTMLButtonElement | null>;
  onOpenAll: () => void;
  onOpenCommits: () => void;
}) {
  return (
    <div
      className={cn(
        surface.edge,
        "hidden items-center justify-between gap-2 rounded-md bg-background px-2.5 py-1.5 text-2xs tabular-nums max-sm:flex",
      )}
      data-testid="ship-mobile-summary"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
        {commitCount > 0 ? (
          <CompactButton
            type="button"
            size="xs"
            variant="ghost"
            tone="muted"
            className={cn(TAP, surface.bannerHover, "-ml-1.5 h-5 px-1.5 text-2xs font-normal")}
            onClick={onOpenCommits}
          >
            {commitCount}
            {commitsTruncated ? "+" : ""} {commitCount === 1 ? "commit" : "commits"}
          </CompactButton>
        ) : null}
        <span className="font-medium text-muted-foreground">
          {fileCount}
          {filesTruncated ? "+" : ""} {fileCount === 1 ? "file" : "files"}
        </span>
        <span className="font-mono text-success">+{totalAdditions}</span>
        <span className="font-mono text-destructive">−{totalDeletions}</span>
      </div>
      {diffAvailable || commitCount > 0 ? (
        <CompactButton
          ref={viewDiffRef}
          type="button"
          size="xs"
          variant="outline"
          className={cn(TAP, surface.bannerHover, "shrink-0 gap-1 px-2 text-2xs")}
          onClick={diffAvailable ? onOpenAll : onOpenCommits}
        >
          <Icon name="FileDiff" aria-hidden className="size-3!" />
          <span>View diff</span>
        </CompactButton>
      ) : null}
    </div>
  );
}

/** Desktop work-list error panel shown when `shipReview` fails while a preview exists (never stays on a skeleton). */
function DesktopWorkListError({
  commitCount,
  commitsTruncated,
  fileCount,
  filesTruncated,
  totalAdditions,
  totalDeletions,
  diffAvailable,
  errorMessage,
  viewDiffRef,
  onOpenAll,
  onRetry,
}: {
  commitCount: number;
  commitsTruncated: boolean;
  fileCount: number;
  filesTruncated: boolean;
  totalAdditions: number;
  totalDeletions: number;
  diffAvailable: boolean;
  errorMessage: string;
  viewDiffRef: RefObject<HTMLButtonElement | null>;
  onOpenAll: () => void;
  onRetry: () => void;
}) {
  return (
    <div
      className={cn(
        surface.edge,
        "flex min-w-0 flex-col overflow-hidden rounded-md bg-background max-sm:hidden",
      )}
      data-testid="ship-worklist-error"
    >
      <div className="flex min-w-0 items-center justify-between gap-2 px-2.5 py-1.5 text-2xs tabular-nums">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-muted-foreground">
            {commitCount}
            {commitsTruncated ? "+" : ""} {commitCount === 1 ? "commit" : "commits"}
          </span>
          <span aria-hidden className="text-muted-foreground">
            ·
          </span>
          <span className="font-medium text-muted-foreground">
            {fileCount}
            {filesTruncated ? "+" : ""} {fileCount === 1 ? "file" : "files"}
          </span>
          <span className="font-mono text-success">+{totalAdditions}</span>
          <span className="font-mono text-destructive">−{totalDeletions}</span>
        </div>
        {diffAvailable ? (
          <CompactButton
            ref={viewDiffRef}
            type="button"
            size="xs"
            variant="outline"
            className={cn(TAP, surface.bannerHover, "h-5 gap-1 px-1.5 text-2xs")}
            onClick={onOpenAll}
          >
            <Icon name="FileDiff" aria-hidden className="size-3!" />
            <span>View diff</span>
          </CompactButton>
        ) : null}
      </div>
      <div
        className={cn(
          surface.divider,
          "flex items-center justify-between gap-2 px-2.5 py-2 text-xs text-muted-foreground",
        )}
      >
        <span className="min-w-0 truncate">Couldn’t load commits and files: {errorMessage}</span>
        <CompactButton
          type="button"
          size="xs"
          variant="outline"
          className={cn(TAP, surface.bannerHover, "h-5 shrink-0 px-1.5 text-2xs")}
          onClick={onRetry}
        >
          Retry
        </CompactButton>
      </div>
    </div>
  );
}

/**
 * Desktop work-list placeholder shown immediately from `ShipPreview` before `shipReview` resolves.
 * Reserves the exact commit and file row count so hydrating `DesktopWorkList` causes no layout jump.
 */
function DesktopWorkListSkeleton({
  commitCount,
  commitsTruncated,
  fileCount,
  filesTruncated,
  totalAdditions,
  totalDeletions,
  diffAvailable,
  viewDiffRef,
  onOpenAll,
}: {
  commitCount: number;
  commitsTruncated: boolean;
  fileCount: number;
  filesTruncated: boolean;
  totalAdditions: number;
  totalDeletions: number;
  diffAvailable: boolean;
  viewDiffRef: RefObject<HTMLButtonElement | null>;
  onOpenAll: () => void;
}) {
  const commitRows = Math.min(commitCount, COMMITS_PREVIEW);
  const fileRows = Math.min(fileCount, FILES_PREVIEW);
  return (
    <div
      className={cn(
        surface.edge,
        "flex min-w-0 flex-col overflow-hidden rounded-md bg-background max-sm:hidden",
      )}
      data-testid="ship-worklist-skeleton"
      aria-busy="true"
    >
      {commitRows > 0 ? (
        <div className="flex min-w-0 flex-col px-2.5 py-1.5">
          <div className="mb-1 flex items-center justify-between gap-2 text-2xs font-medium text-muted-foreground">
            <span>
              {commitCount}
              {commitsTruncated ? "+" : ""} {commitCount === 1 ? "commit" : "commits"}
            </span>
            {commitCount > COMMITS_PREVIEW ? <span aria-hidden className="h-5" /> : null}
          </div>
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {Array.from({ length: commitRows }, (_, index) => (
              <li
                key={`c-${index}`}
                className="flex min-w-0 items-baseline gap-2 text-xs leading-snug"
              >
                <span className="w-12 shrink-0 animate-pulse rounded bg-muted font-mono text-2xs">
                  &nbsp;
                </span>
                <span className="min-w-0 flex-1 animate-pulse rounded bg-muted">&nbsp;</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {fileRows > 0 ? (
        <div className={cn(commitRows > 0 && surface.divider, "flex min-w-0 flex-col")}>
          <div className="flex min-w-0 items-center justify-between gap-2 px-2.5 py-1.5">
            <div className="flex min-w-0 items-center gap-2 text-2xs tabular-nums">
              <span className="font-medium text-muted-foreground">
                {fileCount}
                {filesTruncated ? "+" : ""} {fileCount === 1 ? "file" : "files"}
              </span>
              <span className="font-mono text-success">+{totalAdditions}</span>
              <span className="font-mono text-destructive">−{totalDeletions}</span>
            </div>
            {diffAvailable ? (
              <CompactButton
                ref={viewDiffRef}
                type="button"
                size="xs"
                variant="outline"
                className={cn(TAP, surface.bannerHover, "h-5 gap-1 px-1.5 text-2xs")}
                onClick={onOpenAll}
              >
                <Icon name="FileDiff" aria-hidden className="size-3!" />
                <span>View diff</span>
              </CompactButton>
            ) : null}
          </div>
          <ul className="m-0 flex max-h-44 list-none flex-col overflow-y-auto p-0">
            {Array.from({ length: fileRows }, (_, index) => (
              <li key={`f-${index}`} className={cn("min-w-0", index > 0 && surface.divider)}>
                <div className="flex min-w-0 items-center gap-2 px-2.5 py-1 text-xs">
                  <span className="w-3 shrink-0 animate-pulse rounded bg-muted text-2xs">
                    &nbsp;
                  </span>
                  <span className="min-w-0 flex-1 animate-pulse rounded bg-muted">&nbsp;</span>
                  <span className="w-12 shrink-0 animate-pulse rounded bg-muted text-2xs">
                    &nbsp;
                  </span>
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
  viewDiffRef,
  onToggleCommits,
  onToggleFiles,
  onOpenAll,
  onOpenFile,
}: {
  summary: ShipSummary;
  showAllCommits: boolean;
  showAllFiles: boolean;
  viewDiffRef: RefObject<HTMLButtonElement | null>;
  onToggleCommits: () => void;
  onToggleFiles: () => void;
  onOpenAll: () => void;
  onOpenFile: (path: string) => void;
}) {
  return (
    <div
      className={cn(
        surface.edge,
        "flex min-w-0 flex-col overflow-hidden rounded-md bg-background max-sm:hidden",
      )}
    >
      {summary.commits.length > 0 ? (
        <CommitsSection
          commits={summary.commits}
          truncated={summary.commitsTruncated}
          expanded={showAllCommits}
          onToggle={onToggleCommits}
        />
      ) : null}
      {summary.files.length > 0 ? (
        <FilesSection
          files={summary.files}
          truncated={summary.filesTruncated}
          totalAdditions={summary.totalAdditions}
          totalDeletions={summary.totalDeletions}
          hasCommitsAbove={summary.commits.length > 0}
          expanded={showAllFiles}
          diffAvailable={summary.diffAvailable}
          viewDiffRef={viewDiffRef}
          onToggleExpanded={onToggleFiles}
          onOpenAll={onOpenAll}
          onOpenFile={onOpenFile}
        />
      ) : null}
    </div>
  );
}

function ShipHeaderLine({ summary }: { summary: ShipSummary | ShipPreview }) {
  const { path, pr, targetBranch, head } = summary;
  const isDirect = path === "direct";
  const showPr = !isDirect && pr !== null;
  return (
    <div
      className="flex min-w-0 flex-col gap-0.5 text-xs leading-snug"
      data-testid="ship-path-line"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {showPr ? (
          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
            <Icon
              name="GitPullRequest"
              aria-hidden
              className="size-3.5 shrink-0 text-muted-foreground"
            />
            <span>
              Ships{" "}
              <UrlLink
                href={pr.url}
                className={cn(
                  TAP,
                  "inline-flex items-center font-mono tabular-nums underline-offset-2 hover:underline",
                )}
                title={`Open PR #${pr.number}: ${pr.title}`}
              >
                PR #{pr.number}
              </UrlLink>{" "}
              into <code className="font-mono">{targetBranch}</code>
            </span>
          </span>
        ) : isDirect ? (
          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
            <Icon
              name="GitBranch"
              aria-hidden
              className="size-3.5 shrink-0 text-muted-foreground"
            />
            <span>
              Ships directly to <code className="font-mono">{targetBranch}</code>, no PR
            </span>
          </span>
        ) : (
          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
            <Icon
              name="GitBranch"
              aria-hidden
              className="size-3.5 shrink-0 text-muted-foreground"
            />
            <span>
              Target <code className="font-mono">{targetBranch}</code>
            </span>
          </span>
        )}
        {showPr && pr.state === "draft" ? (
          <Badge variant="outline" size="sm">
            Draft
          </Badge>
        ) : null}
        <span className="inline-flex shrink-0 items-center gap-1 font-mono text-2xs text-muted-foreground">
          <span aria-hidden>·</span>
          <span title={head} data-testid="ship-head-sha">
            {shortSha(head)}
          </span>
        </span>
      </div>
      {showPr ? (
        <UrlLink
          href={pr.url}
          className={cn(
            TAP,
            "inline-flex min-w-0 items-center truncate pl-5 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline",
          )}
          title={`Open PR #${pr.number}: ${pr.title}`}
        >
          <span className="truncate">{pr.title}</span>
        </UrlLink>
      ) : null}
    </div>
  );
}

function VerificationStrip({
  summary,
  errorMessage,
  onRetry,
}: {
  summary: ShipSummary | ShipPreview;
  errorMessage: string | null;
  onRetry: () => void;
}) {
  const verdictBadge = formatVerdict(summary.verdict, summary.reviewRounds);
  const effectiveStale = summary.checksStale || errorMessage !== null;
  const checkBadge = formatChecks(summary.checks, effectiveStale, summary.checksCapturedAt);
  const showRetry = summary.checks.status === "unavailable" || effectiveStale;
  return (
    <div className="flex min-w-0 flex-col gap-1" data-testid="ship-verification-strip">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {verdictBadge !== null ? (
          <Badge variant={verdictBadge.variant} size="sm" className="gap-1">
            <Icon name={verdictBadge.icon} aria-hidden className="size-3 shrink-0" />
            <span>{verdictBadge.label}</span>
          </Badge>
        ) : null}
        <Badge
          variant={checkBadge.variant}
          size="sm"
          className="gap-1"
          title={checkBadge.tooltip}
          data-testid="ship-checks-badge"
          data-check-status={summary.checks.status}
          data-check-stale={effectiveStale ? "true" : undefined}
        >
          <Icon name={checkBadge.icon} aria-hidden className="size-3 shrink-0" />
          <span>{checkBadge.label}</span>
        </Badge>
        {showRetry ? (
          <CompactButton
            type="button"
            size="xs"
            variant="ghost"
            tone="muted"
            className={cn(TAP, surface.bannerHover, "h-5 px-1.5 text-2xs")}
            onClick={onRetry}
          >
            Retry
          </CompactButton>
        ) : null}
      </div>
      {errorMessage !== null ? (
        <p className="m-0 text-2xs leading-snug text-warning-text" data-testid="ship-error-reason">
          {errorMessage}
        </p>
      ) : null}
    </div>
  );
}

function formatVerdict(
  verdict: ShipSummary["verdict"],
  rounds: number | null,
): { variant: BadgeProps["variant"]; icon: string; label: string } | null {
  if (verdict === "passed") {
    const roundText = rounds === null ? null : `${rounds} ${rounds === 1 ? "round" : "rounds"}`;
    return {
      variant: "success",
      icon: "Check",
      label: roundText === null ? "Review passed" : `Review passed · ${roundText}`,
    };
  }
  if (verdict === "skipped") {
    return {
      variant: "warning",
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
  variant: BadgeProps["variant"];
  icon: string;
  label: string;
  tooltip: string | undefined;
} {
  const details =
    checks.items.length === 0
      ? undefined
      : checks.items.map((item) => `${item.name}: ${item.state}`).join("\n");
  const base = baseChecksBadge(checks, details);
  if (!stale || checks.status === "unavailable") return base;
  const stamp = capturedAt === null ? "stale" : `stale · ${formatTime(capturedAt)}`;
  return {
    variant: checks.status === "failed" ? "danger" : "outline",
    icon: base.icon,
    label: `${base.label} (${stamp})`,
    tooltip: base.tooltip
      ? `Live check refresh failed; showing snapshot (${stamp})\n${base.tooltip}`
      : `Live check refresh failed; showing snapshot (${stamp})`,
  };
}

function baseChecksBadge(
  checks: ShipChecks,
  details: string | undefined,
): {
  variant: BadgeProps["variant"];
  icon: string;
  label: string;
  tooltip: string | undefined;
} {
  switch (checks.status) {
    case "passed":
      return {
        variant: "success",
        icon: "CircleCheck",
        label:
          checks.total > 0
            ? `${checks.total} ${checks.total === 1 ? "check" : "checks"} passed`
            : "Checks passed",
        tooltip: details,
      };
    case "pending":
      return {
        variant: "warning",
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
        variant: "danger",
        icon: "AlertCircle",
        label: `${checks.failed} ${checks.failed === 1 ? "check" : "checks"} failed${suffix}`,
        tooltip: details,
      };
    }
    case "none":
      return { variant: "outline", icon: "Circle", label: "No CI checks", tooltip: undefined };
    case "unavailable":
      return {
        variant: "outline",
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
  truncated,
  expanded,
  onToggle,
}: {
  commits: readonly ShipSummary["commits"][number][];
  truncated: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  const shown = expanded ? commits : commits.slice(0, COMMITS_PREVIEW);
  return (
    <div className="flex min-w-0 flex-col px-2.5 py-1.5" data-testid="ship-commits">
      <div className="mb-1 flex items-center justify-between gap-2 text-2xs font-medium text-muted-foreground">
        <span>
          {commits.length}
          {truncated ? "+" : ""} {commits.length === 1 ? "commit" : "commits"}
        </span>
        {commits.length > COMMITS_PREVIEW ? (
          <CompactButton
            type="button"
            size="xs"
            variant="ghost"
            tone="muted"
            className={cn(TAP, surface.bannerHover, "h-5 px-1.5 text-2xs font-normal")}
            onClick={onToggle}
          >
            {expanded ? "Show fewer" : `Show all ${commits.length}`}
          </CompactButton>
        ) : null}
      </div>
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        {shown.map((commit) => (
          <li key={commit.sha} className="flex min-w-0 items-baseline gap-2 text-xs leading-snug">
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
  totalAdditions,
  totalDeletions,
  hasCommitsAbove,
  expanded,
  diffAvailable,
  viewDiffRef,
  onToggleExpanded,
  onOpenAll,
  onOpenFile,
}: {
  files: readonly ShipFile[];
  truncated: boolean;
  totalAdditions: number;
  totalDeletions: number;
  hasCommitsAbove: boolean;
  expanded: boolean;
  diffAvailable: boolean;
  viewDiffRef: RefObject<HTMLButtonElement | null>;
  onToggleExpanded: () => void;
  onOpenAll: () => void;
  onOpenFile: (path: string) => void;
}) {
  const shown = expanded ? files : files.slice(0, FILES_PREVIEW);
  return (
    <div
      className={cn(hasCommitsAbove && surface.divider, "flex min-w-0 flex-col")}
      data-testid="ship-files"
    >
      <div className="flex min-w-0 items-center justify-between gap-2 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-2 text-2xs tabular-nums">
          <span className="font-medium text-muted-foreground">
            {files.length}
            {truncated ? "+" : ""} {files.length === 1 ? "file" : "files"}
          </span>
          <span className="font-mono text-success">+{totalAdditions}</span>
          <span className="font-mono text-destructive">−{totalDeletions}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {files.length > FILES_PREVIEW ? (
            <CompactButton
              type="button"
              size="xs"
              variant="ghost"
              tone="muted"
              className={cn(TAP, surface.bannerHover, "h-5 px-1.5 text-2xs font-normal")}
              onClick={onToggleExpanded}
            >
              {expanded ? "Show fewer" : `Show all ${files.length}`}
            </CompactButton>
          ) : null}
          {diffAvailable ? (
            <CompactButton
              ref={viewDiffRef}
              type="button"
              size="xs"
              variant="outline"
              className={cn(TAP, surface.bannerHover, "h-5 gap-1 px-1.5 text-2xs")}
              onClick={onOpenAll}
            >
              <Icon name="FileDiff" aria-hidden className="size-3!" />
              <span>View diff</span>
            </CompactButton>
          ) : null}
        </div>
      </div>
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
          <span className={file.additions === 0 ? "text-muted-foreground" : "text-success"}>
            +{file.additions}
          </span>
          <span className={file.deletions === 0 ? "text-muted-foreground" : "text-destructive"}>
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
    return <div className="flex min-w-0 items-center gap-2 px-2.5 py-1 text-xs">{content}</div>;
  }
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`Open diff for ${file.path}`}
      className={cn(
        TAP,
        surface.bannerHover,
        "flex w-full min-w-0 cursor-pointer items-center gap-2 px-2.5 py-1 text-start text-xs transition-colors focus-visible:outline-1",
      )}
    >
      {content}
    </button>
  );
}

function ShipSkeleton({ head, verdict }: { head: string | null; verdict: ShipSummary["verdict"] }) {
  return (
    <div
      className="flex min-w-0 flex-col gap-1.5"
      aria-busy="true"
      aria-label="Loading ship review"
      data-testid="ship-loading"
    >
      <div className="flex items-center gap-2">
        {verdict !== null ? (
          <Badge variant={verdict === "passed" ? "success" : "warning"} size="sm">
            {verdict === "passed" ? "Review passed" : "Review skipped"}
          </Badge>
        ) : null}
        {head !== null ? (
          <span className="font-mono text-2xs text-muted-foreground">{shortSha(head)}</span>
        ) : null}
        <span className="h-4 w-28 animate-pulse rounded bg-muted" />
      </div>
      <div className="h-12 w-full animate-pulse rounded-md bg-muted/60" />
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
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="ship-unavailable">
      <div className="flex min-w-0 items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="flex min-w-0 items-center gap-1.5">
          <Icon name="AlertTriangle" aria-hidden className="size-3.5 shrink-0 text-warning-text" />
          <span className="break-words">{message}</span>
        </span>
        <CompactButton
          type="button"
          size="xs"
          variant="outline"
          className={cn(TAP, surface.bannerHover, "h-5 shrink-0 px-1.5 text-2xs")}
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
        <HeadMovedAlert
          moved={preview.headMoved}
          head={preview.head}
          hasFiles={fileCount > 0}
          inDialog
        />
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
        <div className="h-5 w-48 animate-pulse rounded bg-muted" />
        <div className="h-5 w-72 animate-pulse rounded bg-muted" />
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
            <span className="min-w-0 flex-1 wrap-anywhere text-foreground">{commit.subject}</span>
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
        <div className="h-6 w-64 animate-pulse rounded bg-muted" />
        <div className="h-48 w-full animate-pulse rounded-md bg-muted" />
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
          <UrlLink
            href={pr.url}
            className={cn(
              TAP,
              "inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline",
            )}
          >
            <Icon name="ExternalLink" aria-hidden className="size-3.5" />
            <span>Open PR #{pr.number}</span>
          </UrlLink>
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

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function splitFilePath(path: string): { dir: string; name: string } {
  const index = path.lastIndexOf("/");
  if (index <= 0) return { dir: "", name: path };
  return { dir: path.slice(0, index + 1), name: path.slice(index + 1) };
}
