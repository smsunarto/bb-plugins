// @vitest-environment jsdom
/**
 * The ship ask's layout contract (BBP-282): the banner card is its one
 * surface, so nothing inside the ask draws a bordered box, badge or alert of
 * its own, in every ship path and loading state. Also the whole-title helper
 * and the ship row's quiet Later.
 */
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { surface } from "@bb-plugins/ui/surface";
import type { ShipReviewResult, ShipSummary } from "../contract/ship.ts";
import { shipAskTitle } from "./ship-ask.tsx";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, SHIP_HEAD: HEAD, ui: U } = A;
const { banner } = await A.loadCaptainSlots();
const TASK = "BBP-282";
const LONG_TITLE =
  "Convex P0: foundations, auth bridge, CI wiring and size centralisation for every studio surface that reads the new layout";
const FULL_SHIP = `Ship ${TASK}: ${LONG_TITLE}`;
const FULL_MERGE = `Merge ${TASK}: ${LONG_TITLE}`;
const LINK_IDS = ["ship-source-control-link", "ship-jump-to-review"] as const;
const clip = (verb = "Ship") => `${verb} ${TASK}: ${LONG_TITLE}`.slice(0, 79).trimEnd() + "…";
const DIRECT: Partial<ShipSummary> = { path: "direct", pr: null };
const FILES = Array.from({ length: 8 }, (_, i) =>
  A.fileChange(`plugins/captain/src/app/file-${i}.tsx`, 10 + i, i),
);
const summary = (o: Partial<ShipSummary> = {}): ShipSummary =>
  A.makeShipSummary({ files: FILES, totalAdditions: 2953, totalDeletions: 78, ...o });

let titleReads = 0;
afterEach(() => (cleanup(), vi.unstubAllGlobals()));

type RenderShipOpts = {
  data?: ShipSummary;
  review?: () => ShipReviewResult | Promise<ShipReviewResult>;
  text?: string;
  taskTitle?: string;
  /** An ask from before previews were cached: no `ship` on the queue item. */
  legacy?: boolean;
  /** What the fallback `shipTaskTitle` read returns for older asks without stored `taskTitle`. */
  readTitle?: string | null;
  /** An answer already given, so the row shows Sending…. */
  answer?: string;
};

function renderShip(opts: RenderShipOpts = {}) {
  const data = opts.data ?? summary();
  const item = A.makeShipAsk(opts.legacy ? null : data, {
    text: opts.text ?? `Ship ${TASK}: Ship ask banner layout`,
    task: TASK,
    answer: opts.answer ?? null,
    shipPath: data.path,
  });
  return A.renderCaptainBanner(banner, {
    asks: [item],
    tasks:
      opts.taskTitle === undefined
        ? []
        : [
            A.makeTaskItem({
              key: TASK,
              title: opts.taskTitle,
              status: "in_review",
              ready: true,
              crew: null,
            }),
          ],
    context: { projectId: "proj_home", threadId: CAPTAIN },
    rpc: {
      shipReview: opts.review ?? (() => ({ summary: data, unavailableReason: null })),
      shipTaskTitle: () => ((titleReads += 1), { title: opts.readTitle ?? null }),
    },
  }).slot;
}

const expectTitle = (slot: ReturnType<typeof renderShip>, expected: string) =>
  waitFor(() => expect(slot.getByTestId("ship-title").textContent).toBe(expected));
const linksGroup = (el: Element) =>
  el
    .closest("[data-captain-ship-footer]")!
    .querySelector<HTMLElement>("[data-captain-ship-links]")!;
const expectLinksIn = (group: HTMLElement) =>
  LINK_IDS.forEach((id) => expect(within(group).getByTestId(id)).toBeTruthy());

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
  const roots = [
    ask,
    card?.querySelector<HTMLElement>("[data-testid=ship-title]")?.parentElement,
    card?.querySelector<HTMLElement>("[data-captain-answer-row]"),
  ].filter((r): r is HTMLElement => r != null);
  const found: string[] = [];
  for (const node of roots.flatMap((r) =>
    [r].concat(Array.from(r.querySelectorAll<HTMLElement>("*"))),
  )) {
    if (node.closest("button, a, [role=dialog]") !== null) continue;
    const slot = node.getAttribute("data-slot");
    if (slot === "badge" || slot === "alert" || slot === "card") {
      found.push(`data-slot=${slot}`);
      continue;
    }
    const tokens = (node.getAttribute("class") ?? "").split(/\s+/u).filter(Boolean);
    const edge = EDGE.length > 0 && EDGE.every((t) => tokens.includes(t));
    const border = tokens.find((t) => BORDER_WIDTH.test(t));
    if (edge || border !== undefined)
      found.push(`${node.tagName.toLowerCase()}.${edge ? "surface-edge" : border}`);
  }
  return found;
}

const LAYOUT_CASES: [string, ShipSummary, (() => ShipReviewResult | Promise<ShipReviewResult>)?][] =
  [
    ["PR, CI passing", summary()],
    [
      "direct, no CI checks",
      summary({ ...DIRECT, checks: A.makeShipChecks({ status: "none", total: 0, items: [] }) }),
    ],
    [
      "CI failing, head moved",
      summary({
        checks: A.makeShipChecks({
          status: "failed",
          passed: 1,
          failed: 2,
          items: [
            { name: "lint", state: "failed", url: null },
            { name: "test", state: "failed", url: null },
          ],
        }),
        headMoved: { currentHead: "e".repeat(40), source: "pr" },
      }),
    ],
    ["review loading", summary(), () => new Promise<never>(() => {})],
    ["review failed", summary(DIRECT), () => Promise.reject(new Error("gh auth expired"))],
  ];

async function withMockTitleWidth(
  getSizes: () => { scrollWidth: number; clientWidth: number },
  run: (notify: () => void) => Promise<void>,
) {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  for (const prop of ["scrollWidth", "clientWidth"] as const) {
    Object.defineProperty(proto, prop, {
      configurable: true,
      get(this: HTMLElement) {
        return this.getAttribute("data-testid") === "ship-title" ? getSizes()[prop] : 0;
      },
    });
  }
  const { notify } = A.mockResizeObserver({
    onObserve: (target, cb, obs) => cb([{ target } as ResizeObserverEntry], obs),
  });
  try {
    await run(() => notify());
  } finally {
    delete proto.scrollWidth;
    delete proto.clientWidth;
  }
}

describe("ship ask layout", () => {
  test.each(LAYOUT_CASES)(
    "%s: nothing inside the ask draws its own box",
    async (name, data, review) => {
      const slot = renderShip({ data, review });
      const ask = await slot.findByTestId("captain-ship-ask");
      await slot.findByTestId("ship-path-line");
      if (name === "review failed") await slot.findByTestId("ship-error-reason");
      if (name === "CI failing, head moved") await slot.findByTestId("ship-head-moved");
      expect(nestedSurfaces(ask)).toEqual([]);
      // Where it goes, then the evidence, in reading order.
      const [where, evidence] = [
        ask.querySelector('[data-ship-group="where"]')!,
        ask.querySelector('[data-ship-group="evidence"]')!,
      ];
      U.follows(where, evidence);
      // The links left the ask for its action row.
      for (const id of LINK_IDS) expect(ask.querySelector(`[data-testid=${id}]`)).toBeNull();
      // CI shows only when it is not a clean pass, and then among the evidence.
      const badge = slot.queryByTestId("ship-checks-badge");
      if (name === "PR, CI passing" || name === "review loading") expect(badge).toBeNull();
      else expect(badge !== null && evidence.contains(badge)).toBe(true);
      expect(evidence.contains(slot.getByTestId("ship-work-summary"))).toBe(true);
    },
  );

  test("the PR title is one line with its tooltip, path line carries no icon, and facts stay", async () => {
    const slot = renderShip();
    const title = await slot.findByTestId("ship-pr-title");
    expect(title.textContent).toBe("fix(captain): clean up the ship ask banner");
    // A label, so one line (BBP-286); the layout test checks it in Chromium.
    expect(title.className).toMatch(/\btruncate\b/u);
    expect(title.title).toBe("fix(captain): clean up the ship ask banner");
    expect(slot.getByTestId("ship-path-line").querySelector("[data-icon]")).toBeNull();
    expect(
      slot.getByTestId("ship-source-control-link").querySelector('[data-icon="GitPullRequest"]'),
    ).not.toBeNull();
    const ask = slot.getByTestId("captain-ship-ask");
    U.hasText(
      ask,
      "Ships PR #402 into main",
      HEAD.slice(0, 7),
      "Review passed · 2 rounds",
      "8 files",
      "+2953",
      "−78",
      "View diff",
    );
    // Trimmed: the clean CI pass and the commit count.
    U.noText(ask, "checks passed", /\d+ commits?/u);
  });

  test("the links trail the action row, stay unremounted while Don't ship is open, and persist while Sending…", async () => {
    const slot = renderShip();
    const later = await U.findBtn(slot, "Remind me later");
    expect(later.textContent).toBe("Later");
    expect(later.getAttribute("data-variant")).not.toBe("outline");
    const labelOf = (el: Element) => el.getAttribute("aria-label") ?? el.textContent;
    expect(
      [...later.closest("[data-captain-answer-row]")!.querySelectorAll("button")].map(labelOf),
    ).toEqual(["ShipRecommended", "Don’t ship", "Remind me later", "Dismiss"]);
    const order = [
      ...later.closest("[data-captain-ship-footer]")!.querySelectorAll("a, button"),
    ].map((el) => el.getAttribute("data-testid") ?? labelOf(el));
    // Room for one more quiet action after Later, such as Dismiss.
    expect(order.slice(0, 3)).toEqual(["ShipRecommended", "Don’t ship", "Remind me later"]);
    expect(order.slice(-2)).toEqual([...LINK_IDS]);
    // Their own group, outside the answer row that swaps out.
    const group = linksGroup(later);
    expect(group.closest("[data-captain-answer-row]")).toBeNull();
    for (const id of LINK_IDS) {
      expect(group.contains(slot.getByTestId(id))).toBe(true);
      expect(slot.getByTestId(id).getAttribute("title")).toBeTruthy();
    }
    // Shift-click opens the answer box prefilled with the option.
    fireEvent.click(U.btn(slot, "Don’t ship"), { shiftKey: true });
    const box = await slot.findByRole("textbox");
    U.noBtns(slot, "Remind me later");
    // The same group node: the review stays one tap away, and the draft is kept.
    expect(linksGroup(box)).toBe(group);
    expect(group.isConnected).toBe(true);
    expectLinksIn(group);
    cleanup();

    const sending = renderShip({ answer: "Hold" });
    const status = await sending.findByText(/Sending/u);
    U.noBtns(sending, "Ship Recommended");
    expectLinksIn(linksGroup(status));
  });
});

describe("shipAskTitle", () => {
  test("restores a clipped title under Ship or pre-rename Merge, and leaves non-matching text alone", () => {
    expect(shipAskTitle(clip(), TASK, LONG_TITLE)).toBe(FULL_SHIP);
    expect(shipAskTitle(clip("Merge"), TASK, LONG_TITLE)).toBe(FULL_MERGE);
    for (const [text, key, title] of [
      [`Ship ${TASK}: Short`, TASK, "Short"],
      ["Ship BBP-1: Cut…", null, "Cut off"],
      ["Ship BBP-1: Cut…", "BBP-1", undefined],
      ["Ship BBP-1: Cut…", "BBP-1", "Renamed since"],
      ["Other BBP-1: Cut…", "BBP-1", "Cut off"],
    ] as const) {
      expect(shipAskTitle(text, key, title)).toBe(text);
    }
  });
});

describe("ship ask layout, round 1", () => {
  test("a surface drawn on the ask's own wrapper fails the contract", async () => {
    const slot = renderShip();
    const ask = await slot.findByTestId("captain-ship-ask");
    await slot.findByTestId("ship-work-summary");
    expect(nestedSurfaces(ask)).toEqual([]);
    expect(EDGE.length).toBeGreaterThan(0);
    ask.classList.add(...EDGE);
    expect(nestedSurfaces(ask)).toEqual(["div.surface-edge"]);
    ask.classList.remove(...EDGE);
    // The title's and the action row's wrappers are covered too.
    slot.getByTestId("ship-title").parentElement!.classList.add("border");
    ask
      .closest("[data-testid=captain-needs-you]")!
      .querySelector<HTMLElement>("[data-captain-answer-row]")!
      .classList.add("border-t");
    expect(nestedSurfaces(ask)).toEqual(["div.border", "div.border-t"]);
  });

  test.each([
    [
      "activeTasks restores a clipped title with one-line truncation and zero fallback reads",
      { text: clip(), taskTitle: LONG_TITLE },
      FULL_SHIP,
      0,
      true,
    ],
    [
      "stored ship.taskTitle restores a clipped title without a read",
      { data: summary({ taskTitle: LONG_TITLE }), text: clip(), readTitle: LONG_TITLE },
      FULL_SHIP,
      0,
      false,
    ],
    [
      "older asks without stored taskTitle fall back to shipTaskTitle",
      { text: clip(), readTitle: LONG_TITLE },
      FULL_SHIP,
      1,
      false,
    ],
    ["an uncut title reads nothing", {}, `Ship ${TASK}: Ship ask banner layout`, 0, false],
    [
      "a pre-rename Merge ask gets its whole title back under its own verb",
      { text: clip("Merge"), taskTitle: LONG_TITLE },
      FULL_MERGE,
      0,
      false,
    ],
  ] as [string, RenderShipOpts, string, number, boolean][])(
    "%s",
    async (_name, opts, expected, reads, checkClasses) => {
      titleReads = 0;
      const slot = renderShip(opts);
      await expectTitle(slot, expected);
      await slot.findByTestId("ship-work-summary");
      expect(titleReads).toBe(reads);
      if (checkClasses) {
        // One line that truncates (BBP-286); More opens it whole.
        expect(slot.getByTestId("ship-title").className).toContain("truncate");
        expect(slot.getByTestId("ship-title").className).not.toContain("line-clamp");
      }
    },
  );

  test("when a resize makes More go while it has focus, focus moves to the banner; 1px overflow shows More", async () => {
    let clipped = true;
    await withMockTitleWidth(
      () => ({ scrollWidth: clipped ? 640 : 320, clientWidth: 320 }),
      async (notify) => {
        const slot = renderShip({ text: FULL_SHIP });
        const card = await slot.findByTestId("captain-needs-you");
        const more = await U.findBtn(slot, "More");
        expect(more.hidden).toBe(false);
        act(() => more.focus());
        expect(document.activeElement).toBe(more);
        // The banner widens: one line now holds the whole title.
        clipped = false;
        notify();
        expect(more.hidden).toBe(true);
        expect(document.activeElement).toBe(card);
      },
    );
    cleanup();
    // Chromium measured the reviewer's title at 319px in a 318px line.
    await withMockTitleWidth(
      () => ({ scrollWidth: 319, clientWidth: 318 }),
      async () => {
        const slot = renderShip({ text: `Ship ${TASK}: update release plan audit` });
        const more = await slot.findByRole("button", { name: "More", hidden: true });
        await waitFor(() => expect(more.hidden).toBe(false));
      },
    );
  });

  test("an ask without a cached preview reserves its touch rows while it loads", async () => {
    const slot = renderShip({
      data: summary(DIRECT),
      review: () => new Promise<never>(() => {}),
      legacy: true,
    });
    const loading = await slot.findByTestId("ship-loading");
    // The path line and the counts row; the links load in the action row.
    expect(
      [...loading.querySelectorAll("div")].filter((n) =>
        n.className.includes("pointer-coarse:h-11"),
      ),
    ).toHaveLength(2);
  });
});
