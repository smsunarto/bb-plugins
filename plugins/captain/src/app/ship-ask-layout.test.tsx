// @vitest-environment jsdom
/**
 * The ship ask's layout contract (BBP-282): the banner card is its one
 * surface, so nothing inside the ask draws a bordered box, badge or alert of
 * its own, in every ship path and loading state. Also the whole-title helper
 * and the ship row's quiet Later.
 */
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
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
  options: {
    /** An ask from before previews were cached: no `ship` on the queue item. */
    legacy?: boolean;
    /** What the fallback `shipTaskTitle` read returns for older asks without stored `taskTitle`. */
    readTitle?: string | null;
    /** An answer already given, so the row shows Sending…. */
    answer?: string;
  } = {},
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
    answer: options.answer ?? null,
    head: HEAD,
    verdict: "passed",
    shipPath: data.path,
    ship: options.legacy ? null : toShipPreview(data),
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
      shipTaskTitle: () => {
        titleReads += 1;
        return { title: options.readTitle ?? null };
      },
    },
  });
}

let titleReads = 0;

/** A class token that draws a border: `border`, `border-t`, `border-2`, `border-x-4`… */
const BORDER_WIDTH = /^(?:[a-z-]+:)*border(?:-[xytrbse])?(?:-\d+|-\[[^\]]+\])?$/u;
const EDGE = surface.edge === undefined ? [] : String(surface.edge).split(/\s+/u).filter(Boolean);

/**
 * Every element of the ask that draws a surface of its own inside the banner
 * card: the ask's wrapper and everything in it, and likewise the title's and
 * the action row's wrappers. Controls are not surfaces.
 */
function nestedSurfaces(ask: HTMLElement): string[] {
  const card = ask.closest<HTMLElement>("[data-testid=captain-needs-you]");
  const title = card?.querySelector<HTMLElement>("[data-testid=ship-title]")?.parentElement;
  const actions = card?.querySelector<HTMLElement>("[data-captain-answer-row]");
  const roots = [ask, title, actions].filter((root): root is HTMLElement => root != null);
  const found: string[] = [];
  const nodes: HTMLElement[] = [];
  for (const root of roots) nodes.push(root, ...root.querySelectorAll<HTMLElement>("*"));
  for (const node of nodes) {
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
    // The links left the ask for its action row.
    expect(ask.querySelector("[data-testid=ship-source-control-link]")).toBeNull();
    expect(ask.querySelector("[data-testid=ship-jump-to-review]")).toBeNull();
    // CI shows only when it is not a clean pass, and then among the evidence.
    const badge = slot.queryByTestId("ship-checks-badge");
    if (_name === "PR, CI passing" || _name === "review loading") expect(badge).toBeNull();
    else expect(badge !== null && evidence.contains(badge)).toBe(true);
    expect(evidence.contains(slot.getByTestId("ship-work-summary"))).toBe(true);
  });

  test("the PR title is one line with its whole text in its tooltip, and the facts all stay", async () => {
    const slot = renderShip(summary(), () => ({ summary: summary(), unavailableReason: null }));
    const title = await slot.findByTestId("ship-pr-title");
    expect(title.textContent).toBe("fix(captain): clean up the ship ask banner");
    // A label, so one line (BBP-286); the layout test checks it in Chromium.
    expect(title.className).toMatch(/\btruncate\b/u);
    expect(title.title).toBe("fix(captain): clean up the ship ask banner");
    const ask = slot.getByTestId("captain-ship-ask");
    for (const fact of [
      "Ships PR #402 into main",
      HEAD.slice(0, 7),
      "Review passed · 2 rounds",
      "8 files",
      "+2953",
      "−78",
      "View diff",
    ]) {
      expect(ask.textContent).toContain(fact);
    }
    // Trimmed: the clean CI pass and the commit count.
    expect(ask.textContent).not.toContain("checks passed");
    expect(ask.textContent).not.toMatch(/\d+ commits?/u);
  });

  test("the path line carries no icon: the Source Control link's is the one git glyph", async () => {
    const slot = renderShip(summary(), () => ({ summary: summary(), unavailableReason: null }));
    const pathLine = await slot.findByTestId("ship-path-line");
    expect(pathLine.querySelector("[data-icon]")).toBeNull();
    const link = await slot.findByTestId("ship-source-control-link");
    expect(link.querySelector('[data-icon="GitPullRequest"]')).not.toBeNull();
  });

  test("the links trail the action row as a quiet group, after Ship, Don't ship and Later", async () => {
    const slot = renderShip(summary(), () => ({ summary: summary(), unavailableReason: null }));
    const later = await slot.findByRole("button", { name: "Remind me later" });
    const footer = later.closest("[data-captain-ship-footer]")!;
    const order = [...footer.querySelectorAll("a, button")].map(
      (each) =>
        each.getAttribute("data-testid") ?? each.getAttribute("aria-label") ?? each.textContent,
    );
    // Room for one more quiet action after Later, such as Dismiss.
    expect(order.slice(0, 3)).toEqual(["ShipRecommended", "Don’t ship", "Remind me later"]);
    expect(order.slice(-2)).toEqual(["ship-source-control-link", "ship-jump-to-review"]);
    // Their own group, outside the answer row that swaps out.
    const group = footer.querySelector("[data-captain-ship-links]")!;
    expect(group.closest("[data-captain-answer-row]")).toBeNull();
    for (const id of ["ship-source-control-link", "ship-jump-to-review"]) {
      expect(group.contains(slot.getByTestId(id))).toBe(true);
      expect(slot.getByTestId(id).getAttribute("title")).toBeTruthy();
    }
  });

  test("the links stay, unremounted, while the Don't ship answer box is open", async () => {
    const slot = renderShip(summary(), () => ({ summary: summary(), unavailableReason: null }));
    const group = (await slot.findByTestId("ship-source-control-link")).closest(
      "[data-captain-ship-links]",
    )!;
    // Shift-click opens the answer box prefilled with the option.
    fireEvent.click(slot.getByRole("button", { name: "Don’t ship" }), { shiftKey: true });
    const box = await slot.findByRole("textbox");
    expect(slot.queryByRole("button", { name: "Remind me later" })).toBeNull();
    const footer = box.closest("[data-captain-ship-footer]")!;
    // The same group node: the review stays one tap away, and the draft is kept.
    expect(footer.querySelector("[data-captain-ship-links]")).toBe(group);
    expect(group.isConnected).toBe(true);
    expect(within(group as HTMLElement).getByTestId("ship-jump-to-review")).toBeTruthy();
    expect(within(group as HTMLElement).getByTestId("ship-source-control-link")).toBeTruthy();
  });

  test("the links stay while an answered ask shows Sending…", async () => {
    const slot = renderShip(
      summary(),
      () => ({ summary: summary(), unavailableReason: null }),
      undefined,
      undefined,
      { answer: "Hold" },
    );
    const status = await slot.findByText(/Sending/u);
    expect(slot.queryByRole("button", { name: "Ship Recommended" })).toBeNull();
    const footer = status.closest("[data-captain-ship-footer]")!;
    const group = footer.querySelector<HTMLElement>("[data-captain-ship-links]")!;
    expect(within(group).getByTestId("ship-source-control-link")).toBeTruthy();
    expect(within(group).getByTestId("ship-jump-to-review")).toBeTruthy();
  });

  test("Remind me later is the ship row's quiet Later, after Ship and Don't ship, then Dismiss", async () => {
    const slot = renderShip(summary(), () => ({ summary: summary(), unavailableReason: null }));
    const later = await slot.findByRole("button", { name: "Remind me later" });
    expect(later.textContent).toBe("Later");
    expect(later.getAttribute("data-variant")).not.toBe("outline");
    const row = later.closest("[data-captain-answer-row]")!;
    const names = [...row.querySelectorAll("button")].map(
      (each) => each.getAttribute("aria-label") ?? each.textContent,
    );
    expect(names).toEqual(["ShipRecommended", "Don’t ship", "Remind me later", "Dismiss"]);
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
    // One line that truncates (BBP-286); More opens it whole.
    expect(slot.getByTestId("ship-title").className).toContain("truncate");
    expect(slot.getByTestId("ship-title").className).not.toContain("line-clamp");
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
    expect(shipAskTitle("Other BBP-1: Cut…", "BBP-1", "Cut off")).toBe("Other BBP-1: Cut…");
  });

  test("restores a pre-rename Merge ask under its own verb", () => {
    const clipped = `Merge ${TASK}: ${LONG_TITLE}`.slice(0, 79).trimEnd() + "…";
    expect(shipAskTitle(clipped, TASK, LONG_TITLE)).toBe(`Merge ${TASK}: ${LONG_TITLE}`);
  });
});

describe("ship ask layout, round 1", () => {
  test("a surface drawn on the ask's own wrapper fails the contract", async () => {
    const slot = renderShip(summary(), () => ({ summary: summary(), unavailableReason: null }));
    const ask = await slot.findByTestId("captain-ship-ask");
    await slot.findByText("feat(captain): flatten the ship ask");
    expect(nestedSurfaces(ask)).toEqual([]);
    expect(EDGE.length).toBeGreaterThan(0);
    ask.classList.add(...EDGE);
    expect(nestedSurfaces(ask)).toEqual(["div.surface-edge"]);
    ask.classList.remove(...EDGE);
    // The title's and the action row's wrappers are covered too.
    const title = slot.getByTestId("ship-title").parentElement!;
    title.classList.add("border");
    const row = ask
      .closest("[data-testid=captain-needs-you]")!
      .querySelector<HTMLElement>("[data-captain-answer-row]")!;
    row.classList.add("border-t");
    expect(nestedSurfaces(ask)).toEqual(["div.border", "div.border-t"]);
  });

  test("a task outside activeTasks gets its whole title from stored ship.taskTitle without a read, and older asks fall back to shipTaskTitle", async () => {
    titleReads = 0;
    const clipped = `Ship ${TASK}: ${LONG_TITLE}`.slice(0, 79).trimEnd() + "…";
    const withTitle = { ...summary(), taskTitle: LONG_TITLE };
    const stored = renderShip(
      withTitle,
      () => ({ summary: withTitle, unavailableReason: null }),
      clipped,
      undefined,
      { readTitle: LONG_TITLE },
    );
    await waitFor(() =>
      expect(stored.getByTestId("ship-title").textContent).toBe(`Ship ${TASK}: ${LONG_TITLE}`),
    );
    expect(titleReads).toBe(0);
    cleanup();

    const legacy = renderShip(
      summary(),
      () => ({ summary: summary(), unavailableReason: null }),
      clipped,
      undefined,
      { readTitle: LONG_TITLE },
    );
    await waitFor(() =>
      expect(legacy.getByTestId("ship-title").textContent).toBe(`Ship ${TASK}: ${LONG_TITLE}`),
    );
    expect(titleReads).toBe(1);
  });

  test("a whole title in activeTasks needs no read, and an uncut title reads nothing", async () => {
    titleReads = 0;
    const clipped = `Ship ${TASK}: ${LONG_TITLE}`.slice(0, 79).trimEnd() + "…";
    const active = renderShip(
      summary(),
      () => ({ summary: summary(), unavailableReason: null }),
      clipped,
      LONG_TITLE,
    );
    await waitFor(() =>
      expect(active.getByTestId("ship-title").textContent).toBe(`Ship ${TASK}: ${LONG_TITLE}`),
    );
    cleanup();
    const short = renderShip(summary(), () => ({ summary: summary(), unavailableReason: null }));
    await short.findByText("feat(captain): flatten the ship ask");
    expect(titleReads).toBe(0);
  });

  test("a pre-rename Merge ask gets its whole title back under its own verb", async () => {
    const clipped = `Merge ${TASK}: ${LONG_TITLE}`.slice(0, 79).trimEnd() + "…";
    const slot = renderShip(
      summary(),
      () => ({ summary: summary(), unavailableReason: null }),
      clipped,
      LONG_TITLE,
    );
    await waitFor(() =>
      expect(slot.getByTestId("ship-title").textContent).toBe(`Merge ${TASK}: ${LONG_TITLE}`),
    );
  });

  test("when a resize makes More go while it has focus, focus moves to the banner", async () => {
    const observers: { callback: ResizeObserverCallback; targets: Element[] }[] = [];
    let clipped = true;
    const previous = globalThis.ResizeObserver;
    const isTitle = (node: HTMLElement) => node.getAttribute("data-testid") === "ship-title";
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return isTitle(this) ? (clipped ? 640 : 320) : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return isTitle(this) ? 320 : 0;
      },
    });
    globalThis.ResizeObserver = class {
      readonly entry: { callback: ResizeObserverCallback; targets: Element[] };
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, targets: [] };
        observers.push(this.entry);
      }
      observe(target: Element) {
        this.entry.targets.push(target);
        this.entry.callback([{ target } as ResizeObserverEntry], this as never);
      }
      unobserve() {}
      disconnect() {
        observers.splice(observers.indexOf(this.entry), 1);
      }
    } as unknown as typeof ResizeObserver;
    try {
      const slot = renderShip(
        summary(),
        () => ({ summary: summary(), unavailableReason: null }),
        `Ship ${TASK}: ${LONG_TITLE}`,
      );
      const card = await slot.findByTestId("captain-needs-you");
      const more = await slot.findByRole("button", { name: "More" });
      expect(more.hidden).toBe(false);
      act(() => more.focus());
      expect(document.activeElement).toBe(more);
      // The banner widens: one line now holds the whole title.
      clipped = false;
      act(() => {
        for (const each of observers) {
          each.callback(
            each.targets.map((target) => ({ target }) as ResizeObserverEntry),
            {} as ResizeObserver,
          );
        }
      });
      expect(more.hidden).toBe(true);
      expect(document.activeElement).toBe(card);
    } finally {
      globalThis.ResizeObserver = previous;
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollWidth;
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
    }
  });

  test("More shows when the title overflows by a single pixel", async () => {
    // Chromium measured the reviewer's title at 319px in a 318px line.
    const isTitle = (node: HTMLElement) => node.getAttribute("data-testid") === "ship-title";
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return isTitle(this) ? 319 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return isTitle(this) ? 318 : 0;
      },
    });
    const previous = globalThis.ResizeObserver;
    // Measures once, on observe, as a first layout does.
    globalThis.ResizeObserver = class {
      readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element) {
        this.callback([{ target } as ResizeObserverEntry], this as never);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      const slot = renderShip(
        summary(),
        () => ({ summary: summary(), unavailableReason: null }),
        `Ship ${TASK}: update release plan audit`,
      );
      const more = await slot.findByRole("button", { name: "More", hidden: true });
      await waitFor(() => expect(more.hidden).toBe(false));
    } finally {
      globalThis.ResizeObserver = previous;
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollWidth;
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
    }
  });

  test("an ask without a cached preview reserves its touch rows while it loads", async () => {
    const slot = renderShip(
      summary(DIRECT),
      () => new Promise<never>(() => {}),
      undefined,
      undefined,
      {
        legacy: true,
      },
    );
    const loading = await slot.findByTestId("ship-loading");
    const coarse = [...loading.querySelectorAll("div")].filter((node) =>
      node.className.includes("pointer-coarse:h-11"),
    );
    // The path line and the counts row; the links load in the action row.
    expect(coarse).toHaveLength(2);
  });
});
