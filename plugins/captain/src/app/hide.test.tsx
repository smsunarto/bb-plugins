// @vitest-environment jsdom
import { expect, test, vi } from "vitest";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { HIDE_ICON, HIDE_LABEL, UNHIDE_ICON, UNHIDE_LABEL, type HideData } from "./hide.tsx";
import { gtdSidebarDrawsList } from "./shelved-sidebar.ts";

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

test("Hide shows only where GTD Sidebar's thread list draws the sidebar", () => {
  const gtd = { id: "gtd-sidebar", enabled: true, status: "running" };
  const list = { id: "thread-list", enabled: true, status: "running" };
  expect(gtdSidebarDrawsList([gtd, list], "__automatic__")).toBe(true);
  expect(gtdSidebarDrawsList([gtd, list], "gtd-sidebar/inbox")).toBe(true);
  expect(gtdSidebarDrawsList([gtd, list], undefined)).toBe(true);
  // A pin to another running plugin's list wins; a pin to a stopped one falls back.
  expect(gtdSidebarDrawsList([gtd, list], "thread-list/list")).toBe(false);
  expect(gtdSidebarDrawsList([gtd], "other/list")).toBe(true);
  // GTD Sidebar disabled, failed or absent: bb's own list draws, with no Shelved group.
  expect(gtdSidebarDrawsList([{ ...gtd, enabled: false }, list], "__automatic__")).toBe(false);
  expect(gtdSidebarDrawsList([{ ...gtd, status: "failed" }], "gtd-sidebar/inbox")).toBe(false);
  expect(gtdSidebarDrawsList([list], "__automatic__")).toBe(false);
});
