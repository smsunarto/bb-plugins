import { expect, test, vi } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import { mountDiffHeader, readHeaderKind } from "../app/diff-header.ts";

function header(changeKind: unknown) {
  const root = { stateNode: { current: null as unknown }, return: null };
  root.stateNode.current = root;
  const fiber = {
    memoizedProps: { model: { path: "a.ts", label: "a.ts", changeKind } },
    return: root,
  };
  return {
    element: {
      __reactFiber$test: fiber,
      __reactProps$test: fiber.memoizedProps,
    } as unknown as Element,
    fiber,
    root,
  };
}

test("reads all native change kinds, including rename and copy", () => {
  for (const kind of ["added", "deleted", "modified", "renamed", "copied"] as const) {
    expect(readHeaderKind(header(kind).element)).toBe(kind);
  }
});

test("unknown or missing host contracts produce no icon", () => {
  expect(readHeaderKind(header("unrecognized").element)).toBeNull();
  expect(readHeaderKind(header("toString").element)).toBeNull();
  expect(readHeaderKind({} as Element)).toBeNull();
});

test("uses the committed alternate after React updates", () => {
  const stale = header("added");
  const current = header("deleted");
  stale.root.stateNode.current = current.root;
  Object.assign(stale.fiber, { alternate: current.fiber });
  Object.assign(stale.element, { __reactProps$test: current.fiber.memoizedProps });
  expect(readHeaderKind(stale.element)).toBe("deleted");
});

test("bounds traversal of an unexpected cyclic fiber", () => {
  const props = {};
  const fiber: Record<string, unknown> = { memoizedProps: props };
  fiber.return = fiber;
  expect(
    readHeaderKind({ __reactFiber$test: fiber, __reactProps$test: props } as unknown as Element),
  ).toBeNull();
});

test("reads mounted rows even when their parent tree points at the old root", () => {
  const fixture = header("modified");
  let parent: unknown = fixture.root;
  for (let depth = 0; depth < 150; depth++) parent = { return: parent };
  Object.assign(fixture.fiber, { return: parent });
  fixture.root.stateNode.current = {};
  expect(readHeaderKind(fixture.element)).toBe("modified");
});

test("diff discovery skips timeline header searches and finds a late nested panel", async () => {
  installDom();
  const original = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const controller = new AbortController();
  const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  document.documentElement.style.setProperty("--bb-monokai-active", "1");
  try {
    mountDiffHeader({ pluginId: "monokai", generation: 1, signal: controller.signal });
    await frame();
    const row = document.createElement("div");
    row.innerHTML =
      '<div class="bg-background"><div class="flex"><span><button aria-expanded="false"></button></span></div></div>';
    const searches = vi.spyOn(row, "querySelector");
    document.body.append(row);
    await frame();
    expect(searches.mock.calls.filter(([selector]) => selector.includes(":has("))).toHaveLength(0);
    expect(row.querySelector("[data-monokai-diff-header]")).toBeNull();
    const pane = document.createElement("div");
    pane.innerHTML =
      '<section data-testid="secondary-panel-shelf"><div data-testid="git-diff-toolbar-layout"></div></section>';
    pane.firstElementChild!.append(row.cloneNode(true));
    document.body.append(pane);
    await frame();
    expect(
      pane.querySelector("[data-monokai-diff-panel] [data-monokai-diff-header]"),
    ).not.toBeNull();
    controller.abort();
    expect(pane.querySelector("[data-monokai-diff-header]")).toBeNull();
  } finally {
    controller.abort();
    document.documentElement.style.removeProperty("--bb-monokai-active");
    document.body.replaceChildren();
    globalThis.ResizeObserver = original;
  }
});
