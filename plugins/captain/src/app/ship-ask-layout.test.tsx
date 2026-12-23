// @vitest-environment jsdom
/** A ship ask's facts lie flat on the banner, and each shows once. */
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { surface } from "@bb-plugins/ui/surface";
import type { ShipReviewResult, ShipSummary } from "../contract/ship.ts";
import { shipAskTitle } from "./ship-ask.tsx";
import * as A from "../../test/app-fixtures.ts";

const { SHIP_HEAD: HEAD, ui: U } = A;
const { banner } = await A.loadCaptainSlots();
const TASK = "BBP-282";
const LONG_TITLE =
  "Convex P0: foundations, auth bridge, CI wiring and size centralisation for every studio surface that reads the new layout";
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
  /** The Captain's own reason. */
  detail?: string;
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
  return A.renderShipBanner(banner, {
    summary: data,
    preview: opts.legacy ? null : data,
    ask: {
      text: opts.text ?? `Ship ${TASK}: Ship ask banner layout`,
      task: TASK,
      ...(opts.detail === undefined ? {} : { detail: opts.detail }),
      answer: opts.answer ?? null,
    },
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
    shipReview: opts.review,
    rpc: { shipTaskTitle: () => ((titleReads += 1), { title: opts.readTitle ?? null }) },
  }).slot;
}

const expectTitle = (slot: ReturnType<typeof renderShip>, expected: string) =>
  waitFor(() => expect(U.byId(slot, "ship-title").textContent).toBe(expected));
const linksGroup = (el: Element) =>
  el
    .closest("[data-captain-ship-footer]")!
    .querySelector<HTMLElement>("[data-captain-ship-links]")!;
const expectLinksIn = (group: HTMLElement) =>
  LINK_IDS.forEach((id) => expect(U.byId(group, id)).toBeTruthy());

/** A class token that makes a box: a border width, a background, or padding. */
const BOX =
  /^(?:[@a-z-]+:)*(?:border(?:-[xytrbse])?(?:-\d+|-\[[^\]]+\])?|bg-.+|p[xytrbse]?-[\d.[].*)$/u;
const EDGE = surface.edge === undefined ? [] : String(surface.edge).split(/\s+/u).filter(Boolean);

/**
 * Every element of the ask that draws a box of its own inside the banner card:
 * the ask's wrapper and everything in it, and likewise the title's and the
 * action row's wrappers. Controls and loading lines are not boxes.
 */
function nestedSurfaces(ask: HTMLElement): string[] {
  const card = ask.closest<HTMLElement>("[data-testid=captain-needs-you]");
  const roots = [
    ask.parentElement!.parentElement!,
    card?.querySelector<HTMLElement>("[data-testid=ship-title]")?.parentElement,
    card?.querySelector<HTMLElement>("[data-captain-answer-row]"),
  ].filter((r): r is HTMLElement => r != null);
  const found: string[] = [];
  for (const node of roots.flatMap((r) =>
    [r].concat(Array.from(r.querySelectorAll<HTMLElement>("*"))),
  )) {
    if (node.closest("button, a, [role=dialog], .animate-pulse") !== null) continue;
    const slot = node.getAttribute("data-slot");
    if (slot === "badge" || slot === "alert" || slot === "card") {
      found.push(`data-slot=${slot}`);
      continue;
    }
    const tokens = (node.getAttribute("class") ?? "").split(/\s+/u).filter(Boolean);
    const edge = EDGE.length > 0 && EDGE.every((t) => tokens.includes(t));
    const border = tokens.find((t) => BOX.test(t));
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

/** Every place the banner says `fact`, in text a user reads. */
const times = (slot: ReturnType<typeof renderShip>, fact: string | RegExp) =>
  (U.byId(slot, "captain-needs-you").textContent ?? "").split(fact).length - 1;

describe("ship ask layout", () => {
  test.each(LAYOUT_CASES)("%s: the facts have no box", async (name, data, review) => {
    const slot = renderShip({ data, review });
    const ask = await U.findId(slot, "captain-ship-ask");
    await U.findId(slot, "ship-path-line");
    if (name === "review failed") await U.findId(slot, "ship-error-reason");
    if (name === "CI failing, head moved") await U.findId(slot, "ship-head-moved");
    expect(nestedSurfaces(ask)).toEqual([]);
    expect(ask.closest("[data-captain-footer]")).toBeNull();
    U.follows(U.byId(slot, "ship-title"), ask);
    U.follows(ask, U.btn(slot, "Don’t ship"));
    for (const id of LINK_IDS) expect(ask.querySelector(`[data-testid=${id}]`)).toBeNull();
  });

  test("each fact shows once, across the title, the line under it, the facts and the footer", async () => {
    const slot = renderShip({ data: summary({ taskTitle: "Ship ask banner layout" }) });
    await U.findId(slot, "ship-work-summary");
    await U.findBtn(slot, "View diff");
    for (const fact of [
      "Ship ask banner layout",
      TASK,
      "Ready to ship",
      "PR #402",
      "main",
      HEAD.slice(0, 7),
      "Review passed",
      "2 rounds",
      /\d+ checks? passed/u,
      "8 files",
      "+2953",
      "−78",
      "View diff",
    ])
      expect([fact, times(slot, fact)]).toEqual([fact, 1]);
    // Only a tooltip holds the PR's own title: the task's title already says what ships.
    expect(times(slot, "clean up the ship ask banner")).toBe(0);
    expect(U.byId(slot, "ship-pr-link").title).toContain("clean up the ship ask banner");
    for (const gone of ["Pending", "reviewed", /commits?/u]) expect(times(slot, gone)).toBe(0);
  });

  test("a direct ship names its target, and says it is direct once", async () => {
    const slot = renderShip({ data: summary(DIRECT) });
    await U.findId(slot, "ship-work-summary");
    U.hasText(U.byId(slot, "ship-path-line"), "Direct to main");
    expect(times(slot, /direct/iu)).toBe(1);
    expect(times(slot, "PR")).toBe(0);
  });

  test("trouble shows in its own color beside what still holds", async () => {
    const [, data] = LAYOUT_CASES[2]!;
    const slot = renderShip({ data });
    const checks = await U.findId(slot, "ship-checks-badge");
    U.hasText(checks, "2 checks failed (lint, test)");
    expect(checks.className).toContain("text-destructive-text");
    const moved = await U.findId(slot, "ship-head-moved");
    U.hasText(moved, "PR moved to eeeeeee after this review");
    expect(moved.className).toContain("text-warning-text");
    U.hasText(U.byId(slot, "ship-verdict"), "Review passed");
    cleanup();
    const skipped = renderShip({ data: summary({ verdict: "skipped" }) });
    expect((await U.findId(skipped, "ship-verdict")).className).toContain("text-warning-text");
    U.hasText(U.byId(skipped, "ship-verdict"), "Review skipped");
  });

  test.each<[string, Partial<ShipSummary>, string]>([
    ["a failed check", LAYOUT_CASES[2]![1], "ship-checks-badge"],
    [
      "a pending check",
      { checks: A.makeShipChecks({ status: "pending", pending: 1 }) },
      "ship-checks-badge",
    ],
    [
      "no check",
      { checks: A.makeShipChecks({ status: "none", total: 0, items: [] }) },
      "ship-checks-badge",
    ],
    ["unread checks", { checks: A.makeShipChecks({ status: "unavailable" }) }, "ship-checks-badge"],
    ["stale checks", { checksStale: true }, "ship-checks-badge"],
    [
      "a moved head",
      { headMoved: { currentHead: "e".repeat(40), source: "pr" } },
      "ship-head-moved",
    ],
    ["a skipped review", { verdict: "skipped" }, "ship-verdict"],
  ])("%s sits between what scrolls and the answers", async (_, trouble, id) => {
    const slot = renderShip({ data: summary(trouble), detail: "Why it ships." });
    const bad = await U.findId(slot, id);
    expect(bad.closest("[data-captain-body],[data-captain-footer]")).toBeNull();
    U.follows(slot.getByText("Why it ships."), bad);
    U.follows(bad, slot.container.querySelector("[data-captain-ship-answers]")!);
    // What is right stays with the facts, and nothing shows twice.
    expect(U.byId(slot, "ship-trouble").querySelector(".text-success-foreground")).toBeNull();
    expect(slot.getAllByTestId(id)).toHaveLength(1);
  });

  test("the links trail the action row, stay unremounted while Don't ship is open, and persist while Sending…", async () => {
    const slot = renderShip();
    const later = await U.findBtn(slot, "Remind me later");
    expect(later.textContent).toBe("Later");
    expect(U.attr(later, "data-variant")).not.toBe("outline");
    const labelOf = (el: Element) => U.attr(el, "aria-label") ?? el.textContent;
    expect(U.buttonNames(later.closest<HTMLElement>("[data-captain-answer-row]")!)).toEqual([
      "ShipRecommended",
      "Don’t ship",
      "Remind me later",
      "Dismiss",
    ]);
    // The answers alone share the row that never wraps.
    const answers = U.btn(slot, "Don’t ship").closest<HTMLElement>("[data-captain-ship-answers]")!;
    expect(U.buttonNames(answers)).toEqual(["ShipRecommended", "Don’t ship"]);
    U.tokens(answers, "grid grid-flow-col auto-cols-fr");
    const order = [
      ...later.closest("[data-captain-ship-footer]")!.querySelectorAll("a, button"),
    ].map((el) => U.attr(el, "data-testid") ?? labelOf(el));
    // Room for one more quiet action after Later, such as Dismiss.
    expect(order.slice(0, 3)).toEqual(["ShipRecommended", "Don’t ship", "Remind me later"]);
    expect(order.slice(-2)).toEqual([...LINK_IDS]);
    // Their own group, outside the answer row that swaps out.
    const group = linksGroup(later);
    expect(group.closest("[data-captain-answer-row]")).toBeNull();
    for (const id of LINK_IDS) {
      expect(group.contains(U.byId(slot, id))).toBe(true);
      expect(U.attr(U.byId(slot, id), "title")).toBeTruthy();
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
  test("is the task's title, whole when the ask cut it, under Ship or pre-rename Merge", () => {
    expect(shipAskTitle(clip(), TASK, LONG_TITLE)).toBe(LONG_TITLE);
    expect(shipAskTitle(clip("Merge"), TASK, LONG_TITLE)).toBe(LONG_TITLE);
    for (const [text, key, title, shown] of [
      [`Ship ${TASK}: Short`, TASK, "Short", "Short"],
      ["Ship BBP-1: Cut…", "BBP-1", undefined, "Cut…"],
      ["Ship BBP-1: Cut…", "BBP-1", "Renamed since", "Cut…"],
      ["Ship BBP-1: Cut…", null, "Cut off", "Ship BBP-1: Cut…"],
      ["Other BBP-1: Cut…", "BBP-1", "Cut off", "Other BBP-1: Cut…"],
    ] as const) {
      expect(shipAskTitle(text, key, title)).toBe(shown);
    }
  });
});

describe("ship ask layout, round 1", () => {
  test("extra boxes are detected", async () => {
    const slot = renderShip();
    const ask = await U.findId(slot, "captain-ship-ask");
    await U.findId(slot, "ship-work-summary");
    expect(EDGE.length).toBeGreaterThan(0);
    ask.classList.add(...EDGE);
    expect(nestedSurfaces(ask)).toEqual(["div.surface-edge"]);
    ask.classList.remove(...EDGE);
    for (const box of ["border", "bg-muted/40", "p-3", "px-2.5"]) {
      ask.classList.add(box);
      expect(nestedSurfaces(ask)).toEqual([`div.${box}`]);
      ask.classList.remove(box);
    }
    // The title's and the action row's wrappers are covered too.
    U.byId(slot, "ship-title").parentElement!.classList.add("border");
    ask
      .closest("[data-testid=captain-needs-you]")!
      .querySelector<HTMLElement>("[data-captain-answer-row]")!
      .classList.add("border-t");
    expect(new Set(nestedSurfaces(ask))).toEqual(new Set(["div.border", "div.border-t"]));
  });

  test.each([
    [
      "activeTasks restores a clipped title with one-line truncation and zero fallback reads",
      { text: clip(), taskTitle: LONG_TITLE },
      LONG_TITLE,
      0,
      true,
    ],
    [
      "stored ship.taskTitle restores a clipped title without a read",
      { data: summary({ taskTitle: LONG_TITLE }), text: clip(), readTitle: LONG_TITLE },
      LONG_TITLE,
      0,
      false,
    ],
    [
      "older asks without stored taskTitle fall back to shipTaskTitle",
      { text: clip(), readTitle: LONG_TITLE },
      LONG_TITLE,
      1,
      false,
    ],
    ["an uncut title reads nothing", {}, "Ship ask banner layout", 0, false],
    [
      "a pre-rename Merge ask gets its whole title back too",
      { text: clip("Merge"), taskTitle: LONG_TITLE },
      LONG_TITLE,
      0,
      false,
    ],
  ] as [string, RenderShipOpts, string, number, boolean][])(
    "%s",
    async (_name, opts, expected, reads, checkClasses) => {
      titleReads = 0;
      const slot = renderShip(opts);
      await expectTitle(slot, expected);
      await U.findId(slot, "ship-work-summary");
      expect(titleReads).toBe(reads);
      if (checkClasses) {
        // One line that truncates (BBP-286); More opens it whole.
        expect(U.byId(slot, "ship-title").className).toContain("truncate");
        expect(U.byId(slot, "ship-title").className).not.toContain("line-clamp");
      }
    },
  );

  test("when a resize makes More go while it has focus, focus moves to the banner; 1px overflow shows More", async () => {
    let clipped = true;
    await withMockTitleWidth(
      () => ({ scrollWidth: clipped ? 640 : 320, clientWidth: 320 }),
      async (notify) => {
        const slot = renderShip({ text: `Ship ${TASK}: ${LONG_TITLE}` });
        const card = await U.findId(slot, "captain-needs-you");
        const more = await U.findBtn(slot, "More");
        expect(more.hidden).toBe(false);
        act(() => more.focus());
        U.focused(more);
        // The banner widens: one line now holds the whole title.
        clipped = false;
        notify();
        expect(more.hidden).toBe(true);
        U.focused(card);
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

  test("an ask without a cached preview reserves its rows while it loads", async () => {
    const slot = renderShip({
      data: summary(DIRECT),
      review: () => new Promise<never>(() => {}),
      legacy: true,
    });
    const ask = await U.findId(slot, "captain-ship-ask");
    expect(ask.getAttribute("aria-busy")).toBe("true");
    for (const id of ["ship-path-line", "ship-work-summary", "ship-verification-strip"])
      expect(U.byId(slot, id).querySelector(".animate-pulse"), id).not.toBeNull();
  });
});
