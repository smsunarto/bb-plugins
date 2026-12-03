import { describe, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";
import type { OutlineItem } from "../src/app/prompt-navigator/sdk.ts";
import { threadRailSlot } from "../src/app/prompt-navigator/sdk.ts";
import {
  openingTargets,
  promptTargets,
  type MountedPrompt,
  type Placement,
} from "../src/app/prompt-navigator/targets.ts";
import { measureTimeline, scrollerBeside } from "../src/app/prompt-navigator/timeline-dom.ts";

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

const rows = (...mounted: Array<[string, number]>): Placement => ({
  kind: "rows",
  mounted: mounted.map(([id, top]): MountedPrompt => ({ id, top })),
});

function targets(placement: Placement | null) {
  const result = promptTargets(USERS, placement);
  return { previous: result.previous?.id ?? null, next: result.next?.id ?? null };
}

describe("promptTargets from measured rows", () => {
  test("a prompt at the top (bb's 16px landing) steps to its neighbours", () => {
    expect(targets(rows(["u1", -900], ["u2", 16], ["u4", 800]))).toEqual({
      previous: "u1",
      next: "u4",
    });
  });

  test("skips messages other threads sent", () => {
    expect(targets(rows(["u3", -400], ["u4", 16], ["u5", 700]))).toEqual({
      previous: "u2",
      next: "u5",
    });
  });

  // Review 1: tool output between prompts 2 and 3 fills the view, so bb's
  // viewport reports no message ids; the mounted rows still place the top.
  test("review 1: tool output filling the view between u2 and u3", () => {
    expect(targets(rows(["u1", -2400], ["u2", -900], ["u4", 1900]))).toEqual({
      previous: "u2",
      next: "u4",
    });
  });

  // Review 2: after revealing u4, scrolling 60px down puts its start 44px above
  // the top; Previous reveals u4's start, not u2.
  test("review 2: a revealed prompt scrolled 44px above the top is Previous", () => {
    expect(targets(rows(["u2", -1200], ["u4", -44], ["u5", 900]))).toEqual({
      previous: "u4",
      next: "u5",
    });
  });

  // Review 3: the first prompt in view is 350px down; it is Next, not the one after it.
  test("review 3: a prompt 350px below the top is Next", () => {
    expect(targets(rows(["u2", -900], ["u4", 350], ["u5", 1400]))).toEqual({
      previous: "u2",
      next: "u4",
    });
  });

  // Review 4: 100px inside a long prompt, its start (-84px) is above the top.
  test("review 4: inside a long prompt, Previous is that prompt's start", () => {
    expect(targets(rows(["u2", -2000], ["u4", -84]))).toEqual({ previous: "u4", next: "u5" });
  });

  // Review 5: at maximum scroll with a short final reply, the last prompt sits
  // below the top; Next keeps it.
  test("review 5: the last prompt below the top at maximum scroll is still Next", () => {
    expect(targets(rows(["u4", -600], ["u5", 350]))).toEqual({ previous: "u4", next: "u5" });
  });

  test("prompts not mounted take their side from outline order", () => {
    // Only u4 mounted, 300px down: u1, u2 are above; u5 (unmounted) is after u4.
    expect(targets(rows(["u4", 300]))).toEqual({ previous: "u2", next: "u4" });
    expect(targets(rows(["u2", -3000]))).toEqual({ previous: "u2", next: "u4" });
  });

  test("ends have no target", () => {
    expect(targets(rows(["u1", 16], ["u2", 900]))).toEqual({ previous: null, next: "u2" });
    expect(targets(rows(["u4", -900], ["u5", 16]))).toEqual({ previous: "u4", next: null });
  });

  test("a turn with no mounted prompt is placed by a reply's sequence", () => {
    expect(targets({ kind: "sequence", seq: 25 })).toEqual({ previous: "u2", next: "u4" });
    expect(targets({ kind: "sequence", seq: 55 })).toEqual({ previous: "u5", next: null });
  });

  test("no placement has no targets", () => {
    expect(targets(null)).toEqual({ previous: null, next: null });
    expect(targets(rows(["x9", 0]))).toEqual({ previous: null, next: null });
  });

  test("a thread opens at its latest message", () => {
    const opening = openingTargets(USERS);
    expect([opening.previous?.id, opening.next]).toEqual(["u5", null]);
  });
});

describe("measureTimeline", () => {
  /** A pane: rows in the scroll viewport, and the rail in the overlay beside it. */
  function pane(rowTops: Array<[string, number]>) {
    document.body.innerHTML = `<div><div data-page-scroll-viewport></div><div data-scroll-overlay><nav></nav></div></div>`;
    const scroller = document.querySelector<HTMLElement>("[data-page-scroll-viewport]")!;
    scroller.getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
    for (const [id, top] of rowTops) {
      const row = document.createElement("div");
      row.dataset.timelineRowId = id;
      row.getBoundingClientRect = () => ({ top: 100 + top }) as DOMRect;
      scroller.append(row);
    }
    return { scroller, rail: document.querySelector("nav")! };
  }

  test("finds the scroll viewport beside the rail and measures user rows only", () => {
    const { scroller, rail } = pane([
      ["a1", -1500],
      ["u2", -900],
      ["tool-x", -300],
      ["u4", 350],
    ]);
    expect(scrollerBeside(rail)).toBe(scroller);
    const measured = measureTimeline(scroller, USERS, null);
    expect(measured.placement).toEqual(rows(["u2", -900], ["u4", 350]));
    expect([...measured.rows.keys()]).toEqual(["u2", "u4"]);
    expect(measured.needsReplies).toBe(false);
  });

  test("with no user row mounted it asks for replies, then places the top by one", () => {
    const { scroller } = pane([
      ["tool-x", -300],
      ["a2", -200],
    ]);
    expect(measureTimeline(scroller, USERS, null)).toMatchObject({
      placement: null,
      needsReplies: true,
    });
    expect(measureTimeline(scroller, USERS, REPLIES).placement).toEqual({
      kind: "sequence",
      seq: 25,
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
