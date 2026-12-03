import { describe, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";
import type { OutlineItem, TimelineViewport } from "../src/app/prompt-navigator/sdk.ts";
import { threadRailSlot } from "../src/app/prompt-navigator/sdk.ts";
import {
  firstPromptInView,
  promptTargets,
  type TargetsInput,
} from "../src/app/prompt-navigator/targets.ts";

installDom();

const { loadPluginApp } = await import("@get-bb/plugin-sdk/testing/app");

const own = (n: number, seq = n * 10): OutlineItem => ({
  id: `u${n}`,
  messageSeq: seq,
  senderThreadId: null,
});
const reply = (n: number, seq = n * 10 + 5): OutlineItem => ({
  id: `a${n}`,
  messageSeq: seq,
  senderThreadId: null,
});
// u1..u5 at seq 10..50, each followed by its reply a1..a5 at 15..55; u3 came from another thread.
const sent: OutlineItem = { id: "u3", messageSeq: 30, senderThreadId: "thr_sender" };
const USERS = [own(1), own(2), sent, own(4), own(5)];
const REPLIES = [reply(1), reply(2), reply(3), reply(4), reply(5)];

const view = (ids: string[], atLatest = false): TimelineViewport => ({
  visibleMessageIds: ids,
  atLatest,
});

function targets(input: Partial<TargetsInput>) {
  const result = promptTargets({
    users: USERS,
    replies: null,
    viewport: null,
    landing: null,
    ...input,
  });
  if (result.kind !== "ready") return result.kind;
  return { previous: result.targets.previous?.id ?? null, next: result.targets.next?.id ?? null };
}

describe("promptTargets", () => {
  test("a prompt at the top steps to its neighbours", () => {
    expect(targets({ viewport: view(["u2", "a2"]) })).toEqual({ previous: "u1", next: "u4" });
  });

  test("skips messages other threads sent", () => {
    expect(targets({ viewport: view(["u4", "a4"]) })).toEqual({ previous: "u2", next: "u5" });
    expect(targets({ viewport: view(["u3", "a3"]) })).toEqual({ previous: "u2", next: "u4" });
  });

  test("inside a reply, Previous is that turn's prompt and Next the prompt below", () => {
    expect(targets({ viewport: view(["a1", "u2"]) })).toEqual({ previous: "u1", next: "u2" });
  });

  test("ends have no target", () => {
    expect(targets({ viewport: view(["u1", "a1"]) })).toEqual({ previous: null, next: "u2" });
    expect(targets({ viewport: view(["u5", "a5"]) })).toEqual({ previous: "u4", next: null });
  });

  test("at the latest message Next has no target", () => {
    expect(targets({ viewport: view(["a4", "u5", "a5"], true) })).toEqual({
      previous: "u4",
      next: null,
    });
  });

  test("with no user message in view it asks for the replies, then places the top by them", () => {
    expect(targets({ viewport: view(["a2"]) })).toBe("needs-replies");
    expect(targets({ viewport: view(["a2"]), replies: REPLIES })).toEqual({
      previous: "u2",
      next: "u4",
    });
    expect(targets({ viewport: view(["a5"], true), replies: REPLIES })).toEqual({
      previous: "u5",
      next: null,
    });
  });

  test("no viewport has no targets", () => {
    expect(targets({})).toEqual({ previous: null, next: null });
  });

  test("before bb reports the view, the thread is taken to be at its latest message", () => {
    expect(targets({ viewport: view([]) })).toEqual({ previous: "u5", next: null });
  });

  test("a landing holds the position until the reveal settles and while its prompt is in view", () => {
    const before = view(["a5"], true);
    const landing = { id: "u4", viewport: before };
    // Not settled yet: the old viewport still says atLatest, which must not disable Next.
    expect(targets({ viewport: before, landing, replies: REPLIES })).toEqual({
      previous: "u2",
      next: "u5",
    });
    // Settled with the previous reply's tail above the prompt: still u4.
    expect(targets({ viewport: view(["a3", "u4", "a4"]), landing })).toEqual({
      previous: "u2",
      next: "u5",
    });
    // Scrolled away from u4: the viewport decides again.
    expect(targets({ viewport: view(["a1", "u2"]), landing })).toEqual({
      previous: "u1",
      next: "u2",
    });
  });
});

describe("prompt measured at the top", () => {
  test("firstPromptInView names the first user message in view", () => {
    expect(firstPromptInView(USERS, view(["a3", "u4", "a4"]))).toBe("u4");
    expect(firstPromptInView(USERS, view(["u4", "a4"]))).toBe("u4");
    expect(firstPromptInView(USERS, view(["a4"]))).toBeNull();
    expect(firstPromptInView(USERS, null)).toBeNull();
  });

  test("a prompt bb revealed (16px down, under the previous reply's tail) is the top", () => {
    // Without the measurement, Next would re-target u4 itself.
    const tail = view(["a3", "u4", "a4"]);
    expect(targets({ viewport: tail })).toEqual({ previous: "u2", next: "u4" });
    expect(targets({ viewport: tail, measured: { id: "u4", offset: 16 } })).toEqual({
      previous: "u2",
      next: "u5",
    });
    expect(
      targets({ viewport: view(["a4", "u5", "a5"]), measured: { id: "u5", offset: 16 } }),
    ).toEqual({ previous: "u4", next: null });
  });

  test("a prompt further down leaves the top in the reply above it", () => {
    expect(
      targets({ viewport: view(["a3", "u4", "a4"]), measured: { id: "u4", offset: 400 } }),
    ).toEqual({ previous: "u2", next: "u4" });
  });

  test("a prompt cut off at the top is above it, so Previous reveals its start", () => {
    expect(targets({ viewport: view(["u4", "a4"]), measured: { id: "u4", offset: -71 } })).toEqual({
      previous: "u4",
      next: "u5",
    });
    expect(targets({ viewport: view(["u4", "a4"]), measured: { id: "u4", offset: -5 } })).toEqual({
      previous: "u2",
      next: "u5",
    });
  });

  test("a measurement of another prompt is ignored", () => {
    expect(targets({ viewport: view(["u4", "a4"]), measured: { id: "u2", offset: -71 } })).toEqual({
      previous: "u2",
      next: "u5",
    });
  });
});

describe("landing and loading edges", () => {
  test("a landing lapses once an earlier prompt is the first user message in view", () => {
    const landing = { id: "u4", viewport: view(["a5"]) };
    expect(targets({ viewport: view(["u2", "a2", "u4"]), landing })).toEqual({
      previous: "u1",
      next: "u4",
    });
  });

  test("a reply the replies list does not have yet keeps the last answer", () => {
    expect(targets({ viewport: view(["a9"]), replies: REPLIES })).toBe("needs-replies");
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
