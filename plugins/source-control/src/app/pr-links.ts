/**
 * Pull request links Source Control does not draw: an agent's Markdown, a
 * GenUI block, another plugin's pill. bb has no SDK hook for a link click
 * there, so a content script takes the click instead (a DOM hack, see
 * AGENTS.md): one capture listener on the document, which on a plain click
 * of a link to a pull request itself stops bb's own handler and opens the
 * pull request's review beside the thread in view.
 *
 * The same content script answers other plugins' asks to open a pull
 * request's review (`@bb-plugins/review-request`): GenUI's link buttons and
 * Tasks' PR pill, which are not plain links or must name their own thread.
 * A taken ask always ends in the Review or, through the caller's fallback,
 * on GitHub.
 *
 * A content script has no side panel, so each thread lends it one:
 * `usePullRequestLinks`, called by the existing Change strip's `useVisible`,
 * runs once per thread pane in bb's context row (with or without a
 * composer plugin) and registers the opener of the thread the route shows.
 * With no thread in view (a plugin page, the New thread screen) no opener is
 * lent and the link goes to GitHub as before. Source Control's own roots are
 * left alone: their links route themselves, and their explicit "Open on
 * GitHub" actions must reach GitHub.
 */
import {
  REVIEW_REQUEST_ATTRIBUTE,
  answerPullRequestReviewAvailability,
  isPlainClick,
  takePullRequestReviews,
  type PullRequestReviewRequest,
} from "@bb-plugins/review-request";
import { useBbContext, type ExperimentalThreadContextSegmentInput } from "@get-bb/plugin-sdk/app";
import { useLayoutEffect } from "react";
import { parsePrLink, prLookup, prUrl } from "../core/watch.ts";
import {
  knownPullRequest,
  onKnownPullRequestsChange,
  useOpenPullRequest,
} from "./open-pull-request.tsx";
import {
  pendingReviewThread,
  retirePendingReview,
  settlePendingReview,
  waitForReview,
  type OpenPullRequest,
} from "./pending-review-request.ts";

type Opener = {
  readonly threadId: string;
  readonly open: OpenPullRequest;
  readonly inView: boolean;
};

/** Active openers keyed by threadId, supporting split panes with multiple mounted threads. */
const openers = new Map<string, Opener>();
/** The opener of the thread currently in view, used as fallback when a click has no pane container. */
let primary: Opener | null = null;
/** Tells callers whether Review can open beside a thread may have changed; set while the script runs. */
let availabilityChanged: (() => void) | null = null;

function syncPrimary(): void {
  if (primary && openers.get(primary.threadId) === primary && primary.inView) return;
  primary = null;
  for (const opener of openers.values()) {
    if (opener.inView) primary = opener;
  }
}

function registerOpener(opener: Opener): void {
  openers.set(opener.threadId, opener);
  if (opener.inView) primary = opener;
  else syncPrimary();
  availabilityChanged?.();
}

function unregisterOpener(opener: Opener): void {
  if (openers.get(opener.threadId) === opener) openers.delete(opener.threadId);
  if (primary === opener) primary = null;
  syncPrimary();
  availabilityChanged?.();
}

/**
 * The Change strip registers this thread's opener while mounted (including split
 * panes). When the route shows the thread (`inView`), it also becomes the primary
 * fallback opener and settles any waiting ask for this thread.
 */
export function usePullRequestLinks({ threadId }: ExperimentalThreadContextSegmentInput): void {
  const open = useOpenPullRequest(threadId);
  const inView = useBbContext().threadId === threadId;
  useLayoutEffect(() => {
    const mine: Opener = { threadId, open, inView };
    registerOpener(mine);
    if (inView && pendingReviewThread() === threadId) settlePendingReview(open);
    return () => unregisterOpener(mine);
  }, [inView, threadId, open]);
}

/**
 * Answers another plugin's ask inside its dispatch: true when the Review
 * opens now, or when the caller is opening the thread and gave a fallback
 * for a Review that cannot open after all. False, so the caller opens
 * GitHub, for anything that is not a link to a pull request itself, one
 * Source Control recently could not show, a declined tab, and an ask for a
 * thread that is not mounted and that the caller will not open.
 */
export function takeReviewRequest({
  url,
  threadId,
  navigating,
  fallback,
}: PullRequestReviewRequest): boolean {
  const ref = parsePrLink(url);
  if (!ref) return false;
  // Whatever this ask ends in, the reader asked for something else than the waiting ask since.
  retirePendingReview();
  const mounted = openers.get(threadId);
  if (mounted) return mounted.open(url);
  if (!navigating || !fallback) return false;
  const known = knownPullRequest(prLookup(ref), threadId);
  if (known && "problem" in known) return false;
  waitForReview({ threadId, url, fallback });
  return true;
}

/**
 * Whether Review opens beside `threadId` now, for `url` when named: the
 * thread's pane is mounted, and the link is to a pull request Source Control
 * has not just failed to show.
 */
function reviewAvailable(threadId: string, url: string | null): boolean {
  if (!openers.has(threadId)) return false;
  if (url === null) return true;
  const ref = parsePrLink(url);
  if (!ref) return false;
  const known = knownPullRequest(prLookup(ref), threadId);
  return !(known && "problem" in known);
}

const OURS = '[data-bb-plugin="source-control"]';
const ASKS_ITSELF = `[${REVIEW_REQUEST_ATTRIBUTE}]`;
const THREAD_PANE = "[data-thread-id], [data-bb-thread-id]";

/** Resolves the opener for a clicked anchor: its enclosing thread pane first, then the primary in-view pane. */
function openerForAnchor(anchor: Element): Opener | null {
  const pane = anchor.closest(THREAD_PANE);
  const paneThreadId =
    pane?.getAttribute("data-thread-id") ?? pane?.getAttribute("data-bb-thread-id") ?? null;
  if (paneThreadId) {
    const matched = openers.get(paneThreadId);
    if (matched) return matched;
  }
  return primary;
}

/** Takes plain clicks on pull request links and other plugins' asks until `signal` aborts. Returns the disposer. */
export function mountPullRequestLinks(document: Document, signal: AbortSignal): () => void {
  const view = document.defaultView;
  if (!view || signal.aborted) return () => {};
  // The segment API cannot suppress another plugin's summary. Hide only
  // the duplicate link in a row where our own View PR is mounted.
  const style = document.createElement("style");
  style.setAttribute("data-sc-strip-style", "");
  const updateStyle = () => {
    style.textContent = [...new Set(stripLinks.values())].map(stripLinkCss).join("\n");
  };
  updateStyle();
  refreshStripStyle = updateStyle;
  document.head.append(style);
  const stop = new AbortController();
  const stopAll = () => {
    if (refreshStripStyle === updateStyle) refreshStripStyle = null;
    style.remove();
    const changed = availabilityChanged;
    availabilityChanged = null;
    stop.abort();
    // Stopped mid-ask: the caller still offers GitHub. And Review is no longer available anywhere.
    settlePendingReview(null);
    changed?.();
  };
  signal.addEventListener("abort", stopAll, { once: true });
  const onClick = (event: MouseEvent) => {
    const target = event.target;
    if (openers.size === 0 || !isPlainClick(event) || !(target instanceof view.Element)) return;
    const anchor = target.closest("a[href]");
    if (!(anchor instanceof view.HTMLAnchorElement) || anchor.closest(OURS)) return;
    // A link whose owner asks for its own review, naming its thread.
    if (anchor.closest(ASKS_ITSELF)) return;
    if (!parsePrLink(anchor.href)) return;
    const opener = openerForAnchor(anchor);
    if (!opener) return;
    // A newer ask: the waiting one ends unopened, wherever this one goes.
    retirePendingReview();
    if (!opener.open(anchor.href)) return;
    // bb's Markdown link opens the URL without checking defaultPrevented: stop it reaching React.
    event.preventDefault();
    event.stopPropagation();
  };
  document.addEventListener("click", onClick, { capture: true, signal: stop.signal });
  takePullRequestReviews(takeReviewRequest, stop.signal, view);
  availabilityChanged = answerPullRequestReviewAvailability(reviewAvailable, stop.signal, view);
  onKnownPullRequestsChange(() => availabilityChanged?.(), stop.signal);
  return () => {
    signal.removeEventListener("abort", stopAll);
    stopAll();
  };
}

// Slots and the content script can mount in either order. Each mounted
// action owns its entry, even when two panes have the same PR.
const stripLinks = new Map<symbol, string>();
let refreshStripStyle: (() => void) | null = null;

export function useStripLink(url: string | undefined): void {
  useLayoutEffect(() => {
    // Interpolate only canonical GitHub URLs built from validated name
    // segments and an integer. Other URLs leave bb's link untouched.
    const ref = url && parsePrLink(url);
    if (!ref || prUrl(ref) !== url) return;
    const id = Symbol();
    stripLinks.set(id, url);
    refreshStripStyle?.();
    return () => {
      stripLinks.delete(id);
      refreshStripStyle?.();
    };
  }, [url]);
}

// A reused branch may have a newer PR in bb. Require both anchors in
// this row to match the same URL, even if another pane has the newer PR.
function stripLinkCss(url: string): string {
  const href = `[href="${url}"]`;
  return `
    div:has(> [data-bb-plugin="source-control"] [data-sc-strip-pr]${href})
      > [data-bb-plugin="bb--github-pr-status"] > [role="group"] > a${href} {
      display: none;
    }
  `;
}
