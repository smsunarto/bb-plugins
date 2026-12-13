/**
 * Ship-ask review surface inside the Needs you banner.
 *
 * Renders immediately from the slim `ShipPreview` on `AskItem`, refreshes live
 * head-moved and CI checks via `shipReview`, and delegates diff inspection to
 * Source Control's PR Review tab (falling back to GitHub / pinned compare).
 */
import { parsePullRequestUrl, requestPullRequestReview } from "@bb-plugins/review-request";
import { experimental_useRpcQuery as useRpcQuery, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { useId, useMemo, useRef, useState } from "react";
import { surface } from "@bb-plugins/ui/surface";
import type { AskItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import {
  FULL_SHA_RE,
  githubCompareUrl,
  shortSha,
  type ShipChecks,
  type ShipHeadMoved,
  type ShipPreview,
  type ShipReviewResult,
  type ShipSummary,
} from "../contract/ship.ts";
import { DISCLOSURE_TOGGLE, TAP, TEXT_ACTION_PRESS, useDisclosureToggle } from "./banner-tokens.ts";
import { GithubPrLink } from "./ship-links-card.tsx";
import { CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { cn } from "@bb-plugins/ui/utils";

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
 * which opens it in full. A cut title takes the task's whole title from
 * `activeTitle` (`activeTasks` or the snapshot's stored `taskTitle`), or falls
 * back to one `shipTaskTitle` read for older asks stored without `taskTitle`.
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
  /** The task's whole title from `activeTasks` or the stored ship snapshot, when known. */
  activeTitle: string | undefined;
  onToggleGone: () => void;
  /**
   * The task key, for a ship ask whose text omits it: it follows the title on
   * its line, as an ordinary ask's key does, and keeps up to 40% of the row.
   */
  keyAfter?: string | null;
}) {
  const fromKnown = shipAskTitle(text, taskKey, activeTitle);
  const needsRead = fromKnown === text && taskKey !== null && text.endsWith("…");
  const input = useMemo(() => ({ captainId, askId }), [captainId, askId]);
  const read = useRpcQuery({
    contract: captainContract,
    method: "shipTaskTitle",
    input,
    enabled: needsRead,
  });
  const shown = needsRead ? shipAskTitle(text, taskKey, read.data?.title) : fromKnown;
  const [open, setOpen] = useState(false);
  const titleRef = useRef<HTMLParagraphElement>(null);
  const toggleRef = useDisclosureToggle(titleRef, open, shown, onToggleGone, shipTitleClipped);
  const id = useId();
  const titleNode = (
    <p
      ref={titleRef}
      id={id}
      dir="auto"
      data-testid="ship-title"
      title={shown}
      // More, below, shows the whole title.
      data-captain-disclosed=""
      className={cn(
        "m-0 text-xs leading-snug font-medium text-foreground",
        keyAfter === null ? "w-full max-sm:col-start-1 max-sm:row-start-1" : "min-w-0",
        open ? "wrap-anywhere" : "truncate",
      )}
    >
      {shown}
    </p>
  );
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col items-start",
        // On narrow touch screens the collapsed title and More share one tap target.
        !open && "max-sm:pointer-coarse:grid max-sm:pointer-coarse:grid-cols-1",
      )}
    >
      {keyAfter === null ? (
        titleNode
      ) : (
        <div
          className="flex w-full min-w-0 items-baseline gap-1.5 max-sm:col-start-1 max-sm:row-start-1"
          data-testid="captain-title-row"
        >
          {titleNode}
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
        title={shown}
        aria-controls={id}
        aria-expanded={open}
        className={cn(
          TAP,
          surface.bannerHover,
          TEXT_ACTION_PRESS,
          DISCLOSURE_TOGGLE,
          "font-normal max-sm:ml-0 max-sm:px-0",
          !open &&
            "max-sm:pointer-coarse:col-start-1 max-sm:pointer-coarse:row-start-1 max-sm:pointer-coarse:h-auto max-sm:pointer-coarse:min-h-11 max-sm:pointer-coarse:w-full max-sm:pointer-coarse:justify-start max-sm:pointer-coarse:pt-5",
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
  isFetching: boolean;
  refetch: () => unknown;
};

function reviewedCompareUrl(preview: ShipSummary | ShipPreview): string | null {
  const mergeBase = preview.mergeBase ?? null;
  if (mergeBase === null || !FULL_SHA_RE.test(mergeBase)) return null;
  let repo = preview.repo ?? null;
  if (repo === null && preview.pr !== null) {
    const parsed = parsePullRequestUrl(preview.pr.url);
    if (parsed !== null) repo = `${parsed.owner}/${parsed.repo}`;
  }
  return repo === null ? null : githubCompareUrl(repo, mergeBase, preview.head);
}

function reviewedPrDiffUrl(preview: ShipSummary | ShipPreview, prUrl: string): string | null {
  const compareHref = reviewedCompareUrl(preview);
  if (compareHref !== null) return compareHref;
  const commitCount = "commits" in preview ? preview.commits.length : preview.commitCount;
  if (commitCount !== 1) return null;
  const parsed = parsePullRequestUrl(prUrl);
  if (parsed === null) return null;
  return `https://github.com/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/pull/${parsed.number}/commits/${encodeURIComponent(preview.head)}`;
}

function buildDiffOpener(
  captainId: string,
  preview: ShipSummary | ShipPreview | null,
  liveHeadMatched: boolean,
  openUrl: (url: string) => boolean,
): (() => void) | null {
  if (preview === null) return null;
  const openExternal = (url: string) => {
    if (!openUrl(url)) window.open(url, "_blank", "noopener,noreferrer");
  };
  if (preview.path !== "direct" && preview.pr !== null) {
    const prMatchesReviewed =
      liveHeadMatched &&
      preview.headMoved === null &&
      (preview.pr.headSha === null ||
        preview.pr.headSha.toLowerCase() === preview.head.toLowerCase());
    if (prMatchesReviewed) {
      const prUrl = preview.pr.url;
      return () => {
        if (!requestPullRequestReview({ url: prUrl, threadId: captainId, navigating: false })) {
          openExternal(prUrl);
        }
      };
    }
    const pinnedHref = reviewedPrDiffUrl(preview, preview.pr.url);
    return pinnedHref === null ? null : () => openExternal(pinnedHref);
  }
  const compareHref = reviewedCompareUrl(preview);
  return compareHref === null ? null : () => openExternal(compareHref);
}

function ShipPreviewBody({
  captainId,
  detail,
  summary,
  preview,
  liveHeadMatched,
  errorMessage,
  openUrl,
  onRetry,
}: {
  captainId: string;
  detail: string;
  summary: ShipSummary | null;
  preview: ShipSummary | ShipPreview;
  liveHeadMatched: boolean;
  errorMessage: string | null;
  openUrl: (url: string) => boolean;
  onRetry: () => void;
}) {
  const counts = previewCounts(summary, preview);
  const hasChanges = counts.commitCount > 0 || counts.fileCount > 0;
  const onOpenDiff = buildDiffOpener(captainId, preview, liveHeadMatched, openUrl);
  return (
    <>
      <div className={GROUP} data-ship-group="where">
        <ShipHeaderLine summary={preview} />
      </div>
      <div className={GROUP} data-ship-group="evidence">
        <VerificationStrip summary={preview} errorMessage={errorMessage} onRetry={onRetry} />
        {preview.headMoved !== null ? (
          <HeadMovedNote
            moved={preview.headMoved}
            head={preview.head}
            hasFiles={counts.fileCount > 0}
          />
        ) : null}
        {hasChanges ? (
          <WorkSummaryRow
            fileCount={counts.fileCount}
            filesTruncated={preview.filesTruncated}
            totalAdditions={preview.totalAdditions}
            totalDeletions={preview.totalDeletions}
            onOpenDiff={onOpenDiff}
          />
        ) : errorMessage !== null ? (
          <UnavailableRow message={errorMessage} detail={detail} onRetry={onRetry} />
        ) : (
          <p className="m-0 text-xs leading-snug text-muted-foreground">
            No file changes between <code className="font-mono">{preview.targetBranch}</code> and{" "}
            <code className="font-mono">{shortSha(preview.head)}</code>.
          </p>
        )}
      </div>
    </>
  );
}

function isLiveHeadMatched(review: ShipReviewQueryState, summary: ShipSummary | null): boolean {
  return (
    !review.isFetching &&
    review.error === null &&
    summary !== null &&
    review.data?.liveHead === "matched" &&
    summary.headMoved === null
  );
}

export function ShipAskBody({
  captainId,
  item,
  review,
}: {
  captainId: string;
  item: AskItem;
  review: ShipReviewQueryState;
}) {
  const navigate = useBbNavigate();
  const summary = review.data?.summary ?? null;
  const preview = summary ?? item.ship ?? null;
  const liveHeadMatched = isLiveHeadMatched(review, summary);
  const loading = preview === null && review.data === undefined && review.error === null;
  const errorMessage =
    review.error?.message ?? review.data?.unavailableReason ?? preview?.unavailableReason ?? null;
  const head = preview?.head ?? item.head ?? null;
  const verdict = preview?.verdict ?? item.verdict ?? null;
  const onRetry = () => void review.refetch();

  return (
    <div
      className="col-start-2 flex min-w-0 flex-col gap-2 max-sm:col-span-2 max-sm:col-start-1 max-sm:gap-1"
      data-testid="captain-ship-ask"
      data-ship-head={head ?? undefined}
    >
      {loading ? (
        <ShipSkeleton head={head} verdict={verdict} isPr={item.shipPath === "pr"} />
      ) : preview !== null ? (
        <ShipPreviewBody
          captainId={captainId}
          detail={item.detail}
          summary={summary}
          preview={preview}
          liveHeadMatched={liveHeadMatched}
          errorMessage={errorMessage}
          openUrl={navigate.openUrl}
          onRetry={onRetry}
        />
      ) : (
        <UnavailableRow
          message={errorMessage ?? "Ship review details unavailable"}
          detail={item.detail}
          onRetry={onRetry}
        />
      )}
    </div>
  );
}

/** One group of related lines: 4px inside, with more room between groups on desktop. */
const GROUP = "flex min-w-0 flex-col gap-1";

function RetryGhostButton({ onRetry, className }: { onRetry: () => void; className?: string }) {
  return (
    <CompactButton
      type="button"
      size="xs"
      variant="ghost"
      tone="muted"
      className={cn(TAP, surface.bannerHover, TEXT_ACTION_PRESS, "h-6 shrink-0 px-1.5", className)}
      onClick={onRetry}
    >
      Retry
    </CompactButton>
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
 * and View diff (delegated to Source Control's PR Review tab or GitHub compare).
 */
function WorkSummaryRow({
  fileCount,
  filesTruncated,
  totalAdditions,
  totalDeletions,
  onOpenDiff,
}: {
  fileCount: number;
  filesTruncated: boolean;
  totalAdditions: number;
  totalDeletions: number;
  onOpenDiff: (() => void) | null;
}) {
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
      {onOpenDiff !== null ? (
        <CompactButton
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
          onClick={onOpenDiff}
        >
          <Icon name="FileDiff" aria-hidden className="size-3.5!" />
          <span>View diff</span>
        </CompactButton>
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
        {showRetry ? <RetryGhostButton onRetry={onRetry} className="-ml-1.5" /> : null}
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
  return (
    <div
      className="flex min-w-0 flex-col gap-[inherit]"
      aria-busy="true"
      aria-label="Loading ship review"
      data-testid="ship-loading"
    >
      <div className={GROUP}>
        <div className="flex min-w-0 flex-col gap-0.5 text-xs leading-snug">
          <div className="flex h-[1lh] items-center gap-1.5 pointer-coarse:h-11">
            <Skeleton className="h-3 w-40 motion-reduce:animate-none" />
            {head !== null ? (
              <span className="font-mono text-muted-foreground">{shortSha(head)}</span>
            ) : null}
          </div>
          {isPr ? (
            <div className="flex h-[1lh] items-center">
              <Skeleton className="h-3 w-48 motion-reduce:animate-none" />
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
          <Skeleton className="h-3 w-24 motion-reduce:animate-none" />
        </div>
        <div className="flex h-6 items-center pointer-coarse:h-11">
          <Skeleton className="h-3 w-36 motion-reduce:animate-none" />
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
        <RetryGhostButton onRetry={onRetry} className="-mr-1.5" />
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
