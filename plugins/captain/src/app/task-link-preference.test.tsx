// @vitest-environment jsdom
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { renderToStaticMarkup } from "react-dom/server";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { makeTaskItem } from "../../test/app-fixtures.ts";
import { TaskLinkSettings } from "./settings.tsx";
import { TaskRow } from "./task-status.tsx";
import { TaskUrlLink } from "./task-url-link.tsx";

const key = "captain.linearApp.v1";
const href = "https://linear.app/acme/issue/BBP-99";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

function Link() {
  return (
    <TaskUrlLink href={href} title="Open BBP-99 in Linear">
      BBP-99
    </TaskUrlLink>
  );
}

function storageChange(changedKey: string | null) {
  act(() => {
    window.dispatchEvent(
      new StorageEvent("storage", { key: changedKey, storageArea: localStorage }),
    );
  });
}

test("links and settings share one storage listener until the last unmount", () => {
  const add = vi.spyOn(window, "addEventListener");
  const remove = vi.spyOn(window, "removeEventListener");
  const slot = renderSlot({ component: Link }, {});
  const settings = renderSlot({ component: TaskLinkSettings }, {});
  const toggle = settings.getByRole("switch");
  const link = slot.getByRole("link");
  const listeners = add.mock.calls.filter(([type]) => type === "storage");
  expect(listeners).toHaveLength(1);

  localStorage.setItem(key, "false");
  storageChange("unrelated");
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  storageChange(key);
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(link.title).toBe("Open BBP-99 in Linear");
  document.addEventListener("click", (event) => event.preventDefault(), { once: true });
  fireEvent.click(link);

  localStorage.clear();
  storageChange(null);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(link.title).toContain("Linear app");
  fireEvent.click(link);
  expect(slot.inspection.navigateCalls).toEqual([
    { method: "openUrl", url: href },
    { method: "openUrl", url: "linear://linear.app/acme/issue/BBP-99" },
  ]);

  settings.unmount();
  expect(remove).not.toHaveBeenCalledWith("storage", listeners[0]?.[1]);
  slot.unmount();
  expect(remove).toHaveBeenCalledWith("storage", listeners[0]?.[1]);
  localStorage.setItem(key, "false");
  const next = renderSlot({ component: Link }, {});
  expect(next.getByRole("link").title).toBe("Open BBP-99 in Linear");
});

test("fresh module reads a disabled preference before the first effect", async () => {
  localStorage.setItem(key, "false");
  vi.resetModules();
  const { useLinearApp } = await import("./task-url-link.tsx");
  function Probe() {
    return useLinearApp() ? "app" : "web";
  }
  expect(renderToStaticMarkup(<Probe />)).toBe("web");
});

test("a link without a title still describes the app and web shortcut", () => {
  const slot = renderSlot({ component: () => <TaskUrlLink href={href}>BBP-99</TaskUrlLink> }, {});
  expect(slot.getByRole("link").title).toBe("Open in Linear app (Ctrl-click for web)");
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
