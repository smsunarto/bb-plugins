// @vitest-environment jsdom
import { expect, test, vi } from "vitest";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { HIDE_ICON, HIDE_LABEL, UNHIDE_ICON, UNHIDE_LABEL, type HideData } from "./hide.tsx";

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
