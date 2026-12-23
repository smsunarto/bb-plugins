// @vitest-environment jsdom
/** A ship question's facts lie flat on the banner, and each shows once. */
import { fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import { surface } from "@bb-plugins/ui/surface";
import type { ShipReviewResult, ShipSummary } from "../contract/ship.ts";
import { shipAskTitle } from "./ship-ask.tsx";
import * as A from "../../test/app-fixtures.ts";

const { SHIP_HEAD: HEAD, ui: U } = A;
const { banner } = await A.loadCaptainSlots();
const TASK = "BBP-282";
const KEY = "ask:a1";
const LONG_TITLE =
  "Convex P0: foundations, auth bridge, CI wiring and size centralisation for every studio surface that reads the new layout";
const clip = (verb = "Ship") => `${verb} ${TASK}: ${LONG_TITLE}`.slice(0, 79).trimEnd() + "…";
const DIRECT: Partial<ShipSummary> = { path: "direct", pr: null };
const FILES = Array.from({ length: 8 }, (_, i) =>
  A.fileChange(`plugins/captain/src/app/file-${i}.tsx`, 10 + i, i),
);
const summary = (o: Partial<ShipSummary> = {}): ShipSummary =>
  A.makeShipSummary({ files: FILES, totalAdditions: 2953, totalDeletions: 78, ...o });
const FAILED = A.makeShipChecks({
  status: "failed",
  passed: 1,
  failed: 2,
  items: [
    { name: "lint", state: "failed", url: null },
    { name: "test", state: "failed", url: null },
  ],
});
const MOVED = { headMoved: { currentHead: "e".repeat(40), source: "pr" } } as const;

afterEach(A.cleanupBannerTest);

type RenderShipOpts = {
  data?: ShipSummary;
  review?: () => ShipReviewResult | Promise<ShipReviewResult>;
  text?: string;
  /** The Captain's own reason. */
  detail?: string;
  /** A question from before previews were stored: no `ship` on the queue item. */
  legacy?: boolean;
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
    },
    shipReview:
      opts.review ?? (() => ({ summary: data, unavailableReason: null, liveHead: "matched" })),
  });
}

/** The banner with the question open. One that needs a look opens by itself. */
async function openShip(opts: RenderShipOpts = {}) {
  const { slot } = renderShip(opts);
  await U.findId(slot, "captain-needs-you");
  if (U.openKey() === null) U.toggleRow(KEY);
  return { slot, facts: await U.findId(slot, "captain-ship-ask"), row: U.row(KEY) };
}

/** A class token that makes a box: a border width, a background, or padding. */
const BOX =
  /^(?:[@a-z-]+:)*(?:border(?:-[xytrbse])?(?:-\d+|-\[[^\]]+\])?|bg-.+|p[xytrbse]?-[\d.[].*)$/u;
const EDGE = surface.edge === undefined ? [] : String(surface.edge).split(/\s+/u).filter(Boolean);
/** The one padding outside the facts: what an opened row insets all of its content by. */
const INDENT = new Set(["ps-9.5", "pe-3.5", "@max-lg:ps-3.5", "pb-3.5"]);

/** The box `node` draws, or null. `inside`: it is part of the facts, not a wrapper around them. */
function boxOf(node: Element, inside: boolean): string | null {
  const slot = node.getAttribute("data-slot") ?? "";
  if (["badge", "alert", "card"].includes(slot)) return `data-slot=${slot}`;
  const tokens = [...node.classList];
  const edge = EDGE.length > 0 && EDGE.every((t) => tokens.includes(t));
  const box = edge ? "surface-edge" : tokens.find((t) => BOX.test(t) && (inside || !INDENT.has(t)));
  return box === undefined ? null : `${node.tagName.toLowerCase()}.${box}`;
}

/**
 * Every element that draws a box of its own around or inside the facts and the trouble, up to
 * the opened row. Controls and loading lines are not boxes.
 */
function nestedSurfaces(row: HTMLElement): string[] {
  const boxes = new Map<Element, string | null>();
  const parts = ["captain-ship-ask", "ship-trouble"].flatMap((id) => U.queryId(row, id) ?? []);
  for (const part of parts) {
    for (const node of [part, ...part.querySelectorAll("*")])
      if (node.closest("button, a, .animate-pulse") === null) boxes.set(node, boxOf(node, true));
    for (let up = part.parentElement!; up !== row; up = up.parentElement!)
      boxes.set(up, boxOf(up, false));
  }
  return [...boxes.values()].filter((box) => box !== null);
}

/** How often the opened row says `fact`, in text a user reads. */
const times = (row: HTMLElement, fact: string | RegExp) =>
  (row.textContent ?? "").split(fact).length - 1;

describe("an opened ship question", () => {
  test.each<[string, RenderShipOpts]>([
    ["a PR that passed", {}],
    [
      "a direct ship with no checks",
      {
        data: summary({
          ...DIRECT,
          checks: A.makeShipChecks({ status: "none", total: 0, items: [] }),
        }),
      },
    ],
    ["failed checks and a moved head", { data: summary({ checks: FAILED, ...MOVED }) }],
    ["a review still loading", { review: () => new Promise<never>(() => {}) }],
    [
      "a review that cannot be read",
      {
        data: summary(DIRECT),
        review: () => ({ summary: null, unavailableReason: "gh auth expired" }),
      },
    ],
  ])("%s: the facts have no box", async (name, opts) => {
    const { slot, facts, row } = await openShip(opts);
    if (name.startsWith("failed")) await U.findId(slot, "ship-head-moved");
    if (name.endsWith("cannot be read")) await U.findId(slot, "ship-error-reason");
    expect(nestedSurfaces(row)).toEqual([]);
    // The title, what is known, then the answers, with the links last.
    U.follows(row.querySelector("[data-captain-title]")!, facts);
    U.follows(facts, U.btn(row, "Don’t ship"));
    expect(facts.querySelector("a, button")).toBeNull();
  });

  test("extra boxes are detected", async () => {
    const { slot, facts, row } = await openShip({ data: summary({ checks: FAILED }) });
    expect(EDGE.length).toBeGreaterThan(0);
    facts.classList.add(...EDGE);
    expect(nestedSurfaces(row)).toEqual(["span.surface-edge"]);
    facts.classList.remove(...EDGE);
    for (const box of ["border", "bg-muted/40", "p-3", "ps-9.5"]) {
      facts.classList.add(box);
      expect(nestedSurfaces(row)).toEqual([`span.${box}`]);
      facts.classList.remove(box);
    }
    // What is wrong, and the wrappers up to the row, are covered too.
    U.byId(slot, "ship-trouble").classList.add("border");
    U.byId(slot, "captain-meta").classList.add("border-t");
    expect(new Set(nestedSurfaces(row))).toEqual(new Set(["div.border", "div.border-t"]));
  });

  test("each fact shows once, across the title, the line under it and the answers", async () => {
    const { row } = await openShip();
    await U.findBtn(row, "View diff");
    for (const fact of [
      "Ship ask banner layout",
      TASK,
      "#402",
      "Review passed",
      "2 rounds",
      /\d+ checks? passed/u,
      "8 files",
      "+2953",
      "−78",
      "View diff",
    ])
      expect([fact, times(row, fact)]).toEqual([fact, 1]);
    // The PR's own title, its branch and the commit are for its tooltip: the task's title
    // already says what ships.
    const link = U.byId(row, "ship-pr-link");
    for (const only of ["clean up the ship ask banner", "main", HEAD.slice(0, 7)]) {
      expect([only, times(row, only)]).toEqual([only, 0]);
      expect(link.title).toContain(only);
    }
    for (const gone of ["Pending", "reviewed", /commits?/u]) expect(times(row, gone)).toBe(0);
  });

  test("a direct ship names its target, and says it is direct once", async () => {
    const { row } = await openShip({ data: summary(DIRECT) });
    U.hasText(row, "Direct to main");
    expect(times(row, /direct/iu)).toBe(1);
    expect(times(row, /PR|#402/u)).toBe(0);
  });

  test("trouble shows in its own color, apart from what still holds", async () => {
    const { slot, facts } = await openShip({ data: summary({ checks: FAILED, ...MOVED }) });
    const trouble = U.byId(slot, "ship-trouble");
    const checks = U.byId(trouble, "ship-checks-badge");
    U.hasText(checks, "2 checks failed (lint, test)");
    expect(checks.className).toContain("text-destructive-text");
    const moved = U.byId(trouble, "ship-head-moved");
    U.hasText(moved, "PR moved to eeeeeee after this review");
    expect(moved.className).toContain("text-warning-text");
    const passed = U.byId(facts, "ship-verdict");
    U.hasText(passed, "Review passed");
    expect(passed.className).toContain("text-success-foreground");
  });

  test.each<[string, Partial<ShipSummary>, string, string]>([
    ["a failed check", { checks: FAILED }, "ship-checks-badge", "2 checks failed (lint, test)"],
    [
      "a pending check",
      { checks: A.makeShipChecks({ status: "pending", pending: 1 }) },
      "ship-checks-badge",
      "1/1 check pending",
    ],
    [
      "no check",
      { checks: A.makeShipChecks({ status: "none", total: 0, items: [] }) },
      "ship-checks-badge",
      "No CI checks",
    ],
    [
      "unread checks",
      { checks: A.makeShipChecks({ status: "unavailable" }) },
      "ship-checks-badge",
      "Checks unavailable",
    ],
    ["stale checks", { checksStale: true }, "ship-checks-badge", "3 checks passed (stale"],
    ["a moved head", MOVED, "ship-head-moved", "PR moved to eeeeeee after this review"],
    ["a skipped review", { verdict: "skipped" }, "ship-verdict", "Review skipped"],
  ])("%s opens the row and comes before the reason to ship", async (_, trouble, id, says) => {
    const { slot } = renderShip({ data: summary(trouble), detail: "Why it ships." });
    const bad = await U.findId(slot, id);
    expect(U.openKey()).toBe(KEY);
    U.hasText(bad, says);
    expect(U.byId(slot, "ship-trouble").contains(bad)).toBe(true);
    const reason = slot.container.querySelector("[data-captain-text]")!;
    U.hasText(reason, "Why it ships.");
    U.follows(bad, reason);
    U.follows(reason, slot.container.querySelector("[data-captain-ship-answers]")!);
    // What is right stays with the facts, and nothing shows twice.
    expect(U.byId(slot, "ship-trouble").querySelector(".text-success-foreground")).toBeNull();
    expect(slot.getAllByTestId(id)).toHaveLength(1);
  });

  test("Ship, Don’t ship and the clock share a row, and the links follow", async () => {
    const { slot, row } = await openShip({ data: summary({ checks: FAILED }) });
    expect(U.answerNames(row)).toEqual([
      "Ship",
      "Don’t ship",
      "Remind me later",
      "#402",
      "View diff",
    ]);
    const answers = row.querySelector<HTMLElement>("[data-captain-ship-answers]")!;
    expect(U.buttonNames(answers)).toEqual(["Ship", "Don’t ship", "Remind me later"]);
    // The clock is an icon: its name and its tooltip say what it does.
    const later = U.btn(slot, "Remind me later");
    expect([later.textContent, later.title]).toEqual(["", "Remind me later, or dismiss"]);
    for (const link of [U.byId(slot, "ship-pr-link"), U.btn(slot, "View diff")])
      expect(answers.contains(link)).toBe(false);
    // Shift-click opens the answer box with the option in it, in place of the answers. What the
    // answer is about stays: a reason is written with the change at hand.
    fireEvent.click(U.btn(slot, "Don’t ship"), { shiftKey: true });
    const box = await slot.findByRole("textbox");
    expect((box as HTMLTextAreaElement).value).toContain("Hold");
    U.noBtns(slot, "Ship", "Remind me later");
    U.follows(box, U.byId(slot, "ship-pr-link"));
    U.follows(U.byId(slot, "ship-pr-link"), U.btn(slot, "View diff"));
  });

  test("a question stored without a preview holds its place while its review loads", async () => {
    const { slot } = renderShip({ legacy: true, review: () => new Promise<never>(() => {}) });
    // The row waits for the review before it offers Ship.
    const ship = await U.findBtn(slot, `Ship ${TASK}`);
    expect([ship.disabled, ship.title]).toEqual([true, "Checking the change"]);
    expect(U.row(KEY).querySelector(".animate-pulse")).not.toBeNull();
    U.toggleRow(KEY);
    const facts = U.byId(slot, "captain-ship-ask");
    expect(U.attr(facts, "aria-busy")).toBe("true");
    expect(U.byId(slot, "ship-work-summary").querySelector(".animate-pulse")).not.toBeNull();
  });
});

test("a lone question whose review cannot be read opens once, says so, and stops asking", async () => {
  const { slot, of } = renderShip({ review: () => Promise.reject(new Error("gh auth expired")) });
  U.hasText(await U.findId(slot, "ship-error-reason"), "gh auth expired");
  expect(U.openKey()).toBe(KEY);
  // Each reader that mounts may ask once. The row used to open and close without end, and ask
  // about 80 times a second.
  const asked = of("shipReview").length;
  expect(asked).toBeLessThanOrEqual(4);
  await U.settle(300);
  expect(of("shipReview")).toHaveLength(asked);
  expect(U.openKey()).toBe(KEY);
  // Retry asks again, and the row stays open while it does.
  U.clickBtn(slot, "Retry checks");
  await waitFor(() => expect(of("shipReview").length).toBeGreaterThan(asked));
  expect(U.openKey()).toBe(KEY);
  await U.settle(100);
  expect(of("shipReview").length).toBeLessThanOrEqual(asked + 2);
});

describe("a ship question's title", () => {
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

  test.each(["Ship", "Merge"])(
    "a cut %s title comes back whole from the stored one",
    async (verb) => {
      const { slot } = renderShip({
        data: summary({ taskTitle: LONG_TITLE }),
        text: clip(verb),
      });
      await U.findId(slot, "captain-needs-you");
      const title = () => U.row(KEY).querySelector<HTMLElement>("[data-captain-title]")!;
      // One line that truncates, in the row and once opened, with all of it in the tooltip.
      for (const open of [false, true]) {
        if (open) U.toggleRow(KEY);
        expect(U.openKey() === KEY).toBe(open);
        expect([title().textContent, title().title]).toEqual([LONG_TITLE, LONG_TITLE]);
        U.tokens(title(), "truncate");
      }
      expect(within(U.row(KEY)).getByRole("button", { name: LONG_TITLE })).toBeTruthy();
    },
  );
});
