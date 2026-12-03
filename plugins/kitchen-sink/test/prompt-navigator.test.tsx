import { describe, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";
import type { OutlineItem } from "../src/app/prompt-navigator/sdk.ts";
import { threadRailSlot } from "../src/app/prompt-navigator/sdk.ts";
import {
  openingTargets,
  promptTargets,
  targetsFromTimeline,
  topSequence,
  windowAtTop,
  type RowBox,
  type SpacerBox,
} from "../src/app/prompt-navigator/targets.ts";
import {
  NO_REPLIES,
  locateTargets,
  readTimeline,
  scrollerBeside,
} from "../src/app/prompt-navigator/timeline-dom.ts";

installDom();

const { loadPluginApp } = await import("@get-bb/plugin-sdk/testing/app");

// u1..u5 at seq 10..50, each followed by its reply a1..a5 at 15..55; u3 came from another thread.
const USERS: OutlineItem[] = [1, 2, 3, 4, 5].map((n) => ({
  id: `u${n}`,
  messageSeq: n * 10,
  senderThreadId: n === 3 ? "thr_sender" : null,
}));
const REPLIES: OutlineItem[] = [1, 2, 3, 4, 5].map((n) => ({
  id: `a${n}`,
  messageSeq: n * 10 + 5,
  senderThreadId: null,
}));
const SEQ = new Map([...USERS, ...REPLIES].map((item) => [item.id, item.messageSeq]));
const isPrompt = (id: string) => id.startsWith("u");

/** Rows as [id, top, height] in document order; heights default to 100. */
const boxes = (...rows: Array<[string, number, number?]>): RowBox[] =>
  rows.map(([id, top, height = 100], index) => ({ id, top, bottom: top + height, index }));

/** The ids of the person's prompts either side of the top, from rows, spacers, and known sequences. */
function targets(rows: RowBox[], spacers: SpacerBox[] = [], known = SEQ) {
  const result = targetsFromTimeline(USERS, rows, spacers, (id) => known.get(id), isPrompt, true)!;
  return { previous: result.previous?.id ?? null, next: result.next?.id ?? null };
}

describe("windowAtTop", () => {
  test("drops rows bb keeps mounted far away, across a spacer or a wide gap", () => {
    const rows = boxes(["u2", -400], ["a2", -300, 600], ["a5", 15000], ["u1", -9000]);
    expect(windowAtTop(rows, []).map((row) => row.id)).toEqual(["u2", "a2"]);
    const touching = boxes(["tool-1", -300, 400], ["a5", 100]);
    const spacer = { top: 100, bottom: 100 }; // an empty spacer hides nothing
    expect(windowAtTop(touching, [spacer]).map((row) => row.id)).toEqual(["tool-1", "a5"]);
    expect(windowAtTop(touching, [{ top: 99, bottom: 101 }]).map((row) => row.id)).toEqual([
      "tool-1",
    ]);
  });
});

describe("topSequence and promptTargets", () => {
  test("a prompt at the top (bb's 16px landing) steps to its neighbours", () => {
    expect(targets(boxes(["a1", -900, 916], ["u2", 16], ["a2", 116, 900]))).toEqual({
      previous: "u1",
      next: "u4",
    });
  });

  test("skips messages other threads sent", () => {
    expect(targets(boxes(["u4", 16], ["a4", 116, 900]))).toEqual({ previous: "u2", next: "u5" });
  });

  test("round 1 #1: tool output filling the view anchors on the turn's reply", () => {
    expect(
      targets(boxes(["u2", -2400], ["a2", -2300, 400], ["tool-a", -1900, 2400], ["u4", 500])),
    ).toEqual({ previous: "u2", next: "u4" });
  });

  test("round 1 #2: a prompt scrolled 44px above the top is Previous", () => {
    expect(targets(boxes(["u4", -44], ["a4", 56, 900]))).toEqual({ previous: "u4", next: "u5" });
  });

  test("round 1 #3: a prompt 350px below the top is Next", () => {
    expect(targets(boxes(["a2", -900, 900], ["tool-a", 0, 350], ["u4", 350]))).toEqual({
      previous: "u2",
      next: "u4",
    });
  });

  test("round 1 #5: the last prompt below the top at maximum scroll is still Next", () => {
    expect(targets(boxes(["a4", -600, 950], ["u5", 350], ["a5", 450]))).toEqual({
      previous: "u4",
      next: "u5",
    });
  });

  test("round 2 #1: sparse rows in U2's turn ignore a pinned far reply", () => {
    const spacer = { top: 900, bottom: 14000 };
    // The window holds a2 and tools; bb also keeps a5 mounted far below.
    expect(
      targets(boxes(["a2", -1200, 300], ["tool-a", -900, 1800], ["a5", 15000]), [spacer]),
    ).toEqual({ previous: "u2", next: "u4" });
  });

  test("round 2 #1: a pinned far prompt does not outrank a local reply", () => {
    const spacer = { top: -14000, bottom: -1300 };
    expect(
      targets(boxes(["u5", -15000], ["a2", -1200, 300], ["tool-a", -900, 1800]), [spacer]),
    ).toEqual({ previous: "u2", next: "u4" });
  });

  test("a window with only tool rows has no place of its own", () => {
    const spacer = { top: 900, bottom: 14000 };
    const top = topSequence(
      windowAtTop(boxes(["tool-a", -300, 1200], ["a5", 15000]), [spacer]),
      (id) => SEQ.get(id),
      isPrompt,
    );
    expect(top).toBeNull();
    expect(promptTargets(USERS, top)).toEqual({ previous: null, next: null });
  });

  // Round 3 #1: the tools sit between the nearest known rows before and after them in the DOM.
  test("round 3 #1: a tool-only window between adjacent known rows is placed by them", () => {
    const above = { top: -14000, bottom: -400 };
    const below = { top: 1000, bottom: 14000 };
    // u4 pinned far above, tools of u4's turn at the top, u5 pinned far below.
    expect(
      targets(boxes(["u4", -15000], ["tool-a", -300, 1300], ["u5", 15000]), [above, below]),
    ).toEqual({ previous: "u4", next: "u5" });
    // a2 above and u4 below: only u3, another thread's, lies between them.
    expect(
      targets(boxes(["a2", -15000], ["tool-a", -300, 1300], ["u4", 15000]), [above, below]),
    ).toEqual({ previous: "u2", next: "u4" });
  });

  // Round 4 #1: an unmounted own prompt between the bounds may be above or below the top.
  test("round 4 #1: an unmounted own prompt between the bounds leaves both arrows without a target", () => {
    const above = { top: -14000, bottom: -400 };
    const below = { top: 1000, bottom: 14000 };
    // u1 pinned above, tools of u2's turn at the top, a5 pinned below: u2, u4 and u5 are unmounted.
    expect(
      targets(boxes(["u1", -15000], ["tool-a", -300, 1300], ["a5", 15000]), [above, below]),
    ).toEqual({ previous: null, next: null });
    // a2 above, u5 below: u4 is unmounted between them.
    expect(
      targets(boxes(["a2", -15000], ["tool-a", -300, 1300], ["u5", 15000]), [above, below]),
    ).toEqual({ previous: null, next: null });
  });

  test("round 3 #1: Previous never moves forward from a tool-only window", () => {
    const above = { top: -14000, bottom: -400 };
    for (const lower of ["u1", "a1", "u2", "a2", "u4", "a4"]) {
      const result = targetsFromTimeline(
        USERS,
        boxes([lower, -15000], ["tool-a", -300, 1300]),
        [above],
        (id) => SEQ.get(id),
        isPrompt,
        true,
      );
      const bound = SEQ.get(lower)!;
      if (result?.previous) expect(result.previous.messageSeq).toBeLessThanOrEqual(bound);
    }
  });

  test("round 3 #1: a window of unknown rows waits for the replies before using the rows around it", () => {
    const below = { top: 1000, bottom: 14000 };
    const rows = boxes(["a2", -300, 1300], ["u5", 15000]);
    const userSeq = (id: string) => USERS.find((item) => item.id === id)?.messageSeq;
    // Without replies a2 looks like a tool row; u5 after it would make Next skip u4.
    expect(targetsFromTimeline(USERS, rows, [below], userSeq, isPrompt, false)).toBeNull();
    expect(targets(rows, [below])).toEqual({ previous: "u2", next: "u4" });
  });

  // Known limit: tool rows carry no sequence and bb's viewport leaves them out, so with no known
  // row mounted before the window nothing places the tools, and Previous has no target.
  test("known limit: a tool-only window with no known row before it has no Previous", () => {
    const below = { top: 1000, bottom: 14000 };
    expect(targets(boxes(["tool-a", -300, 1300], ["a5", 15000]), [below])).toEqual({
      previous: null,
      next: null,
    });
  });

  test("ends have no target", () => {
    expect(targets(boxes(["u1", 16], ["a1", 116, 900]))).toEqual({ previous: null, next: "u2" });
    expect(targets(boxes(["a4", -900, 916], ["u5", 16], ["a5", 116]))).toEqual({
      previous: "u4",
      next: null,
    });
  });

  test("a thread opens at its latest message", () => {
    const opening = openingTargets(USERS);
    expect([opening.previous?.id, opening.next]).toEqual(["u5", null]);
  });
});

describe("readTimeline and locateTargets", () => {
  const ids = (located: ReturnType<typeof locateTargets>) => ({
    previous: located.targets?.previous?.id ?? null,
    next: located.targets?.next?.id ?? null,
    needsReplies: located.needsReplies,
  });

  /** A pane: rows and spacers in the scroll viewport, and the rail in the overlay beside it. */
  function pane(items: Array<[string, number, number?]>) {
    document.body.innerHTML = `<div><div data-page-scroll-viewport></div><div data-scroll-overlay><nav></nav></div></div>`;
    const scroller = document.querySelector<HTMLElement>("[data-page-scroll-viewport]")!;
    scroller.getBoundingClientRect = () => ({ top: 100, bottom: 1100 }) as DOMRect;
    Object.defineProperty(scroller, "clientHeight", { value: 1000 });
    Object.defineProperty(scroller, "scrollHeight", { value: 50000, configurable: true });
    Object.defineProperty(scroller, "scrollTop", { value: 20000 });
    for (const [id, top, height = 100] of items) {
      const element = document.createElement("div");
      if (id === "spacer") element.setAttribute("data-timeline-window-spacer", "");
      else element.dataset.timelineRowId = id;
      element.getBoundingClientRect = () =>
        ({ top: 100 + top, bottom: 100 + top + height }) as DOMRect;
      scroller.append(element);
    }
    return { scroller, rail: document.querySelector("nav")! };
  }

  test("measures rows in document order and spacers against the scroll viewport beside the rail", () => {
    const { scroller, rail } = pane([
      ["u2", -900],
      ["spacer", -800, 600],
      ["a2", -200, 900],
    ]);
    expect(scrollerBeside(rail)).toBe(scroller);
    expect(readTimeline(scroller)).toEqual({
      rows: boxes(["u2", -900], ["a2", -200, 900]),
      spacers: [{ top: -800, bottom: -200 }],
    });
  });

  test("asks for replies when the window holds no prompt, then places the top by one", () => {
    const { scroller } = pane([
      ["a2", -200, 900],
      ["spacer", 700, 9000],
      ["u5", 9700],
    ]);
    expect(locateTargets(scroller, USERS, NO_REPLIES)).toEqual({
      targets: null,
      needsReplies: true,
    });
    // A loaded reply places the top even while the whole-thread read is incomplete.
    expect(ids(locateTargets(scroller, USERS, { items: REPLIES, complete: false }))).toEqual({
      previous: "u2",
      next: "u4",
      needsReplies: true,
    });
    expect(ids(locateTargets(scroller, USERS, { items: REPLIES, complete: true }))).toEqual({
      previous: "u2",
      next: "u4",
      needsReplies: true,
    });
  });

  test("at the scroll limit Next has no target", () => {
    const { scroller } = pane([
      ["a2", -600, 950],
      ["u4", 350],
      ["u5", 550],
    ]);
    expect(ids(locateTargets(scroller, USERS, NO_REPLIES))).toEqual({
      previous: "u2",
      next: "u4",
      needsReplies: false,
    });
    Object.defineProperty(scroller, "scrollHeight", { value: 21000 });
    expect(ids(locateTargets(scroller, USERS, NO_REPLIES))).toEqual({
      previous: "u2",
      next: null,
      needsReplies: false,
    });
  });
});

describe("threadRailSlot", () => {
  test("is null where bb has no rail and binds the slot where it does", () => {
    expect(threadRailSlot({})).toBeNull();
    const registered: unknown[] = [];
    const slots = {
      list: registered,
      experimental_threadRail(this: { list: unknown[] }, registration: unknown) {
        this.list.push(registration);
      },
    };
    threadRailSlot(slots)?.({ id: "x", component: () => null });
    expect(registered).toHaveLength(1);
  });

  test("the app loads on an SDK without the rail", async () => {
    const app = await loadPluginApp(() => import("../src/app/app.tsx"));
    expect(app.threadHeaderRows.length).toBeGreaterThan(0);
  });
});
