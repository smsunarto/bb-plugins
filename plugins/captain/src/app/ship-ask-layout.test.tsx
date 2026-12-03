// @vitest-environment jsdom
/**
 * The ship ask's layout contract (BBP-282): the banner card is its one
 * surface, so nothing inside the ask draws a bordered box, badge or alert of
 * its own, in every ship path and loading state. Also the whole-title helper
 * and the ship row's quiet Later.
 */
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import { surface } from "@bb-plugins/ui/surface";
import type { QueueItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import { toShipPreview, type ShipReviewResult, type ShipSummary } from "../contract/ship.ts";
import { shipAskTitle } from "./ship-ask.tsx";

const app = await loadPluginApp(() => import("./app.tsx"));
const banner = app.composerCustomizations.find((each) => each.id === "needs-you")!.banners![0]!;

const CAPTAIN = "thr_captain1";
const HEAD = "a".repeat(40);
const TASK = "BBP-282";
const LONG_TITLE =
  "Convex P0: foundations, auth bridge, CI wiring and size centralisation for every studio surface that reads the new layout";

afterEach(cleanup);

function summary(overrides: Partial<ShipSummary> = {}): ShipSummary {
  return {
    path: "pr",
    head: HEAD,
    mergeBase: "b".repeat(40),
    targetBranch: "main",
    repo: "smsunarto/bb-plugins",
    crewBranch: "scott/bbp-282",
    pr: {
      number: 402,
      title: "fix(captain): clean up the ship ask banner",
      url: "https://github.com/smsunarto/bb-plugins/pull/402",
      state: "open",
      baseBranch: "main",
      headSha: HEAD,
      headBranch: "scott/bbp-282",
      headOwner: "smsunarto",
    },
    verdict: "passed",
    reviewRounds: 2,
    note: null,
    commits: [
      { sha: "c".repeat(40), subject: "feat(captain): flatten the ship ask" },
      { sha: "d".repeat(40), subject: "test(captain): no nested surfaces" },
    ],
    commitsTruncated: false,
    files: Array.from({ length: 8 }, (_, index) => ({
      path: `plugins/captain/src/app/file-${index}.tsx`,
      previousPath: null,
      status: "modified" as const,
      additions: 10 + index,
      deletions: index,
      binary: false,
    })),
    filesTruncated: false,
    totalAdditions: 2953,
    totalDeletions: 78,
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

const DIRECT: Partial<ShipSummary> = { path: "direct", pr: null };

function renderShip(
  data: ShipSummary,
  review: () => ShipReviewResult | Promise<ShipReviewResult>,
  text = `Ship ${TASK}: Ship ask banner layout`,
  taskTitle?: string,
) {
  const item: QueueItem = {
    kind: "ask",
    key: "ask:a1",
    id: "a1",
    askKind: "ship",
    text,
    detail: "Review passed.",
    options: ["Ship", "Hold"],
    task: TASK,
    since: Date.now() - 60_000,
    answer: null,
    head: HEAD,
    verdict: "passed",
    shipPath: data.path,
    ship: toShipPreview(data),
    captainProjectId: "proj_home",
    snoozedUntil: null,
    skipOrder: null,
  };
  return renderSlot(banner as never, {} as never, {
    experimental_rpcContract: captainContract,
    composer: { scope: { kind: "thread", threadId: CAPTAIN } },
    context: { projectId: "proj_home", threadId: CAPTAIN },
    openUrl: () => true,
    rpc: {
      captains: () => ({ ids: [CAPTAIN] }),
      asks: () => ({ items: [item] }),
      crew: () => ({ items: [] }),
      activeTasks: () => ({
        tasks:
          taskTitle === undefined
            ? []
            : [
                {
                  key: TASK,
                  title: taskTitle,
                  status: "in_review",
                  ready: true,
                  crew: null,
                  updatedAt: Date.now(),
                },
              ],
        total: taskTitle === undefined ? 0 : 1,
        truncated: false,
        crewError: null,
        unavailable: [],
        owners: "ready",
      }),
      shipReview: review,
    },
  });
}

/** A class token that draws a border: `border`, `border-t`, `border-2`, `border-x-4`… */
const BORDER_WIDTH = /^(?:[a-z-]+:)*border(?:-[xytrbse])?(?:-\d+|-\[[^\]]+\])?$/u;
const EDGE = surface.edge === undefined ? [] : String(surface.edge).split(/\s+/u).filter(Boolean);

/** Every element inside the ask that draws a surface of its own; controls are not surfaces. */
function nestedSurfaces(ask: HTMLElement): string[] {
  const found: string[] = [];
  for (const node of ask.querySelectorAll<HTMLElement>("*")) {
    if (node.closest("button, a, [role=dialog]") !== null) continue;
    const slot = node.getAttribute("data-slot");
    if (slot === "badge" || slot === "alert" || slot === "card") {
      found.push(`data-slot=${slot}`);
      continue;
    }
    const tokens = (node.getAttribute("class") ?? "").split(/\s+/u).filter(Boolean);
    const edge = EDGE.length > 0 && EDGE.every((token) => tokens.includes(token));
    const border = tokens.find((token) => BORDER_WIDTH.test(token));
    if (edge || border !== undefined) {
      found.push(`${node.tagName.toLowerCase()}.${edge ? "surface-edge" : border}`);
    }
  }
  return found;
}

describe("ship ask layout", () => {
  const cases: [string, ShipSummary, () => ShipReviewResult | Promise<ShipReviewResult>][] = [
    ["PR, CI passing", summary(), () => ({ summary: summary(), unavailableReason: null })],
    [
      "direct, no CI checks",
      summary({ ...DIRECT, checks: { ...summary().checks, status: "none", total: 0, items: [] } }),
      () => ({
        summary: summary({
          ...DIRECT,
          checks: { ...summary().checks, status: "none", total: 0, items: [] },
        }),
        unavailableReason: null,
      }),
    ],
    [
      "CI failing, head moved",
      summary({
        checks: {
          status: "failed",
          passed: 1,
          pending: 0,
          failed: 2,
          total: 3,
          items: [
            { name: "lint", state: "failed", url: null },
            { name: "test", state: "failed", url: null },
          ],
        },
        headMoved: { currentHead: "e".repeat(40), source: "pr" },
      }),
      () => ({
        summary: summary({
          checks: {
            status: "failed",
            passed: 1,
            pending: 0,
            failed: 2,
            total: 3,
            items: [
              { name: "lint", state: "failed", url: null },
              { name: "test", state: "failed", url: null },
            ],
          },
          headMoved: { currentHead: "e".repeat(40), source: "pr" },
        }),
        unavailableReason: null,
      }),
    ],
    ["review loading", summary(), () => new Promise<never>(() => {})],
    ["review failed", summary(DIRECT), () => Promise.reject(new Error("gh auth expired"))],
  ];

  test.each(cases)("%s: nothing inside the ask draws its own box", async (_name, data, review) => {
    const slot = renderShip(data, review);
    const ask = await slot.findByTestId("captain-ship-ask");
    await slot.findByTestId("ship-path-line");
    if (_name === "review failed") await slot.findByTestId("ship-worklist-error");
    if (_name !== "review loading" && _name !== "review failed") {
      await slot.findByText("feat(captain): flatten the ship ask");
    }
    expect(nestedSurfaces(ask)).toEqual([]);
    // Where it goes, then the evidence, in reading order.
    const where = ask.querySelector('[data-ship-group="where"]')!;
    const evidence = ask.querySelector('[data-ship-group="evidence"]')!;
    expect(where.compareDocumentPosition(evidence) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(where.contains(slot.getByTestId("ship-links-card"))).toBe(true);
    expect(evidence.contains(slot.getByTestId("ship-checks-badge"))).toBe(true);
    expect(evidence.contains(slot.getByTestId("ship-work-summary"))).toBe(true);
  });

  test("the PR title wraps in full and the facts all stay", async () => {
    const slot = renderShip(summary(), () => ({ summary: summary(), unavailableReason: null }));
    const title = await slot.findByTestId("ship-pr-title");
    expect(title.textContent).toBe("fix(captain): clean up the ship ask banner");
    expect(title.className).not.toMatch(/\btruncate\b/u);
    const ask = slot.getByTestId("captain-ship-ask");
    for (const fact of [
      "Ships PR #402 into main",
      HEAD.slice(0, 7),
      "Review passed · 2 rounds",
      "3 checks passed",
      "2 commits",
      "8 files",
      "+2953",
      "−78",
      "View diff",
      `Open ${TASK}`,
    ]) {
      expect(ask.textContent).toContain(fact);
    }
  });

  test("Remind me later is the ship row's quiet Later, after Ship and Don't ship", async () => {
    const slot = renderShip(summary(), () => ({ summary: summary(), unavailableReason: null }));
    const later = await slot.findByRole("button", { name: "Remind me later" });
    expect(later.textContent).toBe("Later");
    expect(later.getAttribute("data-variant")).not.toBe("outline");
    const row = later.closest("[data-captain-answer-row]")!;
    const names = [...row.querySelectorAll("button")].map(
      (each) => each.getAttribute("aria-label") ?? each.textContent,
    );
    expect(names).toEqual(["ShipRecommended", "Don’t ship", "Remind me later"]);
  });

  test("a clipped ship title shows the task's whole title when the task read has it", async () => {
    const clipped = `Ship ${TASK}: ${LONG_TITLE}`.slice(0, 79).trimEnd() + "…";
    const slot = renderShip(
      summary(),
      () => ({ summary: summary(), unavailableReason: null }),
      clipped,
      LONG_TITLE,
    );
    await waitFor(() =>
      expect(slot.getByTestId("ship-title").textContent).toBe(`Ship ${TASK}: ${LONG_TITLE}`),
    );
    expect(slot.getByTestId("ship-title").className).toContain("line-clamp-2");
  });
});

describe("shipAskTitle", () => {
  test("restores a clipped title from the task's title", () => {
    const clipped = `Ship ${TASK}: ${LONG_TITLE}`.slice(0, 79).trimEnd() + "…";
    expect(shipAskTitle(clipped, TASK, LONG_TITLE)).toBe(`Ship ${TASK}: ${LONG_TITLE}`);
  });

  test("keeps the ask's text when it was not clipped, the task is unknown, or titles differ", () => {
    expect(shipAskTitle(`Ship ${TASK}: Short`, TASK, "Short")).toBe(`Ship ${TASK}: Short`);
    expect(shipAskTitle("Ship BBP-1: Cut…", null, "Cut off")).toBe("Ship BBP-1: Cut…");
    expect(shipAskTitle("Ship BBP-1: Cut…", "BBP-1", undefined)).toBe("Ship BBP-1: Cut…");
    expect(shipAskTitle("Ship BBP-1: Cut…", "BBP-1", "Renamed since")).toBe("Ship BBP-1: Cut…");
  });
});
