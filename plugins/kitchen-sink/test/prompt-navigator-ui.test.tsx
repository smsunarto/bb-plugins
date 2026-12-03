import { afterEach, describe, expect, mock, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";
import type { OutlineItem, TimelineViewport } from "../src/app/prompt-navigator/sdk.ts";

installDom();

// The same thread as prompt-navigator.test.tsx: u3 came from another thread.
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
const view = (ids: string[], atLatest = false): TimelineViewport => ({
  visibleMessageIds: ids,
  atLatest,
});

const hooks = {
  users: USERS as readonly OutlineItem[],
  viewport: view(["a1", "u2"]) as TimelineViewport | null,
  enabled: [] as Array<{ role: string; enabled: boolean | undefined }>,
};
void mock.module("../src/app/prompt-navigator/sdk.ts", () => ({
  useConversationOutline: (
    _threadId: string,
    role: "user" | "assistant",
    options?: { enabled?: boolean },
  ) => {
    hooks.enabled.push({ role, enabled: options?.enabled });
    return { status: "ready", items: role === "user" ? hooks.users : REPLIES };
  },
  useTimelineViewport: () => hooks.viewport,
}));

const { cleanup, fireEvent } = await import("@testing-library/react");
const { renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { PromptNavigator } = await import("../src/app/prompt-navigator/prompt-navigator.tsx");

describe("PromptNavigator", () => {
  afterEach(() => {
    cleanup();
    hooks.users = USERS;
    hooks.viewport = view(["a1", "u2"]);
    hooks.enabled = [];
  });

  function render() {
    const props = { threadId: "thr_1", projectId: "proj_1", environment: null, visible: true };
    return renderSlot({ component: PromptNavigator }, props);
  }

  const button = (name: string) =>
    document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;

  test("reveals the prompt above and below by its message sequence", () => {
    const slot = render();
    expect(button("Previous prompt").getAttribute("aria-disabled")).toBe("false");
    fireEvent.click(button("Previous prompt"));
    fireEvent.click(button("Next prompt"));
    expect(slot.navigateCalls as unknown[]).toEqual([
      { method: "toThread", threadId: "thr_1", options: { messageSeq: 10 } },
      { method: "toThread", threadId: "thr_1", options: { messageSeq: 20 } },
    ]);
  });

  test("an end is aria-disabled, stays focusable, and does nothing", () => {
    hooks.viewport = view(["u1", "a1"]);
    const slot = render();
    const previous = button("Previous prompt");
    expect(previous.getAttribute("aria-disabled")).toBe("true");
    expect(previous.disabled).toBe(false);
    fireEvent.click(previous);
    expect(slot.navigateCalls).toEqual([]);
  });

  test("hides below three user messages, like bb's outline, and outside a thread pane", () => {
    hooks.users = USERS.slice(0, 2);
    render();
    expect(document.querySelector("nav")).toBeNull();
    cleanup();
    hooks.users = USERS;
    hooks.viewport = null;
    render();
    expect(document.querySelector("nav")).toBeNull();
  });

  test("reads replies only once no user message is in view", () => {
    render();
    expect(hooks.enabled.filter((call) => call.role === "assistant" && call.enabled)).toEqual([]);
    cleanup();
    hooks.viewport = view(["a2"]);
    render();
    expect(hooks.enabled.some((call) => call.role === "assistant" && call.enabled)).toBe(true);
    expect(button("Previous prompt").getAttribute("aria-disabled")).toBe("false");
    expect(button("Next prompt").getAttribute("aria-disabled")).toBe("false");
  });
});
