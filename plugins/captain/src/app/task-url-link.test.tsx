// @vitest-environment jsdom
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { cleanup, fireEvent } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { TaskLinkSettings } from "./settings.tsx";
import { linearDeepLink, setLinearApp, TaskUrlLink } from "./task-url-link.tsx";

const href = "https://linear.app/acme/issue/BBP-99/title?q=1#comment";
const app = "linear://linear.app/acme/issue/BBP-99/title?q=1#comment";
function Link() {
  return (
    <TaskUrlLink href={href} title="Open BBP-99 in Linear">
      BBP-99
    </TaskUrlLink>
  );
}
const renderLink = () => renderSlot({ component: Link }, {});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setLinearApp(true);
  localStorage.clear();
});

test("desktop opens only the app while retaining a copyable web href", () => {
  const slot = renderLink();
  const link = slot.getByRole("link");
  expect(link.getAttribute("href")).toBe(href);
  expect(fireEvent.click(link)).toBe(false);
  expect(slot.inspection.navigateCalls).toEqual([{ method: "openUrl", url: app }]);
});

test.each([
  { ctrlKey: true },
  { metaKey: true },
  { altKey: true },
  { shiftKey: true },
  { button: 1 },
])("browser handles %o", (init) => {
  const slot = renderLink();
  const link = slot.getByRole("link");
  expect(link.getAttribute("href")).toBe(href);
  // Observe the click after React, then suppress jsdom's unsupported navigation.
  const observer = vi.fn((event: MouseEvent) => {
    const intercepted = event.defaultPrevented;
    event.preventDefault();
    return intercepted;
  });
  document.addEventListener("click", observer, { once: true });
  fireEvent.click(link, init);
  expect(observer).toHaveReturnedWith(false);
  expect(slot.inspection.navigateCalls).toEqual([]);
});

test("device switch updates mounted links and persists both choices", () => {
  const slot = renderLink();
  const settings = renderSlot({ component: TaskLinkSettings }, {});
  const toggle = settings.getByRole("switch");
  const link = slot.getByRole("link");
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(toggle);
  expect(localStorage.getItem("captain.linearApp.v1")).toBe("false");
  expect(link.title).toBe("Open BBP-99 in Linear");
  fireEvent.click(link);
  fireEvent.click(toggle);
  expect(localStorage.getItem("captain.linearApp.v1")).toBe("true");
  fireEvent.click(link);
  expect(slot.inspection.navigateCalls).toEqual([
    { method: "openUrl", url: href },
    { method: "openUrl", url: app },
  ]);
});

test.each(["iPhone", "iPad", "Android", "coarse"])("%s keeps HTTPS", (ua) => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ua);
  vi.stubGlobal("matchMedia", () => ({ matches: ua === "coarse" }));
  const slot = renderLink();
  const link = slot.getByRole("link");
  expect(link.title).toBe("Open BBP-99 in Linear");
  fireEvent.click(link);
  expect(slot.inspection.navigateCalls).toEqual([{ method: "openUrl", url: href }]);
});

test("only Linear issue routes change scheme", () => {
  expect(linearDeepLink("https://linear.app/issue/ENG-123")).toBe(
    "linear://linear.app/issue/ENG-123",
  );
  for (const url of [
    "https://github.com/a/b/pull/1",
    "https://github.com/a/b/compare/a...b",
    "/plugins/source-control/compare",
    "/plugins/scott-tasks/tasks/task/A-1",
    "https://linear.app/login",
    "https://linear.app.example.org/acme/issue/BBP-99",
  ])
    expect(linearDeepLink(url)).toBeNull();
});
