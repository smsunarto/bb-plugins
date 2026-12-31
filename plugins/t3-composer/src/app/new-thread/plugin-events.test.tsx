// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { usePublishNewThreadShortcut } from "./plugin-events";

let bound: { label: string; ariaKeyshortcuts: string } | null;
// bb returns a new object after every command change, whichever command it was.
vi.mock("@get-bb/plugin-sdk/app", () => ({
  experimental_useCommandShortcut: () => bound && { ...bound },
}));
afterEach(cleanup);

it("announces mount, each real rebind and unmount once, and answers throughout", () => {
  const ask = () => {
    const detail: { shortcut?: unknown } = {};
    window.dispatchEvent(new CustomEvent("t3-composer:new-thread-shortcut", { detail }));
    return detail.shortcut;
  };
  const heard: unknown[] = [];
  const listen = () => heard.push(ask());
  window.addEventListener("t3-composer:new-thread-shortcut-changed", listen);
  const added = vi.spyOn(window, "addEventListener");
  const next = () => heard.splice(0);
  try {
    const n = { label: "⌘ N", ariaKeyShortcuts: "Meta+N" };
    bound = { label: "⌘ N", ariaKeyshortcuts: "Meta+N" };
    const { rerender, unmount } = renderHook(() => usePublishNewThreadShortcut());
    expect(next()).toEqual([n]);
    const answer = ask();

    // Another command changed: same strings in a new object.
    rerender();
    expect(next()).toEqual([]);
    expect(ask()).toBe(answer);

    bound = { label: "⌥ ⌘ J", ariaKeyshortcuts: "Alt+Meta+J" };
    rerender();
    expect(next()).toEqual([{ label: "⌥ ⌘ J", ariaKeyShortcuts: "Alt+Meta+J" }]);
    bound = null;
    rerender();
    rerender();
    expect(next()).toEqual([null]);
    bound = { label: "⌘ N", ariaKeyshortcuts: "Meta+N" };
    rerender();
    expect(next()).toEqual([n]);

    expect(
      added.mock.calls.filter(([type]) => type === "t3-composer:new-thread-shortcut"),
    ).toHaveLength(1);
    unmount();
    expect(next()).toEqual([undefined]);
  } finally {
    added.mockRestore();
    window.removeEventListener("t3-composer:new-thread-shortcut-changed", listen);
  }
});
