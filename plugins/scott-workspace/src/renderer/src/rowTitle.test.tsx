// @vitest-environment jsdom
// BBP-250 finding 9: a list or board row shows the title typed in its rename while that save waits or has failed, so an
// offline rename doesn't snap back to the old title.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Task } from "../../shared/types";

const draft = vi.hoisted(() => ({ title: undefined as string | undefined }));
vi.mock("./saver", () => ({
  useDraft: (_id: string, field: string, pick: (d: unknown) => unknown) =>
    pick(field === "title" && draft.title !== undefined ? { notes: draft.title } : undefined),
}));

const { RowTitle } = await import("./TasksView");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);
afterEach(() => act(() => root.render(null)));

const task = { _id: "t_1", title: "Old title" } as Task;

it("shows the typed title while its save waits or failed, and the task's otherwise", () => {
  draft.title = "Renamed offline";
  act(() => root.render(createElement(RowTitle, { t: task })));
  expect(host.textContent).toBe("Renamed offline");
  draft.title = undefined;
  act(() => root.render(createElement(RowTitle, { t: { ...task } })));
  expect(host.textContent).toBe("Old title");
});
