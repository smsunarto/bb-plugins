import { parsePullRequestUrl, requestPullRequestReview } from "@bb-plugins/review-request";
import { CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { surface } from "@bb-plugins/ui/surface";
import { cn } from "@bb-plugins/ui/utils";
import { experimental_useRpcQuery as useRpcQuery, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { useId, useMemo, useRef, useState } from "react";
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

const SHIP_TEXT_VERB = /^(Ship|Merge) /u;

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

export function shipTitleClipped(node: HTMLElement): boolean {
  return node.scrollWidth > node.clientWidth;
}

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
  activeTitle: string | undefined;
  onToggleGone: () => void;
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
      data-captain-disclosed=""
      className={cn(
        "m-0 text-xs leading-snug font-medium text-foreground",
        keyAfter === null ? "w-full" : "min-w-0",
        open ? "wrap-anywhere" : "truncate",
      )}
    >
      {shown}
    </p>
  );
  return (
    <div className="flex min-w-0 flex-col items-start">
      {keyAfter === null ? (
        titleNode
      ) : (
        <div className="flex w-full min-w-0 items-baseline gap-1.5" data-testid="captain-title-row">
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
  const parsed = commitCount === 1 ? parsePullRequestUrl(prUrl) : null;
  return parsed === null
    ? null
    : `https://github.com/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/pull/${parsed.number}/commits/${encodeURIComponent(preview.head)}`;
}

function buildDiffOpener(
  captainId: string,
  preview: ShipSummary | ShipPreview,
  liveHeadMatched: boolean,
  openUrl: (url: string) => boolean,
): (() => void) | null {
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

const GROUP = "flex min-w-0 flex-col gap-1";
const GHOST_ACTION = cn(TAP, surface.bannerHover, TEXT_ACTION_PRESS, "h-6 shrink-0 px-1.5");

function RetryGhostButton({ onRetry, className }: { onRetry: () => void; className?: string }) {
  return (
    <CompactButton
      type="button"
      size="xs"
      variant="ghost"
      tone="muted"
      className={cn(GHOST_ACTION, className)}
      onClick={onRetry}
    >
      Retry
    </CompactButton>
  );
}

function previewCounts(summary: ShipSummary | null, preview: ShipSummary | ShipPreview) {
  return {
    commitCount:
      summary?.commits.length ??
      ("commits" in preview ? preview.commits.length : preview.commitCount),
    fileCount:
      summary?.files.length ?? ("files" in preview ? preview.files.length : preview.fileCount),
  };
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
      className="col-start-2 flex min-w-0 flex-col gap-2 max-sm:col-span-2 max-sm:col-start-1"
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

function HeadMovedNote({
  moved,
  head,
  hasFiles,
}: {
  moved: ShipHeadMoved;
  head: string;
  hasFiles: boolean;
}) {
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
        {moved.source === "pr" ? "PR" : "Branch"} moved to{" "}
        <code className="font-mono">{shortSha(moved.currentHead)}</code>
        {tail}
      </span>
    </p>
  );
}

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
        <span>{`${fileCount}${filesTruncated ? "+" : ""} ${fileCount === 1 ? "file" : "files"}`}</span>
        <span className="inline-flex items-center gap-1.5 font-mono">
          <span className="text-success-foreground">+{totalAdditions}</span>
          <span className="text-destructive-text">−{totalDeletions}</span>
        </span>
      </div>
      {onOpenDiff === null ? null : (
        <CompactButton
          type="button"
          size="xs"
          variant="ghost"
          tone="muted"
          className={cn(GHOST_ACTION, "-mr-1.5 gap-1 text-xs hover:text-foreground")}
          onClick={onOpenDiff}
        >
          <Icon name="FileDiff" aria-hidden className="size-3.5!" />
          <span>View diff</span>
        </CompactButton>
      )}
    </div>
  );
}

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

type StatusTone = "success" | "warning" | "danger" | "muted";
type StatusInfo = { tone: StatusTone; icon: string; label: string; tooltip?: string };

const TONE_CLASS: Record<StatusTone, string> = {
  success: "text-success-foreground",
  warning: "text-warning-text",
  danger: "text-destructive-text",
  muted: "text-muted-foreground",
};

function formatVerdict(verdict: ShipSummary["verdict"], rounds: number | null): StatusInfo | null {
  if (verdict === "passed") {
    const suffix = rounds === null ? "" : ` · ${rounds} ${rounds === 1 ? "round" : "rounds"}`;
    return { tone: "success", icon: "Check", label: `Review passed${suffix}` };
  }
  return verdict === "skipped"
    ? { tone: "warning", icon: "AlertTriangle", label: "Review skipped" }
    : null;
}

function formatTime(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function baseChecksStatus(checks: ShipChecks, details: string | undefined): StatusInfo {
  const unit = (count: number) => (count === 1 ? "check" : "checks");
  switch (checks.status) {
    case "passed":
      return {
        tone: "success",
        icon: "CircleCheck",
        label: checks.total > 0 ? `${checks.total} ${unit(checks.total)} passed` : "Checks passed",
        tooltip: details,
      };
    case "pending":
      return {
        tone: "warning",
        icon: "Clock",
        label:
          checks.total > 0
            ? `${checks.pending}/${checks.total} ${unit(checks.total)} pending`
            : "Checks pending",
        tooltip: details,
      };
    case "failed": {
      const names = checks.items.filter((item) => item.state === "failed").map((item) => item.name);
      const suffix =
        names.length === 0
          ? ""
          : ` (${names.slice(0, 2).join(", ")}${names.length > 2 ? "…" : ""})`;
      return {
        tone: "danger",
        icon: "AlertCircle",
        label: `${checks.failed} ${unit(checks.failed)} failed${suffix}`,
        tooltip: details,
      };
    }
    case "none":
      return { tone: "muted", icon: "Circle", label: "No CI checks" };
    case "unavailable":
      return { tone: "muted", icon: "AlertTriangle", label: "Checks unavailable" };
  }
}

function formatChecks(checks: ShipChecks, stale: boolean, capturedAt: number | null): StatusInfo {
  const details =
    checks.items.length === 0
      ? undefined
      : checks.items.map((item) => `${item.name}: ${item.state}`).join("\n");
  const base = baseChecksStatus(checks, details);
  if (!stale || checks.status === "unavailable") return base;
  const stamp = capturedAt === null ? "stale" : `stale · ${formatTime(capturedAt)}`;
  const note = `Live check refresh failed; showing snapshot (${stamp})`;
  return {
    tone: checks.status === "failed" ? "danger" : "muted",
    icon: base.icon,
    label: `${base.label} (${stamp})`,
    tooltip: base.tooltip ? `${note}\n${base.tooltip}` : note,
  };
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
  const verdictStatus = formatVerdict(summary.verdict, summary.reviewRounds);
  const effectiveStale = summary.checksStale || errorMessage !== null;
  const checkStatus =
    summary.checks.status !== "passed" || effectiveStale
      ? formatChecks(summary.checks, effectiveStale, summary.checksCapturedAt)
      : null;
  const showRetry = summary.checks.status === "unavailable" || effectiveStale;
  if (verdictStatus === null && checkStatus === null && errorMessage === null) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1" data-testid="ship-verification-strip">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs leading-snug">
        {verdictStatus === null ? null : (
          <span
            className={cn("inline-flex min-w-0 items-center gap-1", TONE_CLASS[verdictStatus.tone])}
            data-testid="ship-verdict"
          >
            <Icon name={verdictStatus.icon} aria-hidden className="size-3.5 shrink-0" />
            <span>{verdictStatus.label}</span>
          </span>
        )}
        {checkStatus === null ? null : (
          <span
            className={cn(
              "inline-flex max-w-full min-w-0 items-center gap-1",
              TONE_CLASS[checkStatus.tone],
            )}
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
        )}
        {showRetry ? <RetryGhostButton onRetry={onRetry} className="-ml-1.5" /> : null}
      </div>
      {errorMessage === null ? null : (
        <p className="m-0 text-xs leading-snug text-warning-text" data-testid="ship-error-reason">
          {errorMessage}
        </p>
      )}
    </div>
  );
}

function ShipSkeleton({
  head,
  verdict,
  isPr,
}: {
  head: string | null;
  verdict: ShipSummary["verdict"];
  isPr: boolean;
}) {
  const verdictInfo = formatVerdict(verdict, null);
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
            <Skeleton className="h-3 w-40 motion-reduce:animate-none" />
            {head === null ? null : (
              <span className="font-mono text-muted-foreground">{shortSha(head)}</span>
            )}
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
          {verdictInfo === null ? null : (
            <span className={cn("inline-flex items-center gap-1", TONE_CLASS[verdictInfo.tone])}>
              <Icon name={verdictInfo.icon} aria-hidden className="size-3.5 shrink-0" />
              {verdictInfo.label}
            </span>
          )}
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
      {detail.trim() === "" ? null : (
        <p className="m-0 text-xs leading-snug text-muted-foreground">{detail}</p>
      )}
    </div>
  );
}
