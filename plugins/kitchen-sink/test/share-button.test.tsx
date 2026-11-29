// Tests the @bb-plugins share-button kit file through kitchen-sink's synced copy;
// the registry source imports by plugin-relative paths.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react");
const { SHARE_PENDING_TIMEOUT_MS, ShareButton } =
  await import("../src/app/components/ui/share-button.tsx");

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
/** Share-timeout timers, fired by hand; other timers run as usual. */
let timers: Map<number, () => void>;
let settles: Array<() => void>;

beforeEach(() => {
  timers = new Map();
  settles = [];
  let nextTimer = 0;
  globalThis.setTimeout = ((callback: () => void, ms?: number) => {
    if (ms !== SHARE_PENDING_TIMEOUT_MS) return realSetTimeout(callback, ms);
    nextTimer += 1;
    timers.set(nextTimer, callback);
    return nextTimer;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: number) => {
    if (id !== undefined && timers.delete(id)) return;
    realClearTimeout(id);
  }) as typeof clearTimeout;
  (window as { bb?: unknown }).bb = {
    native: {
      bridgeVersion: 5,
      capabilities: ["share"],
      post: () => {},
      subscribe: () => () => {},
      request: () => new Promise((resolve) => settles.push(() => resolve({ shared: true }))),
    },
  };
});

afterEach(() => {
  cleanup();
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
  Reflect.deleteProperty(window as { bb?: unknown }, "bb");
});

const fireTimeouts = () =>
  act(() => {
    const pending = [...timers.values()];
    timers.clear();
    for (const callback of pending) callback();
  });

const settleFirst = async () => {
  await act(async () => {
    settles.shift()?.();
    await Promise.resolve();
  });
};

test("a share that never settles accepts a tap again after the pending timeout", async () => {
  render(<ShareButton payload={{ url: "https://example.com/t" }} />);
  const button = screen.getByRole("button", { name: "Share" });

  fireEvent.click(button);
  fireEvent.click(button);
  expect(settles).toHaveLength(1);
  expect(timers.size).toBe(1);

  fireTimeouts();
  fireEvent.click(button);
  expect(settles).toHaveLength(2);

  // The first share settling late leaves the second one pending.
  await settleFirst();
  fireEvent.click(button);
  expect(settles).toHaveLength(1);
  expect(timers.size).toBe(1);

  // A settled share clears its timer and accepts the next tap at once.
  await settleFirst();
  expect(timers.size).toBe(0);
  fireEvent.click(button);
  expect(settles).toHaveLength(1);
});

test("unmounting clears a pending share's timeout", () => {
  const { unmount } = render(<ShareButton payload={{ url: "https://example.com/t" }} />);
  fireEvent.click(screen.getByRole("button", { name: "Share" }));
  expect(timers.size).toBe(1);
  unmount();
  expect(timers.size).toBe(0);
});
