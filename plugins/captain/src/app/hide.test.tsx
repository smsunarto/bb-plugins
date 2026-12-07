// @vitest-environment jsdom
import { useState } from "react";
import { expect, test, vi } from "vitest";
import { act, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { HIDE_ICON, HIDE_LABEL, UNHIDE_ICON, UNHIDE_LABEL, type HideData } from "./hide.tsx";
import { gtdSidebarEnabled, useShelvedSidebar } from "./shelved-sidebar.ts";

const app = await loadPluginApp(() => import("./app.tsx"));
const registration = app.threadActions.find((each) => each.id === "hide")!;

const CAPTAIN = "thr_captain";
const target = (overrides: Record<string, unknown> = {}) =>
  ({
    id: CAPTAIN,
    projectId: "proj_captain",
    parentThreadId: null,
    archivedAt: null,
    ...overrides,
  }) as never;
const item = (thread: never, value: HideData | null) =>
  registration.item({ thread, data: value } as never);
const data = (hidden: string[] = []): HideData => ({
  captains: new Set([CAPTAIN]),
  hidden: new Set(hidden),
  setHidden: vi.fn(async () => ({ hidden: true })),
});

test("registered in the organize group beside Adopt", () => {
  expect(registration).toMatchObject({ group: "2_organize", icon: HIDE_ICON });
});

test("shown only on a live, unarchived Captain's own thread", () => {
  expect(item(target(), null)).toBeNull();
  expect(item(target({ id: "thr_crew", parentThreadId: CAPTAIN }), data())).toBeNull();
  expect(item(target({ archivedAt: 1 }), data())).toBeNull();
  expect(item(target(), data())).toMatchObject({ label: HIDE_LABEL, icon: HIDE_ICON });
});

test("Hide hides a showing Captain; Unhide shows a hidden one", async () => {
  const showing = data();
  await item(target(), showing)!.run({ requestRename: () => {} });
  expect(showing.setHidden).toHaveBeenCalledWith(CAPTAIN, true);

  const hidden = data([CAPTAIN]);
  const unhide = item(target(), hidden)!;
  expect(unhide).toMatchObject({ label: UNHIDE_LABEL, icon: UNHIDE_ICON });
  await unhide.run({ requestRename: () => {} });
  expect(hidden.setHidden).toHaveBeenCalledWith(CAPTAIN, false);
});

test("Hide shows while GTD Sidebar is installed and enabled", () => {
  expect(gtdSidebarEnabled([{ id: "gtd-sidebar", enabled: true }])).toBe(true);
  expect(gtdSidebarEnabled([{ id: "gtd-sidebar", enabled: false }])).toBe(false);
  expect(gtdSidebarEnabled([{ id: "thread-list", enabled: true }])).toBe(false);
});

/** An SDK whose first plugin-list read fails, and whose events the test sends. */
function flakySdk() {
  let reads = 0;
  const handlers = new Map<string, (event: unknown) => void>();
  const sdk = {
    plugins: {
      list: async () => {
        reads += 1;
        if (reads === 1) throw new Error("offline");
        return { plugins: [{ id: "gtd-sidebar", enabled: true, status: "running" }] };
      },
    },
    subscribe: ({ event, callback }: { event: string; callback: (event: unknown) => void }) => {
      handlers.set(event, callback);
      return () => handlers.delete(event);
    },
  };
  return {
    sdk,
    reads: () => reads,
    emit: (event: string, payload: unknown) => handlers.get(event)?.(payload),
  };
}

/** Shows the answer; each button press opens the menu on another thread. */
function Probe() {
  const [menuKey, setMenuKey] = useState("");
  return (
    <>
      <output data-shown={String(useShelvedSidebar(menuKey))} />
      <button type="button" onClick={() => setMenuKey((key) => `${key}x`)}>
        open menu
      </button>
    </>
  );
}
const openMenu = (slot: { container: HTMLElement }) =>
  act(() => slot.container.querySelector("button")?.click());
const shown = (slot: { container: HTMLElement }) =>
  slot.container.querySelector("output")?.getAttribute("data-shown");

test("a failed read is not kept: a realtime reconnect reads again", async () => {
  const flaky = flakySdk();
  const slot = renderSlot({ component: Probe }, {}, { sdk: flaky.sdk as never });
  await waitFor(() => expect(flaky.reads()).toBe(1));
  expect(shown(slot)).toBe("false");
  act(() => flaky.emit("realtime:connection", { state: "disconnected" }));
  act(() => flaky.emit("realtime:connection", { state: "connected", reconnected: true }));
  await waitFor(() => expect(shown(slot)).toBe("true"));
  expect(flaky.reads()).toBe(2);
});

test("a failed read is not kept: the next menu open reads again", async () => {
  const flaky = flakySdk();
  const slot = renderSlot({ component: Probe }, {}, { sdk: flaky.sdk as never });
  await waitFor(() => expect(flaky.reads()).toBe(1));
  expect(shown(slot)).toBe("false");
  openMenu(slot);
  await waitFor(() => expect(shown(slot)).toBe("true"));
  expect(flaky.reads()).toBe(2);
  // Once it has an answer, opening another menu reads nothing more.
  openMenu(slot);
  expect(flaky.reads()).toBe(2);
});
