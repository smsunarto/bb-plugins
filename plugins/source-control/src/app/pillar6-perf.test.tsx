// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useMemo } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { renderSlot, type PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import { changeKeySchema } from "../core/ids.ts";
import type { ChangeReview } from "../core/items.ts";
import type { GuideView } from "../core/guide.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { parsePatch, patchFingerprint } from "./file-cards.tsx";
import { ChangeGuideContext, resetPendingViewed, useGuide, type GuideRead } from "./guide-data.ts";
import { useNow } from "./page/hooks.ts";
import {
  ChangeReviewContext,
  resetPendingWrites,
  useChangeReview,
  type ReviewRead,
} from "./review-data.ts";
import { Hint, RelativeAge, SourceControlTooltips } from "./ui.tsx";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetPendingWrites();
  resetPendingViewed();
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
});

test("useNow shares one interval per bucket, pauses while hidden, and cleans up on unmount", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  const setIntervalSpy = vi.spyOn(window, "setInterval");
  const clearIntervalSpy = vi.spyOn(window, "clearInterval");
  const addVisSpy = vi.spyOn(document, "addEventListener");
  const removeVisSpy = vi.spyOn(document, "removeEventListener");

  function Clock({ id }: { id: string }) {
    const now = useNow(60_000, true);
    return <span data-testid={id}>{now}</span>;
  }

  const view = render(
    <>
      <Clock id="a" />
      <Clock id="b" />
    </>,
  );

  // Two subscribers in the same 60s bucket create only one interval.
  expect(setIntervalSpy).toHaveBeenCalledTimes(1);
  const initialA = view.getByTestId("a").textContent;
  expect(initialA).toBe(view.getByTestId("b").textContent);

  act(() => {
    vi.advanceTimersByTime(60_000);
  });
  expect(Number(view.getByTestId("a").textContent)).toBe(Number(initialA) + 60_000);
  expect(view.getByTestId("b").textContent).toBe(view.getByTestId("a").textContent);

  // Hiding the document pauses ticks.
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "hidden",
  });
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const pausedAt = view.getByTestId("a").textContent;
  act(() => {
    vi.advanceTimersByTime(180_000);
  });
  expect(view.getByTestId("a").textContent).toBe(pausedAt);

  // Returning to visible catches up immediately.
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(Number(view.getByTestId("a").textContent)).toBe(Number(pausedAt) + 180_000);

  // Unmounting all subscribers clears the interval and visibility listener.
  view.unmount();
  expect(clearIntervalSpy).toHaveBeenCalled();
  const visAdds = addVisSpy.mock.calls.filter(([type]) => type === "visibilitychange").length;
  const visRemoves = removeVisSpy.mock.calls.filter(([type]) => type === "visibilitychange").length;
  expect(visRemoves).toBeGreaterThanOrEqual(visAdds);
});

test("RelativeAge isolates periodic clock ticks from its parent component", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  const onParentRender = vi.fn();

  function Parent() {
    onParentRender();
    return (
      <div>
        <RelativeAge every={60_000} active render={(now) => <span data-testid="age">{now}</span>} />
      </div>
    );
  }

  const view = render(<Parent />);
  const t0 = Number(view.getByTestId("age").textContent);
  expect(onParentRender).toHaveBeenCalledTimes(1);

  act(() => {
    vi.advanceTimersByTime(120_000);
  });
  expect(Number(view.getByTestId("age").textContent)).toBe(t0 + 120_000);
  expect(onParentRender).toHaveBeenCalledTimes(1);
});

test("ChangeReviewContext and ChangeGuideContext deduplicate queries across sibling consumers", async () => {
  const KEY_A = changeKeySchema.parse("gh:acme/api:scott:scott/a");
  const KEY_B = changeKeySchema.parse("gh:acme/api:scott:scott/b");
  const reviewCalls: string[] = [];
  const guideCalls: string[] = [];

  const emptyReview = (): ChangeReview => ({
    items: [],
    drafts: [],
    selected: [],
    batches: [],
    runs: [],
    tray: { destination: "agent", target: null },
    forge: { at: null, problem: null },
    viewer: null,
  });
  const emptyGuide = (): GuideView => ({
    state: "none",
    phase: "none",
    threadId: null,
    revision: "a".repeat(40),
    guide: null,
    problem: null,
    viewed: [],
  });

  const seenReview: ReviewRead[] = [];
  const seenGuide: GuideRead[] = [];

  function Consumer({ changeKey, record }: { changeKey: typeof KEY_A; record: boolean }) {
    const rev = useChangeReview(changeKey);
    const guide = useGuide(changeKey);
    if (record && rev.review) seenReview.push(rev);
    if (record && guide.view) seenGuide.push(guide);
    return (
      <span data-testid={`ok-${changeKey}`}>
        {rev.review ? "r" : "-"}
        {guide.view ? "g" : "-"}
      </span>
    );
  }

  function Root() {
    const review = useChangeReview(KEY_A);
    const guide = useGuide(KEY_A);
    const reviewCtx = useMemo(() => ({ key: KEY_A, read: review }), [review]);
    const guideCtx = useMemo(() => ({ key: KEY_A, read: guide }), [guide]);
    return (
      <ChangeReviewContext.Provider value={reviewCtx}>
        <ChangeGuideContext.Provider value={guideCtx}>
          <Consumer changeKey={KEY_A} record />
          <Consumer changeKey={KEY_A} record />
          <Consumer changeKey={KEY_B} record={false} />
        </ChangeGuideContext.Provider>
      </ChangeReviewContext.Provider>
    );
  }

  type Handlers = PluginRpcTestHandlers<typeof sourceControlContract>;
  const view = renderSlot(
    { component: Root },
    {},
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: {
        reviewForChange: ({ keys }) => {
          reviewCalls.push(...keys);
          return Object.fromEntries(keys.map((k) => [k, emptyReview()]));
        },
        guideForChange: ({ keys }) => {
          guideCalls.push(...keys);
          return Object.fromEntries(keys.map((k) => [k, emptyGuide()]));
        },
      } as Partial<Handlers> as Handlers,
    },
  );

  await waitFor(() => {
    expect(view.getByTestId(`ok-${KEY_B}`).textContent).toBe("rg");
  });

  // KEY_A is consumed by Root + 2 sibling Consumers, yet fetched only once.
  expect(reviewCalls.filter((k) => k === KEY_A)).toHaveLength(1);
  expect(guideCalls.filter((k) => k === KEY_A)).toHaveLength(1);
  // KEY_B does not match the context key so it cleanly falls back to its own RPC.
  expect(reviewCalls.filter((k) => k === KEY_B)).toHaveLength(1);
  expect(guideCalls.filter((k) => k === KEY_B)).toHaveLength(1);
  // Both KEY_A consumers received the exact same ReviewRead & GuideRead reference.
  expect(seenReview.length).toBeGreaterThanOrEqual(2);
  expect(seenReview[0]).toBe(seenReview[1]);
  expect(seenGuide.length).toBeGreaterThanOrEqual(2);
  expect(seenGuide[0]).toBe(seenGuide[1]);
});

test("parsePatch uses a short 128-bit fingerprint cacheKey and reuses LRU-cached metadata", () => {
  const body = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,2 +1,2 @@
-const x = "${"a".repeat(2048)}";
+const x = "${"b".repeat(2048)}";
`;
  const fp = patchFingerprint(body);
  expect(fp).toMatch(/^source-control:\d+:[0-9a-f]{8}:[0-9a-f]{8}:[0-9a-f]{8}:[0-9a-f]{8}$/);
  expect(fp.length).toBeLessThan(70);

  const first = parsePatch(body);
  const second = parsePatch(body);
  expect(first).not.toBeNull();
  expect(first?.cacheKey).toBe(fp);
  // Exact same object reference from LRU cache (undrawableFile + FileCard share one parse).
  expect(second).toBe(first);
});

test("SourceControlTooltips shares provider across Hints and preserves focus when label toggles", () => {
  function Toggle({ label }: { label: string | null }) {
    return (
      <SourceControlTooltips>
        <Hint label={label}>
          <button type="button" data-testid="btn">
            Action
          </button>
        </Hint>
      </SourceControlTooltips>
    );
  }

  const view = render(<Toggle label="Disabled reason" />);
  const btn = view.getByTestId("btn");
  btn.focus();
  expect(document.activeElement).toBe(btn);

  view.rerender(<Toggle label={null} />);
  expect(document.activeElement).toBe(btn);

  view.rerender(<Toggle label="Another reason" />);
  expect(document.activeElement).toBe(btn);
});
