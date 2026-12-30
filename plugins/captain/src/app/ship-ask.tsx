/**
 * Ship-ask review surface inside the Needs you banner.
 *
 * Renders immediately from the slim `ShipPreview` on `AskItem`, refreshes live
 * head-moved and CI checks via `shipReview`, and delegates diff inspection to
 * Source Control's PR Review tab (falling back to GitHub / pinned compare).
 */
import { parsePullRequestUrl, requestPullRequestReview } from "@bb-plugins/review-request";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { ReactNode, Ref, RefCallback } from "react";
import type { AskItem, QueueItem } from "../contract/queue.ts";
import {
  FULL_SHA_RE,
  githubCompareUrl,
  BLOCKED,
  shipHold,
  shipOver,
  shortSha,
  UNREADABLE,
  type ShipChecks,
  type ShipHold,
  type ShipPreview,
  type ShipReviewResult,
  type ShipSummary,
} from "../contract/ship.ts";
import { BannerButton, StillSkeleton } from "./banner-dismiss.tsx";
import { SMALL_BOX, TAP, TEXT_ACTION_PRESS } from "./banner-tokens.ts";
import { HELD, HeldFill, LoadingStatus } from "./loading.tsx";
import { plural } from "./rpc-hooks.ts";
import { GithubPrLink } from "./ship-links-card.tsx";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";

export const isShipAsk = (item: QueueItem) => item.kind === "ask" && item.askKind === "ship";

/**
 * What a ship ask is about: its task's title. The server writes `Ship KEY: <title>` (before
 * the rename, `Merge KEY: <title>`), and the line under the title already says it is a ship
 * ask and names the task. It also cuts that to an ask's 80 characters with a trailing `…`;
 * given the task's whole title, and when the cut text is its start, show the whole one.
 */
export function shipAskTitle(
  text: string,
  taskKey: string | null,
  taskTitle?: string | null,
): string {
  const prefix = [`Ship ${taskKey}: `, `Merge ${taskKey}: `].find((verb) => text.startsWith(verb));
  if (prefix === undefined) return text;
  const own = text.slice(prefix.length);
  if (taskTitle == null || !own.endsWith("…")) return own;
  const full = taskTitle.replace(/\s+/gu, " ").trim();
  const cut = own.slice(0, -1).trimEnd();
  return full.length > cut.length && full.startsWith(cut) ? full : own;
}

export type ShipReviewQueryState = {
  data: ShipReviewResult | undefined;
  error: { message: string } | null;
  isFetching: boolean;
  refetch: () => unknown;
  /** Its `data` is no longer said, and offered to read the checks again (see `offersRetry`). */
  offered?: boolean;
};

/** The live review has neither answered nor failed yet. */
export const isUnread = ({ data, error }: Pick<ShipReviewQueryState, "data" | "error">) =>
  data === undefined && error === null;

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

const openExternal = (url: string, openUrl: (url: string) => boolean) =>
  void (!openUrl(url) && window.open(url, "_blank", "noopener,noreferrer"));

/** Opens the change as it is now: its pull request, or for a direct ship its diff. */
export function shipOpener(
  captainId: string,
  preview: ShipSummary | ShipPreview | null,
  openUrl: (url: string) => boolean,
): (() => void) | undefined {
  const url = preview && preview.path !== "direct" ? preview.pr?.url : undefined;
  if (url !== undefined)
    return () => {
      if (!requestPullRequestReview({ url, threadId: captainId, navigating: false }))
        openExternal(url, openUrl);
    };
  const compareHref = preview && reviewedCompareUrl(preview);
  return compareHref ? () => openExternal(compareHref, openUrl) : undefined;
}

/** What View diff opens: null when there is nothing to open, undefined while that is not known. */
function buildDiffOpener(
  captainId: string,
  { preview, headMatched, unread }: ReturnType<typeof readFacts>,
  openUrl: (url: string) => boolean,
): (() => void) | null | undefined {
  if (preview === null) return unread ? undefined : null;
  if (preview.path !== "direct" && preview.pr !== null) {
    if (unread) return undefined;
    const { url: prUrl, headSha } = preview.pr;
    if (
      headMatched &&
      preview.headMoved === null &&
      (headSha === null || headSha.toLowerCase() === preview.head.toLowerCase())
    ) {
      return shipOpener(captainId, preview, openUrl);
    }
    const pinnedHref = reviewedPrDiffUrl(preview, prUrl);
    return pinnedHref ? () => openExternal(pinnedHref, openUrl) : null;
  }
  return shipOpener(captainId, preview, openUrl) ?? null;
}

function isLiveHeadMatched(review: ShipReviewQueryState, summary: ShipSummary | null): boolean {
  return (
    review.error === null &&
    summary !== null &&
    review.data?.liveHead === "matched" &&
    summary.headMoved === null
  );
}

/**
 * What ships, how much of it at which head, and its diff: one line, or two in a narrow card,
 * where the size and the head go under what ships. The review and the checks take the next line.
 */
const FACTS =
  "grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 @lg:grid-cols-[minmax(0,1fr)_auto_auto]";
/** The row that holds the PR link and View diff: 44px on touch. */
const ACTION_ROW = "h-5 max-md:h-11 pointer-coarse:h-11";

/** A blocker the crew reported on the same task, folded into this item. */
export const hasBlocker = (item: QueueItem): boolean =>
  item.related?.some((note) => note.noteKind === "blocker") === true;

/**
 * What speaks against shipping a change, null when nothing does, and undefined while its review is
 * unread and the question itself knows of nothing: a blocker, or that Ship can lead nowhere.
 */
export function readHold(
  item: AskItem,
  { data, error }: Pick<ShipReviewQueryState, "data" | "error">,
): ShipHold | null | undefined {
  const stored = data?.summary ? null : shipOver(item.ship ?? null, data?.liveHead);
  if (stored) return stored;
  if (data) return shipHold(data, hasBlocker(item));
  if (hasBlocker(item)) return BLOCKED;
  return error ? UNREADABLE : undefined;
}

/** What is known of a ship ask: its live review, else what was stored with it, else its verdict. */
function readFacts(item: AskItem, review: ShipReviewQueryState) {
  const summary = review.data?.summary ?? null;
  const preview = summary ?? item.ship ?? null;
  const unread = isUnread(review);
  const missing = preview === null ? "Ship review details unavailable" : null;
  return {
    preview,
    /** Only what never changes shows: the size, the path and the verdict. */
    unread,
    loading: unread && preview === null,
    error: unread
      ? null
      : (review.error?.message ??
        review.data?.unavailableReason ??
        preview?.unavailableReason ??
        missing),
    head: preview?.head ?? item.head ?? null,
    verdict: preview?.verdict ?? item.verdict ?? null,
    headMatched: isLiveHeadMatched(review, summary),
    headUnknown: review.data?.liveHead === "unknown",
    offered: review.offered === true,
  };
}

type ShipFactsProps = { captainId: string; item: AskItem; review: ShipReviewQueryState };

/**
 * The facts of a ship ask, straight on the panel. The title, the line under it and the
 * footer say the rest, so each is here once: what ships and where, at which reviewed head,
 * its size, and what passed. `ShipTrouble` holds what did not.
 */
export function ShipAskBody({ captainId, item, review }: ShipFactsProps) {
  const { openUrl } = useBbNavigate();
  const facts = readFacts(item, review);
  const { preview, unread, loading, error, head } = facts;
  const openDiff = buildDiffOpener(captainId, facts, openUrl);
  const { passed } = readStatuses(facts);
  return (
    <div className="@container min-w-0">
      <LoadingStatus busy={unread} label={LOADING} />
      <div
        className="flex min-w-0 flex-col gap-1 text-xs leading-5 text-muted-foreground"
        data-testid="captain-ship-ask"
        data-ship-head={head ?? undefined}
        aria-busy={unread}
      >
        <div className={FACTS}>
          <div className={cn("flex min-w-0 items-center", ACTION_ROW)} data-testid="ship-path-line">
            {loading ? (
              <StillSkeleton className="h-3 w-32" />
            ) : (
              <ShipPath preview={preview} direct={item.shipPath === "direct"} />
            )}
          </div>
          <div
            className="flex h-5 min-w-0 items-center gap-2 tabular-nums @max-lg:col-span-2 @max-lg:row-start-2"
            data-testid="ship-work-summary"
          >
            {loading ? <StillSkeleton className="h-3 w-28" /> : null}
            {preview ? <ShipSize preview={preview} known={!unread && error === null} /> : null}
            {head !== null ? (
              <span className="shrink-0">
                at{" "}
                <span className="font-mono" title={head} data-testid="ship-head-sha">
                  {shortSha(head)}
                </span>
              </span>
            ) : null}
          </div>
          <DiffButton
            open={openDiff}
            className="h-5 shrink-0 gap-1 px-0 text-xs hover:text-foreground"
          />
        </div>
        {/* Always one line, whatever the review has for it, so that the answers under it stay. */}
        <div
          className="flex h-5 min-w-0 items-center gap-x-3"
          data-testid="ship-verification-strip"
        >
          {passed.map((status) => (
            <Status key={status["data-testid"]} {...status} />
          ))}
          {unread ? <StillSkeleton className="h-3 w-24" /> : null}
        </div>
      </div>
    </div>
  );
}

const LOADING = "Loading ship review…";

/** View diff, or its place while it is not known what it opens. */
function DiffButton(props: {
  open: ReturnType<typeof buildDiffOpener>;
  size?: "sm";
  className: string;
}) {
  const { open, size, className } = props;
  if (open === null) return null;
  const held = open === undefined;
  return (
    <BannerButton
      action
      tone="muted"
      size={size}
      className={cn(className, held && HELD)}
      disabled={held}
      aria-hidden={held}
      onClick={open}
    >
      <HeldFill held={held} className="inset-y-auto h-3.5" />
      <Icon name="FileDiff" aria-hidden className="size-3.5!" />
      View diff
    </BannerButton>
  );
}

/** Reads the review again. No taller than its line: the kit spreads its touch area around it. */
function RetryChecks({ review, className }: { review: ShipReviewQueryState; className: string }) {
  const { isFetching, refetch } = review;
  return (
    <BannerButton
      action
      tone="muted"
      className={cn("px-0 text-xs", className, isFetching && "pointer-events-none opacity-50")}
      // Not `disabled`, which would drop the focus of whoever just pressed it.
      aria-disabled={isFetching}
      onClick={() => !isFetching && void refetch()}
    >
      {isFetching ? "Checking…" : "Retry checks"}
    </BannerButton>
  );
}

/**
 * What speaks against shipping, with a way to read it again, after a press that got no answer. In
 * the banner, `lines`: one each, above the reason to ship. In the Overview it goes under the
 * answers: it comes with the live review, and Ship must not move for it.
 */
export function ShipTrouble(
  props: Omit<ShipFactsProps, "captainId"> & {
    hold: ShipHold | null | undefined;
    failed: string | undefined;
    readRef: RefCallback<HTMLElement>;
    lines?: boolean;
  },
) {
  const { item, review, hold, failed, readRef, lines = false } = props;
  const facts = readFacts(item, review);
  const { wrong, again, says } = readStatuses(facts, hold, failed);
  const { error } = facts;
  if (error === null && wrong.length === 0) return null;
  return (
    <div
      className={cn(
        "flex min-w-0",
        lines
          ? // Right over the answers where these do not stay in view by themselves.
            "flex-col gap-1 text-sm [@media(max-height:34rem)]:order-1"
          : "flex-wrap items-center gap-x-3 text-xs leading-5 max-md:items-start",
      )}
      data-testid="ship-trouble"
    >
      {wrong.map((status) => (
        <Status
          key={status["data-testid"]}
          {...status}
          ref={status === says ? readRef : undefined}
        />
      ))}
      {error ? (
        <p
          ref={says ? undefined : readRef}
          data-captain-prose=""
          className="m-0 line-clamp-2 min-w-0 wrap-anywhere text-warning-text"
          data-testid="ship-error-reason"
          title={error}
        >
          {error}
        </p>
      ) : null}
      {again ? (
        <RetryChecks review={review} className={lines ? cn(SMALL_BOX, "self-start") : TAP} />
      ) : null}
    </div>
  );
}

/** The line under an opened ship question's title: how big the change is and what passed. */
export function ShipFacts({ item, review }: Omit<ShipFactsProps, "captainId">) {
  const facts = readFacts(item, review);
  const { preview, unread, error, head } = facts;
  return (
    <>
      {/* Outside what is busy, which a screen reader may leave unread. */}
      <LoadingStatus busy={unread} label={LOADING} />
      <span
        // A narrow pane shows the whole size; a long task key beside it gives way.
        className="flex min-w-0 items-center gap-3 @max-lg:shrink-0"
        data-testid="captain-ship-ask"
        data-ship-head={head ?? undefined}
        aria-busy={unread}
      >
        <span
          className="flex shrink-0 items-center gap-2 tabular-nums"
          data-testid="ship-work-summary"
        >
          {preview ? <ShipSize preview={preview} known={!unread && error === null} /> : null}
        </span>
        {readStatuses(facts).passed.map((status) => (
          <span key={status["data-testid"]} className="flex min-w-0 @max-lg:hidden">
            <Status {...status} />
          </span>
        ))}
      </span>
    </>
  );
}

const QUIET_LINK = cn(
  TAP,
  TEXT_ACTION_PRESS,
  "inline-flex h-8 min-w-0 items-center gap-1.5 rounded-md px-3 text-xs font-medium text-muted-foreground no-underline hover:text-foreground",
);

/** Where an opened ship question's change can be read: its PR on GitHub, and its diff. */
export function ShipLinks({ captainId, item, review }: ShipFactsProps) {
  const { openUrl } = useBbNavigate();
  const facts = readFacts(item, review);
  const { preview } = facts;
  const diff = (
    <DiffButton
      open={buildDiffOpener(captainId, facts, openUrl)}
      size="sm"
      className="h-8 px-3 text-xs hover:text-foreground"
    />
  );
  if (preview === null) return diff;
  const { pr, targetBranch, head } = preview;
  const where = `into ${targetBranch} at ${shortSha(head)}`;
  return (
    <>
      {preview.path !== "direct" && pr !== null ? (
        <GithubPrLink
          pr={pr}
          data-testid="ship-pr-link"
          className={cn(QUIET_LINK, "tabular-nums")}
          title={`Open ${pr.state === "draft" ? "draft " : ""}PR #${pr.number} on GitHub: ${pr.title}, ${where}`}
        >
          <Icon name="GitPullRequest" aria-hidden className="size-3.5 shrink-0" />#{pr.number}
        </GithubPrLink>
      ) : (
        <span
          className="min-w-0 truncate px-3 text-xs leading-8 text-muted-foreground"
          title={`Ships directly ${where}, no pull request`}
        >
          Direct to {targetBranch}
        </span>
      )}
      {diff}
    </>
  );
}

const warning = (id: string, label: string, tone: StatusTone = "warning") => ({
  tone,
  icon: "AlertTriangle",
  label,
  "data-testid": id,
});

/** The review, the checks and a head that moved since. */
function readStatuses(
  { preview, unread, error, headUnknown, ...facts }: ReturnType<typeof readFacts>,
  hold?: ShipHold | null,
  failed?: string,
) {
  const verdict = formatVerdict(facts.verdict);
  const rounds = verdict?.tone === "success" ? preview?.reviewRounds : null;
  const live = unread || error === "" ? null : preview;
  const stale = live !== null && (live.checksStale || error !== null);
  const moved = live?.headMoved;
  const statuses = [
    verdict && {
      ...verdict,
      "data-testid": "ship-verdict",
      children: rounds ? (
        <span className="@max-lg:hidden"> · {plural(rounds, "round")}</span>
      ) : null,
    },
    live && {
      ...formatChecks(live.checks, stale, live.checksCapturedAt),
      "data-testid": "ship-checks-badge",
      "data-check-status": live.checks.status,
    },
    moved &&
      warning(
        "ship-head-moved",
        `${moved.source === "pr" ? "PR" : "Branch"} moved to ${shortSha(moved.currentHead)} after this review`,
      ),
    headUnknown && !error && warning("ship-head-unknown", "Head not checked"),
  ].filter((status) => !!status);
  const passed = statuses.filter(({ tone }) => tone === "success");
  const wrong = statuses.filter(({ tone }) => tone !== "success");
  const reason = hold?.reason ?? "";
  const about = /review/i.test(reason)
    ? "verdict"
    : /\bchecks?\b/i.test(reason)
      ? "checks"
      : /commit/i.test(reason) && "head";
  // What says the reason of the row: one of these, the error under them, or a line of its own.
  let says = about ? wrong.find((status) => status["data-testid"].includes(about)) : undefined;
  if (reason && !says && !(error && reason === UNREADABLE.reason))
    wrong.unshift((says = warning("ship-hold", reason)));
  if (failed) wrong.unshift((says = warning("ship-failed", failed, "danger")));
  return {
    passed,
    wrong,
    says,
    again:
      error !== null ||
      stale ||
      // The server refused for the checks: a line gone until they are read would move the reason.
      (facts.offered && about === "checks") ||
      (live !== null && !["passed", "none"].includes(live.checks.status)),
  };
}

/** Whether what a review says of a change comes with a way to read its checks again. */
export const offersRetry = (item: AskItem, review: ShipReviewQueryState): boolean =>
  readStatuses(readFacts(item, review)).again;

/** What ships and where. The branch gives way first; the row's tooltip holds it whole. */
function ShipPath(props: { preview: ShipSummary | ShipPreview | null; direct: boolean }) {
  const { preview } = props;
  if (preview === null)
    return <span className="truncate">{props.direct ? "Direct ship" : "Pull request"}</span>;
  const { pr, targetBranch } = preview;
  const direct = preview.path === "direct";
  const draft = pr?.state === "draft";
  return (
    <span className="flex min-w-0 items-center gap-1 text-foreground">
      {!direct && pr ? (
        <>
          {draft ? "Draft " : null}
          <GithubPrLink
            pr={pr}
            data-testid="ship-pr-link"
            className={cn(
              TAP,
              TEXT_ACTION_PRESS,
              "inline-flex shrink-0 items-center rounded-sm font-medium tabular-nums underline underline-offset-2 decoration-muted-foreground/50 hover:decoration-foreground",
            )}
            title={`Open PR #${pr.number} on GitHub: ${pr.title}`}
          />{" "}
        </>
      ) : null}
      <span className="shrink-0">{direct ? "Direct to" : pr ? "into" : "Into"}</span>{" "}
      <span className="min-w-0 truncate font-mono" title={targetBranch}>
        {targetBranch}
      </span>
    </span>
  );
}

/** The lines a change adds and takes away. */
export function ShipLines(props: { of: ShipSummary | ShipPreview; className?: string }) {
  const [added, gone] = [`+${props.of.totalAdditions}`, `−${props.of.totalDeletions}`];
  return (
    <span className={cn("truncate font-mono", props.className)} title={`${added} ${gone}`}>
      <span className="text-success-foreground">{added}</span>
      <span className="ms-1.5 text-destructive-text">{gone}</span>
    </span>
  );
}

/** How big the change is. `known`: the review was read, so no files means none changed. */
function ShipSize({ preview, known }: { preview: ShipSummary | ShipPreview; known: boolean }) {
  const files = "files" in preview ? preview.files.length : preview.fileCount;
  const commits = "commits" in preview ? preview.commits.length : preview.commitCount;
  if (files === 0 && commits === 0) return known ? <span>No file changes</span> : null;
  return (
    <>
      <span>
        {files}
        {preview.filesTruncated ? "+" : ""} {files === 1 ? "file" : "files"}
      </span>
      <ShipLines of={preview} />
    </>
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

type StatusDisplay = { tone: StatusTone; icon: string; label: string; tooltip?: string };

/** One fact's state as a tinted icon and text, on one line; the tooltip leads with it whole. */
function Status({
  tone,
  icon,
  label,
  tooltip,
  children,
  ...rest
}: StatusDisplay & {
  ref?: Ref<HTMLElement> | undefined;
  children?: ReactNode;
  "data-testid"?: string;
  "data-check-status"?: string;
}) {
  return (
    <span
      {...rest}
      className={cn("inline-flex max-w-full min-w-0 items-center gap-1", TONE_CLASS[tone])}
      title={tooltip === undefined ? label : `${label}\n${tooltip}`}
    >
      <Icon name={icon} aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">
        {label}
        {children}
      </span>
    </span>
  );
}

function formatVerdict(verdict: ShipSummary["verdict"]): StatusDisplay | null {
  if (verdict === "passed") return { tone: "success", icon: "Check", label: "Review passed" };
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
