// @vitest-environment jsdom
// BBP-250 finding 9: a list or board row shows the title this tab typed while that save waits or has failed, with Retry
// once it failed, so an offline rename doesn't snap back to the old title; and the rename editor opens on it.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Task } from "../../shared/types";

const saver = vi.hoisted(() => ({
  draft: undefined as { notes: string; failed?: string; conflict?: true } | undefined,
  retried: [] as string[],
}));
vi.mock("./saver", () => {
  const pendingText = (d: typeof saver.draft) => (d && !d.conflict ? d.notes : undefined);
  return {
    pendingText,
    draftOf: () => saver.draft,
    retryField: (id: string) => void saver.retried.push(id),
    useDraft: (_id: string, _field: string, pick: (d: unknown) => unknown) => pick(saver.draft),
  };
});

const { RowTitle, TitleEdit } = await import("./TasksView");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);
afterEach(() => {
  act(() => root.render(null));
  saver.draft = undefined;
  saver.retried.length = 0;
});

const task = { _id: "t_1", title: "Old title" } as Task;
const draw = (el: typeof RowTitle) => act(() => root.render(createElement(el, { t: { ...task } })));

it("shows the typed title while its save waits, and the task's otherwise", () => {
  saver.draft = { notes: "Renamed offline" };
  draw(RowTitle);
  expect(host.textContent).toBe("Renamed offline");
  expect(host.querySelector("button")).toBeNull();
  saver.draft = undefined;
  draw(RowTitle);
  expect(host.textContent).toBe("Old title");
});

it("marks a failed save with Retry", () => {
  saver.draft = { notes: "Renamed offline", failed: "Failed to fetch" };
  draw(RowTitle);
  const retry = host.querySelector("button")!;
  expect(retry.textContent).toBe("Retry");
  expect(retry.getAttribute("aria-label")).toContain("Failed to fetch");
  act(() => retry.click());
  expect(saver.retried).toEqual(["t_1"]);
});

it("doesn't show a draft waiting for Keep mine or Use theirs as the task's title", () => {
  saver.draft = { notes: "Another tab's text", conflict: true };
  draw(RowTitle);
  expect(host.textContent).toBe("Old title");
});

it("opens the inline rename on the typed title", () => {
  saver.draft = { notes: "Renamed offline", failed: "Failed to fetch" };
  draw(TitleEdit);
  expect(host.querySelector("input")!.value).toBe("Renamed offline");
});
