// @vitest-environment jsdom
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { cleanup } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { makeTaskItem } from "../../test/app-fixtures.ts";
import { TaskRow } from "./task-status.tsx";

const href = "https://linear.app/acme/issue/BBP-99";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

// The second is a page of the old local Tasks, which a card saved then still names.
test.each([
  [href, true],
  ["/plugins/scott-tasks/tasks/task/BBP-99", false],
  [undefined, false],
])(
  "crewless Overview row for %s exposes its status, and is a link only to Linear",
  (taskUrl, linked) => {
    const task = makeTaskItem({
      key: "BBP-99",
      title: "Cache",
      status: "in_review",
      crew: null,
      taskUrl,
    });
    const slot = renderSlot({ component: () => <TaskRow task={task} /> }, {});
    const row = slot.container.querySelector('[aria-description="In review"]')!;
    expect(row.textContent).toBe("CacheBBP-99In review");
    expect(row.querySelector("svg")).toBeTruthy();
    expect(slot.queryAllByRole("link")).toEqual(linked ? [row] : []);
    expect(row.getAttribute("title")).toBe(
      `BBP-99 Cache\nIn review${linked ? "\nOpen BBP-99 in Linear app (Ctrl-click for web)" : ""}`,
    );
  },
);
