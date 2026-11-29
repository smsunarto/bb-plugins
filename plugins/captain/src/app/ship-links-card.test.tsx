// @vitest-environment jsdom
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import type { QueueItem } from "../contract/queue.ts";
import {
  sourceControlReviewUrl,
  toShipPreview,
  type ShipLinks,
  type ShipSummary,
} from "../contract/ship.ts";

const app = await loadPluginApp(() => import("./app.tsx"));
const banner = app.composerCustomizations.find((each) => each.id === "needs-you")!.banners![0]!;

const CAPTAIN = "thr_captain1";
const PROJECT = "proj_bbp";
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
      title: "feat(captain): ship ask links",
      url: "https://github.com/smsunarto/bb-plugins/pull/297",
      state: "open",
      baseBranch: "main",
      headSha: HEAD,
    },
    verdict: "passed",
    reviewRounds: 2,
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
    checks: { status: "passed", passed: 2, pending: 0, failed: 0, total: 2, items: [] },
    checksCapturedAt: 1_000_000,
    checksStale: false,
    headMoved: null,
    unavailableReason: null,
    diffAvailable: true,
    ...overrides,
  };
}

function renderShipBanner(
  summary: ShipSummary,
  links: ShipLinks | undefined,
  opts: { projectId?: string | null; messageSeq?: number | null } = {},
) {
  const item: QueueItem = {
    kind: "ask",
    key: "ask:a1",
    id: "a1",
    askKind: "ship",
    text: "Ship BBP-185: ship ask links",
    detail: `Review passed at ${HEAD}.`,
    options: ["Ship", "Hold"],
    task: "BBP-185",
    since: 900_000,
    answer: null,
    head: HEAD,
    verdict: "passed",
    shipPath: summary.path,
    ship: toShipPreview(summary),
    ...(opts.messageSeq === undefined ? {} : { messageSeq: opts.messageSeq }),
    snoozedUntil: null,
    skipOrder: null,
  };
  const slot = renderSlot(
    banner,
    {},
    {
      context: {
        threadId: CAPTAIN,
        projectId: opts.projectId === undefined ? PROJECT : opts.projectId,
      },
      rpc: {
        captains: () => ({ ids: [CAPTAIN] }),
        asks: () => ({ items: [item] }),
        crew: () => ({ items: [] }),
        shipReview: () => ({
          summary,
          unavailableReason: null,
          ...(links === undefined ? {} : { links }),
        }),
      },
    },
  );
  return slot;
}

describe("ShipLinksCard in ship-ask banner", () => {
  test("PR ship ask renders Source Control version-control page link and Jump to review message link with 44px touch classes", async () => {
    const key = "gh:smsunarto/bb-plugins:smsunarto:scott/bbp-185";
    const summary = makeSummary({ sourceControlKey: key });
    const links: ShipLinks = {
      sourceControl: {
        kind: "change",
        key,
        href: sourceControlReviewUrl(key),
        label: "PR #297",
      },
      review: {
        kind: "message",
        threadId: CAPTAIN,
        seq: 42,
      },
    };
    const slot = renderShipBanner(summary, links);
    const scLink = await slot.findByTestId("ship-source-control-link");
    const jumpLink = await slot.findByTestId("ship-jump-to-review");

    expect(scLink.getAttribute("href")).toBe(sourceControlReviewUrl(key));
    expect(scLink.getAttribute("data-link-kind")).toBe("change");
    expect(scLink.textContent).toContain("Source Control");
    expect(scLink.textContent).toContain("PR #297");
    expect(scLink.className).toContain("pointer-coarse:min-h-11");
    expect(scLink.className).toContain("pointer-coarse:min-w-11");

    expect(jumpLink.getAttribute("href")).toBe(`/projects/${PROJECT}/threads/${CAPTAIN}#msg=42`);
    expect(jumpLink.getAttribute("data-review-kind")).toBe("message");
    expect(jumpLink.textContent).toContain("Jump to review");
    expect(jumpLink.className).toContain("pointer-coarse:min-h-11");
    expect(jumpLink.className).toContain("pointer-coarse:min-w-11");
  });

  test("Direct ship ask renders Source Control branch link and Jump to review link without project prefix on personal thread", async () => {
    const key = "gh:smsunarto/bb-plugins:smsunarto:scott/direct-fix";
    const summary = makeSummary({
      path: "direct",
      pr: null,
      crewBranch: "scott/direct-fix",
      sourceControlKey: key,
    });
    const links: ShipLinks = {
      sourceControl: {
        kind: "change",
        key,
        href: sourceControlReviewUrl(key),
        label: "scott/direct-fix",
      },
      review: {
        kind: "message",
        threadId: CAPTAIN,
        seq: 17,
      },
    };
    const slot = renderShipBanner(summary, links, { projectId: "proj_personal" });
    const scLink = await slot.findByTestId("ship-source-control-link");
    const jumpLink = await slot.findByTestId("ship-jump-to-review");

    expect(scLink.getAttribute("href")).toBe(sourceControlReviewUrl(key));
    expect(scLink.textContent).toContain("Source Control");
    expect(scLink.textContent).toContain("scott/direct-fix");
    expect(jumpLink.getAttribute("href")).toBe(`/threads/${CAPTAIN}#msg=17`);
  });

  test("falls back to Crew report dialog showing report markdown, screenshots, file attachments, and Tasks link", async () => {
    const summary = makeSummary({ path: "direct", pr: null, crewBranch: "scott/fallback" });
    const links: ShipLinks = {
      sourceControl: {
        kind: "external",
        href: `https://github.com/smsunarto/bb-plugins/compare/main...${HEAD}`,
        label: "scott/fallback",
      },
      review: {
        kind: "task-report",
        taskKey: "BBP-185",
        taskHref: "/plugins/scott-tasks/tasks/task/BBP-185",
        commentId: "cmt_1",
        authorName: "Implement",
        body: "Final: verified desktop and 390px phone layouts.",
        attachments: [
          {
            id: "att_img",
            fileName: "desktop.png",
            mime: "image/png",
            sizeBytes: 24_576,
            isImage: true,
            url: "/api/v1/plugins/scott-tasks/http/attachments/download?attachmentId=att_img",
          },
          {
            id: "att_log",
            fileName: "checks.log",
            mime: "text/plain",
            sizeBytes: 512,
            isImage: false,
            url: "/api/v1/plugins/scott-tasks/http/attachments/download?attachmentId=att_log",
          },
        ],
      },
    };
    const slot = renderShipBanner(summary, links);
    const scLink = await slot.findByTestId("ship-source-control-link");
    expect(scLink.getAttribute("data-link-kind")).toBe("external");
    expect(scLink.textContent).toContain("GitHub");

    const reportBtn = await slot.findByTestId("ship-jump-to-review");
    expect(reportBtn.getAttribute("data-review-kind")).toBe("task-report");
    expect(reportBtn.textContent).toContain("Crew report (2)");
    expect(reportBtn.className).toContain("pointer-coarse:min-h-11");

    fireEvent.click(reportBtn);
    const dialog = await slot.findByTestId("captain-crew-report-dialog");
    expect(dialog.textContent).toContain("BBP-185 · Crew Final report");
    expect(dialog.textContent).toContain("Final: verified desktop and 390px phone layouts.");
    const img = within(dialog).getByRole("img", { name: "desktop.png" });
    expect(img.getAttribute("src")).toBe(
      "/api/v1/plugins/scott-tasks/http/attachments/download?attachmentId=att_img",
    );
    expect(
      within(dialog)
        .getByRole("link", { name: /checks\.log/u })
        .getAttribute("href"),
    ).toBe("/api/v1/plugins/scott-tasks/http/attachments/download?attachmentId=att_log");
    expect(
      within(dialog)
        .getByRole("link", { name: /Open BBP-185/u })
        .getAttribute("href"),
    ).toBe("/plugins/scott-tasks/tasks/task/BBP-185");
  });

  test("omits review link when none is available and hides whole card when both links are null", async () => {
    const summary = makeSummary();
    const onlySc = renderShipBanner(summary, {
      sourceControl: {
        kind: "external",
        href: "https://github.com/smsunarto/bb-plugins/pull/297",
        label: "PR #297",
      },
      review: null,
    });
    await onlySc.findByTestId("ship-path-line");
    expect(onlySc.getByTestId("ship-source-control-link")).toBeTruthy();
    expect(onlySc.queryByTestId("ship-jump-to-review")).toBeNull();
    cleanup();

    const none = renderShipBanner(summary, {
      sourceControl: null,
      review: null,
    });
    await none.findByTestId("ship-path-line");
    await waitFor(() => {
      expect(none.queryByTestId("ship-links-card")).toBeNull();
    });
  });
});
