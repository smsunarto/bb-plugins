// @vitest-environment jsdom
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import type { QueueItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import {
  sourceControlReviewUrl,
  toShipPreview,
  type ShipLinks,
  type ShipSummary,
} from "../contract/ship.ts";

const app = await loadPluginApp(() => import("./app.tsx"));
const banner = app.composerCustomizations.find((each) => each.id === "needs-you")!.banners![0]!;

const CAPTAIN = "thr_captain1";
const CAPTAIN_PROJECT = "proj_captain_home";
const OTHER_SPLIT_PROJECT = "proj_other_split";
const HEAD = "a".repeat(40);
const MERGE_BASE = "b".repeat(40);

afterEach(cleanup);

function makeSummary(overrides: Partial<ShipSummary> = {}): ShipSummary {
  return {
    path: "pr",
    head: HEAD,
    mergeBase: MERGE_BASE,
    targetBranch: "main",
    repo: "smsunarto/bb-plugins",
    crewBranch: "scott/bbp-185",
    pr: {
      number: 297,
      title: "Add Source Control and Jump to review links",
      url: "https://github.com/smsunarto/bb-plugins/pull/297",
      state: "open",
      baseBranch: "main",
      headSha: HEAD,
      headBranch: "scott/bbp-185",
      headOwner: "smsunarto",
    },
    verdict: "passed",
    reviewRounds: 1,
    note: null,
    commits: [{ sha: HEAD, subject: "feat(captain): add ship-ask links" }],
    commitsTruncated: false,
    files: [
      {
        path: "plugins/captain/src/app/ship-links-card.tsx",
        previousPath: null,
        status: "added",
        additions: 120,
        deletions: 0,
        binary: false,
      },
    ],
    filesTruncated: false,
    totalAdditions: 120,
    totalDeletions: 0,
    checks: {
      status: "passed",
      passed: 3,
      pending: 0,
      failed: 0,
      total: 3,
      items: [{ name: "Test", state: "passed", url: null }],
    },
    checksCapturedAt: Date.now() - 10_000,
    checksStale: false,
    headMoved: null,
    unavailableReason: null,
    diffAvailable: true,
    ...overrides,
  };
}

function renderShipBanner(options: {
  summary: ShipSummary | null;
  links?: ShipLinks;
  itemOverrides?: Partial<Extract<QueueItem, { kind: "ask" }>>;
  routeProjectId?: string;
  pendingReview?: boolean;
}) {
  const summary = options.summary;
  const item: QueueItem = {
    kind: "ask",
    key: "ask:a1",
    id: "a1",
    askKind: "ship",
    text: "Ship BBP-185?",
    detail: "Review passed.",
    options: ["Ship", "Hold"],
    task: "BBP-185",
    since: Date.now() - 60_000,
    answer: null,
    head: HEAD,
    verdict: "passed",
    shipPath: summary?.path ?? "pr",
    ship: summary === null ? null : toShipPreview(summary),
    captainProjectId: CAPTAIN_PROJECT,
    snoozedUntil: null,
    skipOrder: null,
    ...options.itemOverrides,
  };
  return renderSlot(banner as never, {} as never, {
    experimental_rpcContract: captainContract,
    composer: { scope: { kind: "thread", threadId: CAPTAIN } },
    context: {
      projectId: options.routeProjectId ?? OTHER_SPLIT_PROJECT,
      threadId: CAPTAIN,
    },
    openUrl: () => true,
    rpc: {
      captains: () => ({ ids: [CAPTAIN] }),
      asks: () => ({ items: [item] }),
      crew: () => ({ items: [] }),
      shipReview: () =>
        options.pendingReview
          ? new Promise(() => {})
          : {
              summary,
              unavailableReason: summary === null ? "ship snapshot unavailable" : null,
              ...(options.links === undefined ? {} : { links: options.links }),
            },
    },
  });
}

describe("the ship ask's links in its action row", () => {
  test("renders immediate links during pending first render using Captain's own projectId (not split route projectId) and navigates on click", async () => {
    const key = "gh:smsunarto/bb-plugins:smsunarto:scott/bbp-185";
    const summary = makeSummary({ sourceControlKey: key });
    const slot = renderShipBanner({
      summary,
      pendingReview: true,
      routeProjectId: OTHER_SPLIT_PROJECT,
      itemOverrides: { messageSeq: 42, captainProjectId: CAPTAIN_PROJECT },
    });

    const scLink = await slot.findByTestId("ship-source-control-link");
    expect(scLink.getAttribute("href")).toBe(sourceControlReviewUrl(key));
    expect(scLink.textContent).toContain("Source Control");
    // The PR repeats the path line, so the row names only where the link goes.
    expect(scLink.textContent).not.toContain("PR #297");
    expect(scLink.getAttribute("title")).toBe("Open PR #297 in Source Control");
    expect(scLink.closest("[data-captain-ship-footer]")).not.toBeNull();

    const jumpLink = await slot.findByTestId("ship-jump-to-review");
    expect(jumpLink.getAttribute("data-review-kind")).toBe("message");
    expect(jumpLink.getAttribute("href")).toBe(
      `/projects/${CAPTAIN_PROJECT}/threads/${CAPTAIN}#msg=42`,
    );
    expect(jumpLink.textContent).toContain("Jump to review");

    // Keyboard focus stays on the link elements when focused.
    scLink.focus();
    expect(document.activeElement).toBe(scLink);
    jumpLink.focus();
    expect(document.activeElement).toBe(jumpLink);

    // Click behavior triggers BB navigation intents for both links.
    fireEvent.click(scLink);
    fireEvent.click(jumpLink);
    expect(slot.inspection.navigateCalls).toEqual([
      { method: "openUrl", url: sourceControlReviewUrl(key) },
      { method: "openUrl", url: `/projects/${CAPTAIN_PROJECT}/threads/${CAPTAIN}#msg=42` },
    ]);
  });

  test("Direct ship ask renders pinned GitHub compare link and falls back to task detail page when no message is persisted", async () => {
    const summary = makeSummary({
      path: "direct",
      pr: null,
      targetBranch: "release/1.0",
      crewBranch: "scott/direct-fix",
    });
    const compareHref = `https://github.com/smsunarto/bb-plugins/compare/release%2F1.0...${HEAD}`;
    const slot = renderShipBanner({
      summary,
      links: {
        sourceControl: {
          kind: "external",
          href: compareHref,
          label: `release/1.0...${HEAD.slice(0, 7)}`,
        },
        review: {
          kind: "task",
          taskKey: "BBP-185",
          href: "/plugins/scott-tasks/tasks/task/BBP-185",
        },
      },
    });

    const scLink = await slot.findByTestId("ship-source-control-link");
    expect(scLink.getAttribute("data-link-kind")).toBe("external");
    expect(scLink.getAttribute("href")).toBe(compareHref);
    expect(scLink.textContent).toContain("GitHub compare");
    expect(scLink.getAttribute("title")).toBe(
      `Compare release/1.0...${HEAD.slice(0, 7)} on GitHub`,
    );

    const taskLink = await slot.findByTestId("ship-jump-to-review");
    expect(taskLink.getAttribute("data-review-kind")).toBe("task");
    expect(taskLink.getAttribute("href")).toBe("/plugins/scott-tasks/tasks/task/BBP-185");
    expect(taskLink.textContent).toContain("Open BBP-185");

    fireEvent.click(scLink);
    fireEvent.click(taskLink);
    expect(slot.inspection.navigateCalls).toEqual([
      { method: "openUrl", url: compareHref },
      { method: "openUrl", url: "/plugins/scott-tasks/tasks/task/BBP-185" },
    ]);
  });

  test("shows GitHub heading (not GitHub compare) for PR ask even when preview is null (unavailable snapshot)", async () => {
    const prSlot = renderShipBanner({
      summary: null,
      itemOverrides: { shipPath: "pr" },
      links: {
        sourceControl: {
          kind: "external",
          href: "https://github.com/smsunarto/bb-plugins/pull/297",
          label: "PR #297",
        },
        review: {
          kind: "task",
          taskKey: "BBP-185",
          href: "/plugins/scott-tasks/tasks/task/BBP-185",
        },
      },
    });

    const prLink = await prSlot.findByTestId("ship-source-control-link");
    expect(prLink.textContent).toContain("GitHub");
    expect(prLink.textContent).not.toContain("GitHub compare");
    expect(prLink.getAttribute("title")).toBe("Open PR #297 on GitHub");
    cleanup();

    const directSlot = renderShipBanner({
      summary: null,
      itemOverrides: { shipPath: "direct" },
      links: {
        sourceControl: {
          kind: "external",
          href: `https://github.com/smsunarto/bb-plugins/compare/main...${HEAD}`,
          label: `main...${HEAD.slice(0, 7)}`,
        },
        review: {
          kind: "task",
          taskKey: "BBP-185",
          href: "/plugins/scott-tasks/tasks/task/BBP-185",
        },
      },
    });

    const directLink = await directSlot.findByTestId("ship-source-control-link");
    expect(directLink.textContent).toContain("GitHub compare");
    expect(directLink.getAttribute("title")).toBe(`Compare main...${HEAD.slice(0, 7)} on GitHub`);
  });

  test("omits the review link when null, and either link when both are null", async () => {
    const summary = makeSummary();
    const onlySc = renderShipBanner({
      summary,
      itemOverrides: { task: null },
      links: {
        sourceControl: {
          kind: "external",
          href: "https://github.com/smsunarto/bb-plugins/pull/297",
          label: "PR #297",
        },
        review: null,
      },
    });
    await onlySc.findByTestId("ship-path-line");
    expect(onlySc.getByTestId("ship-source-control-link")).toBeTruthy();
    expect(onlySc.queryByTestId("ship-jump-to-review")).toBeNull();
    cleanup();

    const none = renderShipBanner({
      summary,
      itemOverrides: { task: null },
      links: { sourceControl: null, review: null },
    });
    await none.findByTestId("ship-path-line");
    await waitFor(() => {
      expect(none.queryByTestId("ship-source-control-link")).toBeNull();
      expect(none.queryByTestId("ship-jump-to-review")).toBeNull();
    });
    // Later still closes the row.
    expect(none.getByRole("button", { name: "Remind me later" })).toBeTruthy();
  });
});
