import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, vi } from "vite-plus/test";
import { deferred, flushFakeTimers, installReactDom, makeSidebarThread } from "./helpers.ts";

installReactDom();
const { act, cleanup, configure, fireEvent, screen } = await import("@testing-library/react");
const { installTestPluginRuntime, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { createElement, Fragment } = await import("react");
const { Toaster } = await import("sonner");
const { useLifecycle } = await import("../hooks/use-lifecycle.ts");
const { UNDO_WINDOW_MS } = await import("../lib/snooze-undos.ts");
const { snoozeUntilTomorrow } = await import("../lib/lifecycle.ts");

const thread = (id: string) => makeSidebarThread(id, { displayTitle: "" });

// The row's Snooze button, beside the Toaster bb mounts for every plugin.
function SnoozeProbe({ until }: { until: number }) {
  const lifecycle = useLifecycle([thread("t")]);
  return createElement(
    Fragment,
    null,
    createElement(
      "button",
      { type: "button", onClick: () => lifecycle.snooze("t", until) },
      "Snooze",
    ),
    createElement(Toaster),
  );
}

// The rpc resolves first, then Sonner queues its toast on a zero-delay timer.
async function settle() {
  await act(async () => {});
  await act(async () => {
    vi.advanceTimersByTime(1);
  });
}

// bb's cached reads answer, then TanStack Query notifies on a zero-delay
// timer, which the fake clock holds until it moves.
const flush = () => flushFakeTimers(act, (ms) => vi.advanceTimersByTime(ms));

// Newer ICU puts a narrow no-break space before "AM".
function toastTitles(): string[] {
  return Array.from(document.querySelectorAll("[data-sonner-toast] [data-title]")).map((title) =>
    title.textContent!.replace(/\s/gu, " "),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  configure({ reactStrictMode: false });
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("useLifecycle snooze toast", () => {
  const toastUndo = () => screen.queryByRole("button", { name: "Undo" });

  function mountReSnooze(until: number) {
    const pending = deferred();
    let calls = 0;
    const slot = renderSlot(
      { component: SnoozeProbe },
      { until },
      {
        rpc: {
          listLifecycle: () => ({ rows: [] }),
          snooze: async () => {
            if (++calls > 1) {
              return {
                ok: true,
                rows: [{ threadId: "t", snoozedUntil: until, snoozedAt: Date.now() }],
              };
            }
            await pending.promise;
            return { ok: false, reason: "Refused", rows: [] };
          },
          unsnooze: () => ({ ok: true, rows: [] }),
        } as never,
      },
    );
    return { slot, finish: () => pending.resolve() };
  }

  it("keeps a re-snooze's toast and Undo when an earlier snooze fails after its window", async () => {
    const until = snoozeUntilTomorrow(new Date());
    const { slot, finish } = mountReSnooze(until);
    await flush();
    fireEvent.click(slot.getByRole("button", { name: "Snooze" }));
    await settle();
    // The first write is still pending when its Undo window ends.
    await act(async () => {
      vi.advanceTimersByTime(UNDO_WINDOW_MS + 1);
    });
    await settle();
    fireEvent.click(slot.getByRole("button", { name: "Snooze" }));
    await settle();
    finish();
    await settle();
    await settle();
    assert.deepEqual(toastTitles(), ["Snoozed until tomorrow, 9:00 AM"]);
    const undo = toastUndo();
    assert.ok(undo, "the newer toast keeps its Undo");
    fireEvent.click(undo);
    await settle();
    assert.deepEqual(
      slot.inspection.rpcCalls
        .filter(({ method }) => method !== "listLifecycle")
        .map(({ method }) => method),
      ["snooze", "snooze", "unsnooze"],
    );
  });
});
