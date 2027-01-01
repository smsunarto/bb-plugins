// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { cleanup, fireEvent } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginContentScriptContext } from "@get-bb/plugin-sdk/app";
import { changeKeySchema } from "../core/ids.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import {
  isPullRequestReviewAvailable,
  onPullRequestReviewAvailabilityChange,
  requestPullRequestReview,
} from "@bb-plugins/review-request";
import { rememberChange, rememberMiss, resetKnownPullRequests } from "./open-pull-request.tsx";
import { PENDING_MS } from "./pending-review-request.ts";

// The app's own registrations: the script that takes the click, and the segment that lends it a panel.
const app = await loadPluginApp(() => import("./app.tsx"));
const script = app.contentScripts.find((each) => each.id === "pr-links")!;
const segment = app.threadContextSegments.find((each) => each.id === "change")!;

const PR = "https://github.com/acme/api/pull/12";
const KEY = changeKeySchema.parse("gh:acme/api:scott:scott/route");

let stop: AbortController;
/** The clicks the script let through to bb's own handler below the document. */
let reachedBb: string[];

beforeEach(async () => {
  stop = new AbortController();
  reachedBb = [];
  await script.mount({
    pluginId: "source-control",
    generation: 1,
    signal: stop.signal,
  } as PluginContentScriptContext);
});

afterEach(() => {
  stop.abort();
  cleanup();
  document.body.replaceChildren();
  resetKnownPullRequests();
  vi.useRealTimers();
});

function Pane({ threadId }: { threadId: string }) {
  const visible = segment.useVisible!({ threadId, projectId: "p", environment: null });
  return visible ? <span>shown</span> : null;
}

/** `threadId`'s pane, with the route on `routeThread`. */
function pane(routeThread: string | null = "thr_a", openTab = () => true, threadId = routeThread) {
  return renderSlot({ component: Pane as never }, { threadId } as never, {
    experimental_rpcContract: sourceControlContract,
    pluginId: "source-control",
    context: { threadId: routeThread },
    experimental_panel: { openTab },
  });
}

/** A link as bb's Markdown draws one: its own click handler opens the URL and prevents the default. */
function markdownLink(href: string, inside?: HTMLElement): HTMLAnchorElement {
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.target = "_blank";
  anchor.textContent = href;
  anchor.addEventListener("click", (event) => {
    reachedBb.push(href);
    event.preventDefault();
  });
  (inside ?? document.body).append(anchor);
  return anchor;
}

// ── Other plugins' asks (Tasks' PR pill, GenUI's buttons) ─────────────
// Each test joins the real asker (`requestPullRequestReview`) to the real
// taker (this app's content script and pane). A click always opens
// something: the Review, or GitHub through the caller's fallback.

const OPENS_PR_TAB = [{ method: "openTab", options: { params: { pr: "acme/api#12" } } }];

/** A caller that opens the thread itself, as Tasks' pill does, counting its GitHub fallbacks. */
function opener(threadId = "thr_a") {
  const github: string[] = [];
  const taken = requestPullRequestReview({
    url: PR,
    threadId,
    navigating: true,
    fallback: () => github.push(PR),
  });
  return { taken, github };
}

test("a message link that opens at once retires an older waiting ask too", () => {
  vi.useFakeTimers();
  const older = opener("thr_a");
  pane("thr_b");
  fireEvent.click(markdownLink(PR));
  vi.advanceTimersByTime(PENDING_MS);
  expect(older.github).toEqual([]);
});

test("a pull request Source Control just failed to show is not advertised as opening in Review", () => {
  const changes = vi.fn();
  const listening = new AbortController();
  onPullRequestReviewAvailabilityChange(changes, listening.signal);
  pane();
  changes.mockClear();
  expect(isPullRequestReviewAvailable("thr_a", PR)).toBe(true);
  rememberMiss("pr:acme/api#12", "thr_a", "No access.");
  expect(changes).toHaveBeenCalled();
  expect(isPullRequestReviewAvailable("thr_a", PR)).toBe(false);
  expect(isPullRequestReviewAvailable("thr_a", "https://github.com/acme/api/pull/13")).toBe(true);
  expect(isPullRequestReviewAvailable("thr_a")).toBe(true);
  listening.abort();
});

test("a cached pull request whose pane declines the tab falls back like any other", () => {
  rememberChange("pr:acme/api#12", KEY, "thr_a");
  const ask = opener();
  expect(ask.taken).toBe(true);
  const slot = pane("thr_a", () => false);
  expect(ask.github).toEqual([PR]);
  // Not the review page: the caller offers GitHub.
  expect(slot.inspection.navigateCalls).toEqual([]);
});

test("asks Source Control cannot take go to GitHub: no pull request, a recent miss, no side panel", () => {
  const files = requestPullRequestReview({
    url: `${PR}/files`,
    threadId: "thr_a",
    navigating: true,
    fallback: () => {},
  });
  expect(files).toBe(false);
  rememberMiss("pr:acme/api#12", "thr_a", "No access.");
  expect(opener().taken).toBe(false);
  resetKnownPullRequests();
  pane("thr_a", () => false);
  expect(opener().taken).toBe(false);
});

test("split panes route plain clicks inside a pane to that pane's opener, and fall back to the in-view pane", () => {
  const paneA = pane("thr_a", () => true, "thr_a");
  const paneB = pane("thr_a", () => true, "thr_b");

  const containerA = document.createElement("div");
  containerA.setAttribute("data-thread-id", "thr_a");
  const containerB = document.createElement("div");
  containerB.setAttribute("data-thread-id", "thr_b");
  document.body.append(containerA, containerB);

  // Clicking a link inside pane B opens beside thr_b, not thr_a.
  fireEvent.click(markdownLink(PR, containerB));
  expect(paneB.inspection.experimental_panelCalls).toMatchObject(OPENS_PR_TAB);
  expect(paneA.inspection.experimental_panelCalls).toEqual([]);

  // Clicking a link inside pane A opens beside thr_a.
  fireEvent.click(markdownLink(PR, containerA));
  expect(paneA.inspection.experimental_panelCalls).toMatchObject(OPENS_PR_TAB);

  // Clicking a bare link with no thread container falls back to the in-view pane (thr_a).
  fireEvent.click(markdownLink(PR));
  expect(paneA.inspection.experimental_panelCalls).toHaveLength(2);
  expect(paneB.inspection.experimental_panelCalls).toHaveLength(1);

  // Unmounting pane A leaves pane B's opener working for its own container.
  paneA.unmount();
  fireEvent.click(markdownLink(PR, containerB));
  expect(paneB.inspection.experimental_panelCalls).toHaveLength(2);
});
