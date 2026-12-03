import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";
import type {
  OutlineItem,
  ThreadRailProps,
  TimelineViewport,
} from "../src/app/prompt-navigator/sdk.ts";

installDom();

// The same thread as prompt-navigator.test.tsx: u3 came from another thread.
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

const hooks = {
  users: USERS as readonly OutlineItem[],
  viewport: { visibleMessageIds: [], atLatest: false } as TimelineViewport | null,
  viewportCalls: 0,
  assistantEnabled: [] as boolean[],
};
void mock.module("../src/app/prompt-navigator/sdk.ts", () => ({
  useConversationOutline: (
    _threadId: string,
    role: "user" | "assistant",
    options?: { enabled?: boolean },
  ) => {
    if (role === "assistant") hooks.assistantEnabled.push(options?.enabled ?? true);
    return { status: "ready", items: role === "user" ? hooks.users : REPLIES };
  },
  useTimelineViewport: () => {
    hooks.viewportCalls += 1;
    return hooks.viewport;
  },
}));

const { act, cleanup, fireEvent } = await import("@testing-library/react");
const { renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { PromptNavigator } = await import("../src/app/prompt-navigator/prompt-navigator.tsx");

/** Row tops below the scroll viewport's top, which the test moves to stand in for scrolling. */
const tops = new Map<string, number>();
const scroll = { top: 5000, locked: false };

/**
 * bb's pane around the rail: the scroll viewport with timeline rows, and the
 * overlay holding the rail. Rects come from `tops`, scrollTop from `scroll`;
 * writing scrollTop shifts every row like a real scroll.
 */
function Pane(props: ThreadRailProps & { rowIds: string[] }) {
  const { rowIds, ...rail } = props;
  return (
    <div>
      <div
        data-page-scroll-viewport=""
        ref={(element) => {
          if (element === null || "scrollTopPatched" in element.dataset) return;
          element.dataset.scrollTopPatched = "";
          element.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
          Object.defineProperty(element, "scrollTop", {
            get: () => scroll.top,
            set: (value: number) => {
              const move = (to: number) => {
                const delta = to - scroll.top;
                scroll.top = to;
                for (const [id, top] of tops) tops.set(id, top - delta);
              };
              const from = scroll.top;
              move(value);
              // bb undoing the scroll in its scroll handler while it follows the latest message.
              if (scroll.locked) setTimeout(() => move(from), 0);
            },
          });
        }}
      >
        {rowIds.map((id) => (
          <div
            key={id}
            data-timeline-row-id={id}
            ref={(element) => {
              if (element)
                element.getBoundingClientRect = () => ({ top: tops.get(id) ?? 0 }) as DOMRect;
            }}
          />
        ))}
      </div>
      <div data-scroll-overlay="">
        <PromptNavigator {...rail} />
      </div>
    </div>
  );
}

const PROPS = { threadId: "thr_1", projectId: "proj_1", environment: null, visible: true };

function render(rowTops: Array<[string, number]>, props: Partial<ThreadRailProps> = {}) {
  for (const [id, top] of rowTops) tops.set(id, top);
  return renderSlot({ component: Pane }, { ...PROPS, ...props, rowIds: rowTops.map(([id]) => id) });
}

/** Let the first-frame measurement run. */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

const button = (name: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;

beforeEach(() => {
  tops.clear();
  scroll.top = 5000;
  scroll.locked = false;
  hooks.users = USERS;
  hooks.viewport = { visibleMessageIds: [], atLatest: false };
  hooks.viewportCalls = 0;
  hooks.assistantEnabled = [];
});
afterEach(() => cleanup());

describe("PromptNavigator", () => {
  // Review 6: a mounted target is scrolled into place by the navigator, with no
  // bb reveal (and so no highlight).
  test("review 6: a mounted target scrolls into place without bb's highlighting reveal", async () => {
    const slot = render([
      ["u2", -900],
      ["a2", -800],
      ["u4", 350],
    ]);
    await settle();
    fireEvent.click(button("Next prompt"));
    expect(slot.navigateCalls).toEqual([]);
    expect(tops.get("u4")).toBe(16);
    fireEvent.click(button("Previous prompt"));
    expect(slot.navigateCalls).toEqual([]);
    expect(tops.get("u2")).toBe(16);
  });

  test("when bb undoes the scroll (following the latest message), its reveal moves there", async () => {
    const slot = render([
      ["u4", -900],
      ["u5", -400],
    ]);
    await settle();
    scroll.locked = true;
    fireEvent.click(button("Previous prompt"));
    expect(slot.navigateCalls).toEqual([]);
    await settle();
    expect(slot.navigateCalls as unknown[]).toEqual([
      { method: "toThread", threadId: "thr_1", options: { messageSeq: 50 } },
    ]);
  });

  test("an unmounted target goes through bb's reveal, which loads it", async () => {
    const slot = render([["u4", 16]]);
    await settle();
    fireEvent.click(button("Previous prompt"));
    expect(slot.navigateCalls as unknown[]).toEqual([
      { method: "toThread", threadId: "thr_1", options: { messageSeq: 20 } },
    ]);
  });

  // Review 4: moving inside one long prompt keeps bb's viewport unchanged; the
  // click measures the rows at that moment instead.
  test("review 4: a click measures fresh geometry, with no settle in between", async () => {
    render([
      ["u2", -2000],
      ["u4", 16],
    ]);
    await settle();
    tops.set("u2", -2100);
    tops.set("u4", -84);
    fireEvent.click(button("Previous prompt"));
    expect(tops.get("u4")).toBe(16);
  });

  test("rapid clicks step on from fresh geometry", async () => {
    render([
      ["u1", -3000],
      ["u2", -900],
      ["u4", 16],
    ]);
    await settle();
    fireEvent.click(button("Previous prompt"));
    expect(tops.get("u2")).toBe(16);
    fireEvent.click(button("Previous prompt"));
    expect(tops.get("u1")).toBe(16);
  });

  test("ends are aria-disabled after measuring, stay focusable, and do nothing", async () => {
    const slot = render([
      ["u1", 16],
      ["u2", 900],
    ]);
    await settle();
    const previous = button("Previous prompt");
    expect(previous.getAttribute("aria-disabled")).toBe("true");
    expect(previous.disabled).toBe(false);
    expect(button("Next prompt").getAttribute("aria-disabled")).toBe("false");
    fireEvent.click(previous);
    expect(slot.navigateCalls).toEqual([]);
    expect(tops.get("u1")).toBe(16);
  });

  // Review 5: at maximum scroll the last prompt can sit below the top; Next stays live.
  test("review 5: Next stays enabled while a later prompt exists", async () => {
    render([
      ["u4", -600],
      ["u5", 350],
    ]);
    await settle();
    expect(button("Next prompt").getAttribute("aria-disabled")).toBe("false");
  });

  // Review 7: a hidden or ineligible navigator subscribes to no viewport and reads no replies.
  test("review 7: hidden or under three prompts, no viewport subscription and no reply read", async () => {
    render([["u4", 16]], { visible: false });
    hooks.users = USERS.slice(0, 2);
    cleanup();
    render([["u1", 16]]);
    await settle();
    expect(document.querySelector("nav")).toBeNull();
    expect(hooks.viewportCalls).toBe(0);
    expect(hooks.assistantEnabled).toEqual([]);
  });

  test("replies are read only once no user row is mounted", async () => {
    render([
      ["u2", -900],
      ["u4", 350],
    ]);
    await settle();
    expect(hooks.assistantEnabled.some(Boolean)).toBe(false);
    cleanup();
    hooks.assistantEnabled = [];
    render([["a2", -200]]);
    await settle(); // asks for the replies
    await settle(); // measures again with them
    expect(hooks.assistantEnabled.some(Boolean)).toBe(true);
    expect(button("Previous prompt").getAttribute("aria-disabled")).toBe("false");
    expect(button("Next prompt").getAttribute("aria-disabled")).toBe("false");
  });
});
