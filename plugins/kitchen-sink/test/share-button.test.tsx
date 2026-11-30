// Tests the @bb-plugins share-button kit file through kitchen-sink's synced copy;
// the registry source imports by plugin-relative paths.
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { act, cleanup, fireEvent, render, screen } = await import("@testing-library/react");
const { ShareButton } = await import("../src/app/components/ui/share-button.tsx");

/** How long a share may stay pending before the button takes a tap again. */
const PENDING_TIMEOUT_MS = 10_000;
let settles: Array<() => void>;

beforeEach(() => {
  jest.useFakeTimers();
  settles = [];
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
  jest.clearAllTimers();
  jest.useRealTimers();
  Reflect.deleteProperty(window as { bb?: unknown }, "bb");
});

const advance = (ms: number) => act(() => void jest.advanceTimersByTime(ms));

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

  // Still pending a moment before the timeout; free once it passes.
  advance(PENDING_TIMEOUT_MS - 1);
  fireEvent.click(button);
  expect(settles).toHaveLength(1);
  advance(1);
  fireEvent.click(button);
  expect(settles).toHaveLength(2);

  // The first share settling late leaves the second one pending.
  await settleFirst();
  fireEvent.click(button);
  expect(settles).toHaveLength(1);
  expect(jest.getTimerCount()).toBe(1);

  // A settled share clears its timer and accepts the next tap at once.
  await settleFirst();
  expect(jest.getTimerCount()).toBe(0);
  fireEvent.click(button);
  expect(settles).toHaveLength(1);
});

test("unmounting clears a pending share's timeout", () => {
  const { unmount } = render(<ShareButton payload={{ url: "https://example.com/t" }} />);
  fireEvent.click(screen.getByRole("button", { name: "Share" }));
  expect(jest.getTimerCount()).toBe(1);
  unmount();
  expect(jest.getTimerCount()).toBe(0);
});
