// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import { surface } from "@bb-plugins/ui/surface";
import type { ShipReviewResult, ShipSummary } from "../contract/ship.ts";
import { shipAskTitle } from "./ship-ask.tsx";
import {
  SHIP_HEAD as HEAD,
  loadCaptainSlots,
  makeShipAsk,
  makeShipSummary,
  makeTaskItem,
  renderCaptainBanner,
} from "../../test/app-fixtures.ts";

const { banner } = await loadCaptainSlots();
const CAPTAIN = "thr_captain1";
const TASK = "BBP-282";
const LONG_TITLE =
  "Convex P0: foundations, auth bridge, CI wiring and size centralisation for every studio surface that reads the new layout";
const clippedTitle = (verb = "Ship") =>
  `${verb} ${TASK}: ${LONG_TITLE}`.slice(0, 79).trimEnd() + "…";

afterEach(cleanup);

const summary = (overrides: Partial<ShipSummary> = {}): ShipSummary =>
  makeShipSummary({
    files: Array.from({ length: 8 }, (_, index) => ({
      path: `plugins/captain/src/app/file-${index}.tsx`,
      previousPath: null,
      status: "modified" as const,
      additions: 10 + index,
      deletions: index,
      binary: false,
    })),
    totalAdditions: 2953,
    totalDeletions: 78,
    ...overrides,
  });

const DIRECT: Partial<ShipSummary> = { path: "direct", pr: null };
let titleReads = 0;

function renderShip(
  data: ShipSummary,
  options: {
    review?: () => ShipReviewResult | Promise<ShipReviewResult>;
    text?: string;
    taskTitle?: string;
    legacy?: boolean;
    readTitle?: string | null;
    answer?: string;
  } = {},
) {
  const item = makeShipAsk(options.legacy ? null : data, {
    text: options.text ?? `Ship ${TASK}: Ship ask banner layout`,
    task: TASK,
    answer: options.answer ?? null,
    shipPath: data.path,
  });
  return renderCaptainBanner(banner, {
    threadId: CAPTAIN,
    captains: [CAPTAIN],
    asks: [item],
    tasks:
      options.taskTitle === undefined
        ? []
        : [
            makeTaskItem({
              key: TASK,
              title: options.taskTitle,
              status: "in_review",
              ready: true,
              crew: null,
            }),
          ],
    context: { projectId: "proj_home", threadId: CAPTAIN },
    rpc: {
      shipReview: options.review ?? (() => ({ summary: data, unavailableReason: null })),
      shipTaskTitle: () => {
        titleReads += 1;
        return { title: options.readTitle ?? null };
      },
    },
  }).slot;
}

const BORDER_WIDTH = /^(?:[a-z-]+:)*border(?:-[xytrbse])?(?:-\d+|-\[[^\]]+\])?$/u;
const EDGE = surface.edge === undefined ? [] : String(surface.edge).split(/\s+/u).filter(Boolean);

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

const LAYOUT_CASES: [string, ShipSummary, (() => ShipReviewResult | Promise<ShipReviewResult>)?][] =
  [
    ["PR, CI passing", summary()],
    [
      "direct, no CI checks",
      summary({ ...DIRECT, checks: { ...summary().checks, status: "none", total: 0, items: [] } }),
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
    ],
    ["review loading", summary(), () => new Promise<never>(() => {})],
    ["review failed", summary(DIRECT), () => Promise.reject(new Error("gh auth expired"))],
  ];

describe("ship ask layout", () => {
  test.each(LAYOUT_CASES)(
    "%s: nothing inside the ask draws its own box",
    async (name, data, review) => {
      const slot = renderShip(data, { review });
      const ask = await slot.findByTestId("captain-ship-ask");
      await slot.findByTestId("ship-path-line");
      if (name === "review failed") await slot.findByTestId("ship-error-reason");
      if (name === "CI failing, head moved") await slot.findByTestId("ship-head-moved");
      expect(nestedSurfaces(ask)).toEqual([]);
      const where = ask.querySelector('[data-ship-group="where"]')!;
      const evidence = ask.querySelector('[data-ship-group="evidence"]')!;
      expect(
        where.compareDocumentPosition(evidence) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(ask.querySelector("[data-testid=ship-source-control-link]")).toBeNull();
      expect(ask.querySelector("[data-testid=ship-jump-to-review]")).toBeNull();
      const badge = slot.queryByTestId("ship-checks-badge");
      if (name === "PR, CI passing" || name === "review loading") expect(badge).toBeNull();
      else expect(badge !== null && evidence.contains(badge)).toBe(true);
      expect(evidence.contains(slot.getByTestId("ship-work-summary"))).toBe(true);
    },
  );

  test("the PR title is one line with its whole text in its tooltip, and the facts all stay", async () => {
    const slot = renderShip(summary());
    const title = await slot.findByTestId("ship-pr-title");
    expect(title.textContent).toBe("fix(captain): clean up the ship ask banner");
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
    expect(ask.textContent).not.toContain("checks passed");
    expect(ask.textContent).not.toMatch(/\d+ commits?/u);
  });

  test("the path line carries no icon: the Source Control link's is the one git glyph", async () => {
    const slot = renderShip(summary());
    expect((await slot.findByTestId("ship-path-line")).querySelector("[data-icon]")).toBeNull();
    expect(
      (await slot.findByTestId("ship-source-control-link")).querySelector(
        '[data-icon="GitPullRequest"]',
      ),
    ).not.toBeNull();
  });

  test("the links trail the action row as a quiet group, after Ship, Don't ship and Later", async () => {
    const slot = renderShip(summary());
    const footer = (await slot.findByRole("button", { name: "Remind me later" })).closest(
      "[data-captain-ship-footer]",
    )!;
    const order = [...footer.querySelectorAll("a, button")].map(
      (each) =>
        each.getAttribute("data-testid") ?? each.getAttribute("aria-label") ?? each.textContent,
    );
    expect(order.slice(0, 3)).toEqual(["ShipRecommended", "Don’t ship", "Remind me later"]);
    expect(order.slice(-2)).toEqual(["ship-source-control-link", "ship-jump-to-review"]);
    const group = footer.querySelector("[data-captain-ship-links]")!;
    expect(group.closest("[data-captain-answer-row]")).toBeNull();
    for (const id of ["ship-source-control-link", "ship-jump-to-review"]) {
      expect(group.contains(slot.getByTestId(id))).toBe(true);
      expect(slot.getByTestId(id).getAttribute("title")).toBeTruthy();
    }
  });

  test("the links stay, unremounted, while the Don't ship answer box is open", async () => {
    const slot = renderShip(summary());
    const group = (await slot.findByTestId("ship-source-control-link")).closest(
      "[data-captain-ship-links]",
    )!;
    fireEvent.click(slot.getByRole("button", { name: "Don’t ship" }), { shiftKey: true });
    const box = await slot.findByRole("textbox");
    expect(slot.queryByRole("button", { name: "Remind me later" })).toBeNull();
    expect(
      box.closest("[data-captain-ship-footer]")!.querySelector("[data-captain-ship-links]"),
    ).toBe(group);
    expect(group.isConnected).toBe(true);
    expect(within(group as HTMLElement).getByTestId("ship-jump-to-review")).toBeTruthy();
    expect(within(group as HTMLElement).getByTestId("ship-source-control-link")).toBeTruthy();
  });

  test("the links stay while an answered ask shows Sending…", async () => {
    const slot = renderShip(summary(), { answer: "Hold" });
    const status = await slot.findByText(/Sending/u);
    expect(slot.queryByRole("button", { name: "Ship Recommended" })).toBeNull();
    const group = status
      .closest("[data-captain-ship-footer]")!
      .querySelector<HTMLElement>("[data-captain-ship-links]")!;
    expect(within(group).getByTestId("ship-source-control-link")).toBeTruthy();
    expect(within(group).getByTestId("ship-jump-to-review")).toBeTruthy();
  });

  test("Remind me later is the ship row's quiet Later, after Ship and Don't ship, then Dismiss", async () => {
    const slot = renderShip(summary());
    const later = await slot.findByRole("button", { name: "Remind me later" });
    expect(later.textContent).toBe("Later");
    expect(later.getAttribute("data-variant")).not.toBe("outline");
    const names = [...later.closest("[data-captain-answer-row]")!.querySelectorAll("button")].map(
      (each) => each.getAttribute("aria-label") ?? each.textContent,
    );
    expect(names).toEqual(["ShipRecommended", "Don’t ship", "Remind me later", "Dismiss"]);
  });

  test("a clipped ship title shows the task's whole title when the task read has it", async () => {
    const slot = renderShip(summary(), { text: clippedTitle(), taskTitle: LONG_TITLE });
    await waitFor(() =>
      expect(slot.getByTestId("ship-title").textContent).toBe(`Ship ${TASK}: ${LONG_TITLE}`),
    );
    expect(slot.getByTestId("ship-title").className).toContain("truncate");
    expect(slot.getByTestId("ship-title").className).not.toContain("line-clamp");
  });
});

describe("shipAskTitle", () => {
  test("restores a clipped title from the task's title", () => {
    expect(shipAskTitle(clippedTitle(), TASK, LONG_TITLE)).toBe(`Ship ${TASK}: ${LONG_TITLE}`);
  });

  test("keeps the ask's text when it was not clipped, the task is unknown, or titles differ", () => {
    expect(shipAskTitle(`Ship ${TASK}: Short`, TASK, "Short")).toBe(`Ship ${TASK}: Short`);
    expect(shipAskTitle("Ship BBP-1: Cut…", null, "Cut off")).toBe("Ship BBP-1: Cut…");
    expect(shipAskTitle("Ship BBP-1: Cut…", "BBP-1", undefined)).toBe("Ship BBP-1: Cut…");
    expect(shipAskTitle("Ship BBP-1: Cut…", "BBP-1", "Renamed since")).toBe("Ship BBP-1: Cut…");
    expect(shipAskTitle("Other BBP-1: Cut…", "BBP-1", "Cut off")).toBe("Other BBP-1: Cut…");
  });

  test("restores a pre-rename Merge ask under its own verb", () => {
    expect(shipAskTitle(clippedTitle("Merge"), TASK, LONG_TITLE)).toBe(
      `Merge ${TASK}: ${LONG_TITLE}`,
    );
  });
});

function withMockTitleWidth(
  getSizes: () => { scrollWidth: number; clientWidth: number },
  run: (notify: () => void) => Promise<void>,
) {
  const observers: { callback: ResizeObserverCallback; targets: Element[] }[] = [];
  const previous = globalThis.ResizeObserver;
  const isTitle = (node: HTMLElement) => node.getAttribute("data-testid") === "ship-title";
  for (const prop of ["scrollWidth", "clientWidth"] as const) {
    Object.defineProperty(HTMLElement.prototype, prop, {
      configurable: true,
      get(this: HTMLElement) {
        return isTitle(this) ? getSizes()[prop] : 0;
      },
    });
  }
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
  const notify = () =>
    act(() => {
      for (const each of observers) {
        each.callback(
          each.targets.map((target) => ({ target }) as ResizeObserverEntry),
          {} as ResizeObserver,
        );
      }
    });
  return run(notify).finally(() => {
    globalThis.ResizeObserver = previous;
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollWidth;
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
  });
}

describe("ship ask layout, round 1", () => {
  test("a surface drawn on the ask's own wrapper fails the contract", async () => {
    const slot = renderShip(summary());
    const ask = await slot.findByTestId("captain-ship-ask");
    await slot.findByTestId("ship-work-summary");
    expect(nestedSurfaces(ask)).toEqual([]);
    expect(EDGE.length).toBeGreaterThan(0);
    ask.classList.add(...EDGE);
    expect(nestedSurfaces(ask)).toEqual(["div.surface-edge"]);
    ask.classList.remove(...EDGE);
    slot.getByTestId("ship-title").parentElement!.classList.add("border");
    ask
      .closest("[data-testid=captain-needs-you]")!
      .querySelector<HTMLElement>("[data-captain-answer-row]")!
      .classList.add("border-t");
    expect(nestedSurfaces(ask)).toEqual(["div.border", "div.border-t"]);
  });

  test("a task outside activeTasks gets its whole title from stored ship.taskTitle without a read, and older asks fall back to shipTaskTitle", async () => {
    titleReads = 0;
    const stored = renderShip(
      { ...summary(), taskTitle: LONG_TITLE },
      {
        text: clippedTitle(),
        readTitle: LONG_TITLE,
      },
    );
    await waitFor(() =>
      expect(stored.getByTestId("ship-title").textContent).toBe(`Ship ${TASK}: ${LONG_TITLE}`),
    );
    expect(titleReads).toBe(0);
    cleanup();

    const legacy = renderShip(summary(), { text: clippedTitle(), readTitle: LONG_TITLE });
    await waitFor(() =>
      expect(legacy.getByTestId("ship-title").textContent).toBe(`Ship ${TASK}: ${LONG_TITLE}`),
    );
    expect(titleReads).toBe(1);
  });

  test("a whole title in activeTasks needs no read, and an uncut title reads nothing", async () => {
    titleReads = 0;
    const active = renderShip(summary(), { text: clippedTitle(), taskTitle: LONG_TITLE });
    await waitFor(() =>
      expect(active.getByTestId("ship-title").textContent).toBe(`Ship ${TASK}: ${LONG_TITLE}`),
    );
    cleanup();
    const short = renderShip(summary());
    await short.findByTestId("ship-work-summary");
    expect(titleReads).toBe(0);
  });

  test("a pre-rename Merge ask gets its whole title back under its own verb", async () => {
    const slot = renderShip(summary(), { text: clippedTitle("Merge"), taskTitle: LONG_TITLE });
    await waitFor(() =>
      expect(slot.getByTestId("ship-title").textContent).toBe(`Merge ${TASK}: ${LONG_TITLE}`),
    );
  });

  test("when a resize makes More go while it has focus, focus moves to the banner", async () => {
    let clipped = true;
    await withMockTitleWidth(
      () => ({ scrollWidth: clipped ? 640 : 320, clientWidth: 320 }),
      async (notify) => {
        const slot = renderShip(summary(), { text: `Ship ${TASK}: ${LONG_TITLE}` });
        const card = await slot.findByTestId("captain-needs-you");
        const more = await slot.findByRole("button", { name: "More" });
        expect(more.hidden).toBe(false);
        act(() => more.focus());
        expect(document.activeElement).toBe(more);
        clipped = false;
        notify();
        expect(more.hidden).toBe(true);
        expect(document.activeElement).toBe(card);
      },
    );
  });

  test("More shows when the title overflows by a single pixel", async () => {
    await withMockTitleWidth(
      () => ({ scrollWidth: 319, clientWidth: 318 }),
      async () => {
        const slot = renderShip(summary(), { text: `Ship ${TASK}: update release plan audit` });
        const more = await slot.findByRole("button", { name: "More", hidden: true });
        await waitFor(() => expect(more.hidden).toBe(false));
      },
    );
  });

  test("an ask without a cached preview reserves its touch rows while it loads", async () => {
    const slot = renderShip(summary(DIRECT), {
      review: () => new Promise<never>(() => {}),
      legacy: true,
    });
    const loading = await slot.findByTestId("ship-loading");
    const coarse = [...loading.querySelectorAll("div")].filter((node) =>
      node.className.includes("pointer-coarse:h-11"),
    );
    expect(coarse).toHaveLength(2);
  });
});
