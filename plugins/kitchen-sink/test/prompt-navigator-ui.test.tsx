import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { useSyncExternalStore } from "react";
import { installDom } from "@bb-plugins/testing";
import type {
  ExperimentalThreadRailProps as ThreadRailProps,
  ExperimentalTimelineViewport as TimelineViewport,
} from "@get-bb/plugin-sdk/app";
import type { OutlineItem } from "../src/app/prompt-navigator/targets.ts";

installDom();

// u3 came from another thread.
const USERS: OutlineItem[] = [1, 2, 3, 4, 5].map((n) => ({
  id: `u${n}`,
  messageSeq: n * 10,
  senderThreadId: n === 3 ? "thr_sender" : null,
}));
const REPLIES: OutlineItem[] = USERS.map((item) => ({
  id: item.id.replace("u", "a"),
  messageSeq: item.messageSeq + 5,
  senderThreadId: null,
}));

type Status = "loading" | "ready" | "error";
const hooks = {
  users: USERS as readonly OutlineItem[],
  viewport: { visibleMessageIds: [], atLatest: false } as TimelineViewport | null,
  viewportCalls: 0,
  assistantEnabled: [] as boolean[],
  repliesStatus: "ready" as Status,
  listeners: new Set<() => void>(),
};
/** Change what the replies outline reports, re-rendering its readers as bb's store would. */
function setRepliesStatus(status: Status) {
  hooks.repliesStatus = status;
  for (const listener of hooks.listeners) listener();
}
const subscribe = (listener: () => void) => {
  hooks.listeners.add(listener);
  return () => hooks.listeners.delete(listener);
};
const sdk = { ...(await import("@get-bb/plugin-sdk/app")) };
void vi.doMock("@get-bb/plugin-sdk/app", () => ({
  ...sdk,
  experimental_useConversationOutline: (
    _threadId: string,
    role: "user" | "assistant",
    options?: { enabled?: boolean },
  ) => {
    if (role === "assistant") hooks.assistantEnabled.push(options?.enabled ?? true);
    if (role === "user") return { status: "ready", items: hooks.users };
    const status = useSyncExternalStore(subscribe, () => hooks.repliesStatus);
    // A failed whole-thread read still reports the replies bb loaded in the pane.
    return { status, items: status === "loading" ? [] : REPLIES };
  },
  experimental_useTimelineViewport: () => {
    hooks.viewportCalls += 1;
    return hooks.viewport;
  },
}));

const { act, cleanup, fireEvent } = await import("@testing-library/react");
const { renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { PromptNavigator } = await import("../src/app/prompt-navigator/prompt-navigator.tsx");

/** Each row's or spacer's [top, height] below the scroll viewport's top; tests move them to scroll. */
const boxes = new Map<string, [number, number]>();
/** The scroll position, and the content height (the limit is `height - 1000`). */
const scroll = { top: 5000, height: 1_000_000 };

/** Move every row by `-by` px, as scrolling down by `by` does, and fire bb's scroll event. */
function scrollBy(by: number) {
  scroll.top += by;
  for (const [id, [top, height]] of boxes) boxes.set(id, [top - by, height]);
  fireEvent.scroll(document.querySelector("[data-page-scroll-viewport]")!);
}

/** bb's pane around the rail: the scroll viewport's rows and spacers, and the overlay with the rail. */
function Pane(props: ThreadRailProps & { ids: string[] }) {
  const { ids, ...rail } = props;
  const rect = (id: string) => () => {
    const [top, height] = boxes.get(id) ?? [0, 0];
    return { top, bottom: top + height } as DOMRect;
  };
  return (
    <div>
      <div
        data-page-scroll-viewport=""
        ref={(element) => {
          if (element === null || "patched" in element.dataset) return;
          element.dataset.patched = "";
          element.getBoundingClientRect = () => ({ top: 0, bottom: 1000 }) as DOMRect;
          Object.defineProperty(element, "scrollTop", { get: () => scroll.top });
          Object.defineProperty(element, "scrollHeight", { get: () => scroll.height });
          Object.defineProperty(element, "clientHeight", { value: 1000 });
        }}
      >
        {ids.map((id) =>
          id.startsWith("spacer") ? (
            <div
              key={id}
              data-timeline-window-spacer=""
              ref={(element) => {
                if (element) element.getBoundingClientRect = rect(id);
              }}
            />
          ) : (
            <div
              key={id}
              data-timeline-row-id={id}
              ref={(element) => {
                if (element) element.getBoundingClientRect = rect(id);
              }}
            />
          ),
        )}
      </div>
      <div data-scroll-overlay="">
        <PromptNavigator {...rail} />
      </div>
    </div>
  );
}

const PROPS = { threadId: "thr_1", projectId: "proj_1", environment: null, visible: true };

/** Render rows and spacers given as [id, top, height = 100]. */
function render(items: Array<[string, number, number?]>, props: Partial<ThreadRailProps> = {}) {
  for (const [id, top, height = 100] of items) boxes.set(id, [top, height]);
  return renderSlot({ component: Pane }, { ...PROPS, ...props, ids: items.map(([id]) => id) });
}

/** Let the first-frame and settle measurements run. */
async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(150);
  });
}

const button = (name: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
const reveals = (slot: { navigateCalls: unknown[] }) =>
  slot.navigateCalls.map(
    (call) => (call as { options: { messageSeq: number } }).options.messageSeq,
  );

beforeEach(() => {
  vi.useFakeTimers();
  boxes.clear();
  scroll.top = 5000;
  scroll.height = 1_000_000;
  hooks.repliesStatus = "ready";
  hooks.users = USERS;
  hooks.viewport = { visibleMessageIds: [], atLatest: false };
  hooks.viewportCalls = 0;
  hooks.assistantEnabled = [];
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("PromptNavigator", () => {
  test("round 3 #1: a tool-only window jumps by the adjacent known rows around it", async () => {
    const slot = render([
      ["u4", -15000],
      ["spacer-1", -14900, 14600],
      ["tool-a", -300, 1300],
      ["spacer-2", 1000, 13000],
      ["u5", 15000],
    ]);
    await settle();
    await settle(); // the window holds no prompt: read the replies, then measure again
    fireEvent.click(button("Previous prompt"));
    fireEvent.click(button("Next prompt"));
    expect(reveals(slot)).toEqual([40, 50]);
  });

  // Round 3 #2: every press measures fresh geometry, so two presses before bb's reveal moves the
  // view both go to the same prompt, and nothing reveals back afterwards.
  test("round 3 #2: two presses within one frame, then bb's reveal, then a press", async () => {
    const slot = render([
      ["u1", -3000],
      ["a1", -2900, 2000],
      ["u2", -900],
      ["a2", -800, 816],
      ["u4", 16],
    ]);
    await settle();
    fireEvent.click(button("Previous prompt"));
    fireEvent.click(button("Previous prompt"));
    await settle();
    expect(reveals(slot)).toEqual([20, 20]);
    scrollBy(-916); // bb's reveal lands u2 16px below the top
    await settle();
    expect(reveals(slot)).toEqual([20, 20]);
    fireEvent.click(button("Previous prompt"));
    expect(reveals(slot)).toEqual([20, 20, 10]);
  });

  test("round 3 #1: a press while the replies load does nothing, then jumps once they are ready", async () => {
    hooks.repliesStatus = "loading";
    const slot = render([
      ["u1", -16000],
      ["spacer-1", -15900, 14600],
      ["a2", -1200, 300],
      ["tool-a", -900, 1800],
      ["spacer-2", 900, 13000],
      ["u5", 14000],
    ]);
    await settle();
    await settle();
    fireEvent.click(button("Next prompt"));
    expect(slot.navigateCalls).toEqual([]);
    act(() => setRepliesStatus("ready"));
    await settle();
    fireEvent.click(button("Next prompt"));
    expect(reveals(slot)).toEqual([40]);
  });

  // Round 2 #4 under round 3 #2: with nothing remembered, the scroll limit is an end for Next,
  // measured on each press: nothing below the top can move up to it.
  test("scroll limit: Next is at its end and Previous still steps back", async () => {
    scroll.height = scroll.top + 1000;
    const slot = render([
      ["a2", -600, 950],
      ["u4", 350],
      ["a4", 450],
      ["u5", 550],
      ["a5", 650],
    ]);
    await settle();
    expect(button("Next prompt").getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(button("Next prompt"));
    expect(slot.navigateCalls).toEqual([]);
    fireEvent.click(button("Previous prompt"));
    expect(reveals(slot)).toEqual([20]);
  });
});
