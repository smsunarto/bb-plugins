import { describe, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";
import type { OutlineItem } from "../src/app/prompt-navigator/sdk.ts";
import { threadRailSlot } from "../src/app/prompt-navigator/sdk.ts";
import {
  openingTargets,
  promptTargets,
  topSequence,
  windowAtTop,
  type RowBox,
  type SpacerBox,
} from "../src/app/prompt-navigator/targets.ts";
import {
  REVEAL_FOLLOW_MS,
  followReveal,
  locateTop,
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

/** Rows as [id, top, height]; heights default to 100. */
const boxes = (...rows: Array<[string, number, number?]>): RowBox[] =>
  rows.map(([id, top, height = 100]) => ({ id, top, bottom: top + height }));

/** The ids of the person's prompts either side of the top, from rows, spacers, and known sequences. */
function targets(rows: RowBox[], spacers: SpacerBox[] = [], known = SEQ) {
  const top = topSequence(windowAtTop(rows, spacers), (id) => known.get(id), isPrompt);
  const result = promptTargets(USERS, top);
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

  test("a window with only tool rows has no place", () => {
    const spacer = { top: 900, bottom: 14000 };
    const top = topSequence(
      windowAtTop(boxes(["tool-a", -300, 1200], ["a5", 15000]), [spacer]),
      (id) => SEQ.get(id),
      isPrompt,
    );
    expect(top).toBeNull();
    expect(promptTargets(USERS, top)).toEqual({ previous: null, next: null });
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

describe("readTimeline and locateTop", () => {
  /** A pane: rows and spacers in the scroll viewport, and the rail in the overlay beside it. */
  function pane(items: Array<[string, number, number?]>) {
    document.body.innerHTML = `<div><div data-page-scroll-viewport></div><div data-scroll-overlay><nav></nav></div></div>`;
    const scroller = document.querySelector<HTMLElement>("[data-page-scroll-viewport]")!;
    scroller.getBoundingClientRect = () => ({ top: 100, bottom: 1100 }) as DOMRect;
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

  test("measures rows and spacers against the scroll viewport beside the rail", () => {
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
    expect(locateTop(scroller, USERS, null, null)).toEqual({ top: null, needsReplies: true });
    expect(locateTop(scroller, USERS, REPLIES, null)).toEqual({ top: 25, needsReplies: true });
  });

  test("bb's reveal moving the view soon after a press keeps the pending reveal", () => {
    const { scroller } = pane([["u4", 16]]);
    const pending = { seq: 20, scrollTop: 300, at: 1000 };
    followReveal(pending, scroller, 1200);
    expect(locateTop(scroller, USERS, null, pending).top).toBe(20);
    const late = { seq: 20, scrollTop: 300, at: 1000 };
    followReveal(late, scroller, 1000 + REVEAL_FOLLOW_MS);
    expect(locateTop(scroller, USERS, null, late).top).toBe(40);
  });

  test("a pending reveal is the top until the scroll moves", () => {
    const { scroller } = pane([["u4", 16]]);
    expect(locateTop(scroller, USERS, null, { seq: 20, scrollTop: 0, at: 0 })).toEqual({
      top: 20,
      needsReplies: false,
    });
    expect(locateTop(scroller, USERS, null, { seq: 20, scrollTop: 300, at: 0 }).top).toBe(40);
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
