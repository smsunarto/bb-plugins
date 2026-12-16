import { ReportPreview } from "./report-preview.tsx";
/**
 * Ship-ask review surface inside the Needs you banner.
 *
 * Renders immediately from the slim `ShipPreview` on `AskItem`, refreshes live
 * head-moved and CI checks via `shipReview`, and delegates diff inspection to
 * Source Control's PR Review tab (falling back to GitHub / pinned compare).
 */
import { parsePullRequestUrl, requestPullRequestReview } from "@bb-plugins/review-request";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { AskItem } from "../contract/queue.ts";
import {
  FULL_SHA_RE,
  githubCompareUrl,
  shortSha,
  type ShipChecks,
  type ShipPreview,
  type ShipReviewResult,
  type ShipSummary,
} from "../contract/ship.ts";
import { BannerButton, DisclosureToggle, StillSkeleton } from "./banner-dismiss.tsx";
import { TAP, TEXT_ACTION_PRESS, useDisclosureToggle } from "./banner-tokens.ts";
import { plural, useCaptainQuery } from "./rpc-hooks.ts";
import { GithubPrLink } from "./ship-links-card.tsx";
import { Icon } from "@bb-plugins/ui/icon";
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

/** One line: the title truncates first, and the key after it keeps up to 40% of the row. */
export function TitleWithTaskKey(props: {
  taskKey: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn("flex min-w-0 items-baseline gap-1.5", props.className)}
      data-testid="captain-title-row"
    >
      {props.children}
      <span
        data-testid="captain-task-key"
        className="max-w-2/5 shrink-0 truncate font-mono text-2xs text-muted-foreground"
        title={props.taskKey}
      >
        {props.taskKey}
      </span>
    </div>
  );
}

/**
 * The ship ask's title, on one line; a longer one truncates and shows More,
 * which opens it in full. A cut title takes the task's whole title from
 * `activeTitle` (`activeTasks` or the snapshot's stored `taskTitle`), or falls
 * back to one `shipTaskTitle` read for older asks stored without `taskTitle`.
 */
export function ShipTitle(props: {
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
  const { captainId, askId, text, taskKey, activeTitle, onToggleGone, keyAfter = null } = props;
  const fromKnown = shipAskTitle(text, taskKey, activeTitle);
  const needsRead = fromKnown === text && taskKey !== null && text.endsWith("…");
  const input = useMemo(() => ({ captainId, askId }), [captainId, askId]);
  const read = useCaptainQuery("shipTaskTitle", input, needsRead);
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
        <TitleWithTaskKey
          taskKey={keyAfter}
          className="w-full max-sm:col-start-1 max-sm:row-start-1"
        >
          {titleNode}
        </TitleWithTaskKey>
      )}
      <DisclosureToggle
        ref={toggleRef}
        open={open}
        title={shown}
        aria-controls={id}
        className={cn(
          "font-normal max-sm:ml-0 max-sm:px-0",
          !open &&
            "max-sm:pointer-coarse:col-start-1 max-sm:pointer-coarse:row-start-1 max-sm:pointer-coarse:h-auto max-sm:pointer-coarse:min-h-11 max-sm:pointer-coarse:w-full max-sm:pointer-coarse:justify-start max-sm:pointer-coarse:pt-5",
        )}
        onClick={() => setOpen((value) => !value)}
      />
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
  if (!mergeBase || !FULL_SHA_RE.test(mergeBase)) return null;
  const parsed = preview.repo == null && preview.pr ? parsePullRequestUrl(preview.pr.url) : null;
  const repo = preview.repo ?? (parsed ? `${parsed.owner}/${parsed.repo}` : null);
  return repo ? githubCompareUrl(repo, mergeBase, preview.head) : null;
}

function reviewedPrDiffUrl(preview: ShipSummary | ShipPreview, prUrl: string): string | null {
  const compareHref = reviewedCompareUrl(preview);
  if (compareHref !== null) return compareHref;
  const commits = "commits" in preview ? preview.commits.length : preview.commitCount;
  const parsed = commits === 1 ? parsePullRequestUrl(prUrl) : null;
  return parsed
    ? `https://github.com/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/pull/${parsed.number}/commits/${encodeURIComponent(preview.head)}`
    : null;
}

function buildDiffOpener(
  captainId: string,
  preview: ShipSummary | ShipPreview | null,
  liveHeadMatched: boolean,
  openUrl: (url: string) => boolean,
): (() => void) | null {
  if (preview === null) return null;
  const openExternal = (url: string) =>
    void (!openUrl(url) && window.open(url, "_blank", "noopener,noreferrer"));
  if (preview.path !== "direct" && preview.pr !== null) {
    const { url: prUrl, headSha } = preview.pr;
    if (
      liveHeadMatched &&
      preview.headMoved === null &&
      (headSha === null || headSha.toLowerCase() === preview.head.toLowerCase())
    ) {
      return () => {
        if (!requestPullRequestReview({ url: prUrl, threadId: captainId, navigating: false }))
          openExternal(prUrl);
      };
    }
    const pinnedHref = reviewedPrDiffUrl(preview, prUrl);
    return pinnedHref ? () => openExternal(pinnedHref) : null;
  }
  const compareHref = reviewedCompareUrl(preview);
  return compareHref ? () => openExternal(compareHref) : null;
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

function ShipPreviewBody(props: {
  evidence: import("../contract/queue.ts").AskItem["evidence"];
  captainId: string;
  detail: string;
  preview: ShipSummary | ShipPreview;
  liveHeadMatched: boolean;
  freshness: string;
  errorMessage: string | null;
  openUrl: (url: string) => boolean;
  onRetry: () => void;
}) {
  const { captainId, detail, preview, liveHeadMatched, errorMessage, openUrl, onRetry } = props;
  const commitCount = "commits" in preview ? preview.commits.length : preview.commitCount;
  const fileCount = "files" in preview ? preview.files.length : preview.fileCount;
  const hasChanges = commitCount > 0 || fileCount > 0;
  const onOpenDiff = buildDiffOpener(captainId, preview, liveHeadMatched, openUrl);
  return (
    <>
      <div className={GROUP} data-ship-group="where">
        <ShipHeaderLine summary={preview} />
      </div>
      <div className={GROUP} data-ship-group="evidence">
        <VerificationStrip
          freshness={props.freshness}
          summary={preview}
          errorMessage={errorMessage}
          onRetry={onRetry}
        />
        <ReportPreview
          key={props.evidence?.[0]?.token}
          captainId={captainId}
          evidence={props.evidence}
        />
        {/* The banner's head-moved warning: a tinted line among the evidence, not a nested box. */}
        {preview.headMoved !== null ? (
          <p
            className="m-0 flex min-w-0 items-start gap-1.5 text-xs leading-snug text-warning-text"
            data-testid="ship-head-moved"
          >
            <Icon name="AlertTriangle" aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0 break-words">
              {preview.headMoved.source === "pr" ? "PR" : "Branch"} moved to{" "}
              <code className="font-mono">{shortSha(preview.headMoved.currentHead)}</code>
              {fileCount > 0
                ? ` · showing reviewed ${shortSha(preview.head)} only`
                : ` · reviewed ${shortSha(preview.head)} needs re-review`}
            </span>
          </p>
        ) : null}
        {/* What changed, on one line at every width: the file count, the line totals, and View diff (delegated to Source Control's PR Review tab or GitHub compare). */}
        {hasChanges ? (
          <div
            className="flex min-w-0 items-center justify-between gap-2 text-xs tabular-nums"
            data-testid="ship-work-summary"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 text-muted-foreground">
              <span>
                {fileCount}
                {preview.filesTruncated ? "+" : ""} {fileCount === 1 ? "file" : "files"}
              </span>
              <span className="inline-flex items-center gap-1.5 font-mono">
                <span className="text-success-foreground">+{preview.totalAdditions}</span>
                <span className="text-destructive-text">−{preview.totalDeletions}</span>
              </span>
            </div>
            {onOpenDiff !== null ? (
              <BannerButton
                action
                tone="muted"
                className="-mr-1.5 h-6 shrink-0 gap-1 px-1.5 text-xs hover:text-foreground"
                onClick={onOpenDiff}
              >
                <Icon name="FileDiff" aria-hidden className="size-3.5!" />
                <span>View diff</span>
              </BannerButton>
            ) : null}
          </div>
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

function headFreshness(review: ShipReviewQueryState) {
  if (review.isFetching) return "refreshing";
  return review.error ? "unknown" : (review.data?.liveHead ?? "unknown");
}
export function ShipAskBody(props: {
  captainId: string;
  item: AskItem;
  review: ShipReviewQueryState;
}) {
  const { captainId, item, review } = props;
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
          evidence={item.evidence}
          captainId={captainId}
          detail={item.detail}
          preview={preview}
          liveHeadMatched={liveHeadMatched}
          freshness={headFreshness(review)}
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

const RetryGhostButton = ({ onRetry, className }: { onRetry: () => void; className?: string }) => (
  <BannerButton
    action
    tone="muted"
    className={cn("h-6 shrink-0 px-1.5", className)}
    onClick={onRetry}
  >
    <span className="truncate" title="Retry">
      Retry
    </span>
  </BannerButton>
);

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

/** Review verdict and any CI trouble as tinted icon-and-text statuses, not pills. */
function VerificationStrip(props: {
  freshness: string;
  summary: ShipSummary | ShipPreview;
  errorMessage: string | null;
  onRetry: () => void;
}) {
  const { summary, errorMessage, onRetry } = props;
  const verdictStatus = formatVerdict(summary.verdict, summary.reviewRounds);
  const effectiveStale = summary.checksStale || errorMessage !== null;
  // CI needs saying only when it is not a clean pass: a fresh all-passed result
  // is the expected case, so the ask drops it. Failing, pending, stale, missing
  // and unavailable checks still show, since those are why Ship is demoted.
  // The label and its per-check tooltip are built only for a badge that shows.
  const checkStatus =
    summary.checks.status !== "passed" || effectiveStale
      ? formatChecks(summary.checks, effectiveStale, summary.checksCapturedAt)
      : null;
  const showRetry = summary.checks.status === "unavailable" || effectiveStale;
  const freshness = `Head ${props.freshness} · CI ${effectiveStale ? "stale" : summary.checks.status}${summary.checksCapturedAt == null ? "" : " · " + new Date(summary.checksCapturedAt).toLocaleString()}`;
  return (
    <div className="flex min-w-0 flex-col gap-1" data-testid="ship-verification-strip">
      <span className="truncate text-xs" title={freshness}>
        {freshness}
      </span>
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
        {showRetry ? <RetryGhostButton onRetry={onRetry} className="min-h-11 min-w-14" /> : null}
      </div>
      {errorMessage !== null ? (
        <p className="m-0 text-xs leading-snug text-warning-text" data-testid="ship-error-reason">
          {errorMessage}
        </p>
      ) : null}
    </div>
  );
}

type StatusDisplay = { tone: StatusTone; icon: string; label: string; tooltip?: string };

function formatVerdict(
  verdict: ShipSummary["verdict"],
  rounds: number | null,
): StatusDisplay | null {
  if (verdict === "passed") {
    return {
      tone: "success",
      icon: "Check",
      label: rounds === null ? "Review passed" : `Review passed · ${plural(rounds, "round")}`,
    };
  }
  return verdict === "skipped"
    ? { tone: "warning", icon: "AlertTriangle", label: "Review skipped" }
    : null;
}

function baseChecksDisplay(checks: ShipChecks, tooltip: string | undefined): StatusDisplay {
  const { status, total } = checks;
  if (status === "passed") {
    return {
      tone: "success",
      icon: "CircleCheck",
      label: total > 0 ? `${plural(total, "check")} passed` : "Checks passed",
      tooltip,
    };
  }
  if (status === "pending") {
    return {
      tone: "warning",
      icon: "Clock",
      label: total > 0 ? `${checks.pending}/${plural(total, "check")} pending` : "Checks pending",
      tooltip,
    };
  }
  if (status === "failed") {
    const names = checks.items.filter((i) => i.state === "failed").map((i) => i.name);
    const suffix = names.length
      ? ` (${names.slice(0, 2).join(", ")}${names.length > 2 ? "…" : ""})`
      : "";
    return {
      tone: "danger",
      icon: "AlertCircle",
      label: `${plural(checks.failed, "check")} failed${suffix}`,
      tooltip,
    };
  }
  return status === "none"
    ? { tone: "muted", icon: "Circle", label: "No CI checks" }
    : { tone: "muted", icon: "AlertTriangle", label: "Checks unavailable" };
}

function formatChecks(
  checks: ShipChecks,
  stale: boolean,
  capturedAt: number | null,
): StatusDisplay {
  const tooltip =
    checks.items.length === 0
      ? undefined
      : checks.items.map((item) => `${item.name}: ${item.state}`).join("\n");
  const base = baseChecksDisplay(checks, tooltip);
  if (!stale || checks.status === "unavailable") return base;
  const date = capturedAt === null ? null : new Date(capturedAt);
  const stamp =
    date === null
      ? "stale"
      : `stale · ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const header = `Live check refresh failed; showing snapshot (${stamp})`;
  return {
    tone: checks.status === "failed" ? "danger" : "muted",
    icon: base.icon,
    label: `${base.label} (${stamp})`,
    tooltip: base.tooltip ? `${header}\n${base.tooltip}` : header,
  };
}

/**
 * Before any preview is known (an ask from before previews were cached):
 * the reviewed head and verdict if the queue has them, and placeholders the
 * height of each row the loaded ask draws, so it lands without moving the
 * actions below. Touch rows are 44px like their controls: the path line and
 * the counts row. A PR path reserves its title's line too.
 */
function ShipSkeleton(props: {
  head: string | null;
  verdict: ShipSummary["verdict"];
  isPr: boolean;
}) {
  const { head, verdict, isPr } = props;
  const verdictStatus = formatVerdict(verdict, null);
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
            <StillSkeleton className="h-3 w-40" />
            {head !== null ? (
              <span className="font-mono text-muted-foreground">{shortSha(head)}</span>
            ) : null}
          </div>
          {isPr ? (
            <div className="flex h-[1lh] items-center">
              <StillSkeleton className="h-3 w-48" />
            </div>
          ) : null}
        </div>
      </div>
      <div className={GROUP}>
        <StillSkeleton className="h-4 w-40" />
        <div className="flex h-[1lh] items-center gap-3 text-xs leading-snug">
          {verdictStatus !== null ? (
            <span className={cn("inline-flex items-center gap-1", TONE_CLASS[verdictStatus.tone])}>
              <Icon name={verdictStatus.icon} aria-hidden className="size-3.5 shrink-0" />
              {verdictStatus.label}
            </span>
          ) : null}
          <StillSkeleton className="h-3 w-24" />
        </div>
        <div className="flex h-6 items-center pointer-coarse:h-11">
          <StillSkeleton className="h-3 w-36" />
        </div>
      </div>
    </div>
  );
}

function UnavailableRow(props: { message: string; detail: string; onRetry: () => void }) {
  const { message, detail, onRetry } = props;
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
