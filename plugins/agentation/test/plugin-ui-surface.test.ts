import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "vite-plus/test";

import { pluginUiSurfaceFor } from "../lib/plugin-ui-surface.ts";
import {
  pluginUiSurfacePromptContext,
  PUBLIC_SURFACE_BY_SLOT_KIND,
} from "../lib/plugin-ui-surface-map.ts";

type Fiber = {
  memoizedProps?: unknown;
  return?: Fiber | null;
};

type FakeElementOptions = {
  attributes?: Record<string, string>;
  closest?: Record<string, FakeElement | null>;
  matches?: string[];
  parent?: FakeElement | null;
  queries?: Record<string, FakeElement | null>;
  text?: string;
};

class FakeElement {
  readonly attributes: Record<string, string>;
  readonly closestResults: Record<string, FakeElement | null>;
  readonly matchResults: Set<string>;
  readonly parentElement: FakeElement | null;
  readonly queryResults: Record<string, FakeElement | null>;
  readonly textContent: string;

  constructor(options: FakeElementOptions = {}) {
    this.attributes = options.attributes ?? {};
    this.closestResults = options.closest ?? {};
    this.matchResults = new Set(options.matches ?? []);
    this.parentElement = options.parent ?? null;
    this.queryResults = options.queries ?? {};
    this.textContent = options.text ?? "";
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }

  closest(selector: string): FakeElement | null {
    return this.closestResults[selector] ?? null;
  }

  matches(selector: string): boolean {
    return this.matchResults.has(selector);
  }

  querySelector(selector: string): FakeElement | null {
    return this.queryResults[selector] ?? null;
  }
}

function asElement(element: FakeElement): Element {
  return element as unknown as Element;
}

function withFiber(element: FakeElement, fiber: Fiber): FakeElement {
  Object.defineProperty(element, "__reactFiber$agentation-test", {
    configurable: true,
    enumerable: true,
    value: fiber,
  });
  return element;
}

test("every bb plugin component boundary maps to its public SDK surface", () => {
  for (const surface of Object.values(PUBLIC_SURFACE_BY_SLOT_KIND)) {
    assert.notEqual(pluginUiSurfacePromptContext(surface).registration, surface);
  }

  for (const [slotKind, surface] of [
    ["composerAction", "composer.actions"],
    ["threadContextSegment/summary", "experimental_threadContextSegment.summary"],
    ["threadRail", "experimental_threadRail"],
    ["threadRailOutline", "experimental_threadRailOutline"],
  ] as const) {
    const target = withFiber(new FakeElement(), {
      return: {
        memoizedProps: { pluginId: "example-plugin", slotId: "example", slotKind },
      },
    });
    assert.deepEqual(pluginUiSurfaceFor(asElement(target), "/"), {
      pluginId: "example-plugin",
      surface,
      surfaceId: "example",
    });
  }
});

test("every role file a boundary names exists for Plugin prompts to edit", () => {
  for (const surface of Object.values(PUBLIC_SURFACE_BY_SLOT_KIND)) {
    const context = pluginUiSurfacePromptContext(surface);
    if ("roleFile" in context) {
      assert.ok(
        existsSync(new URL(`../instructions/${context.roleFile}.md`, import.meta.url)),
        context.roleFile,
      );
    }
  }
});

test("the retired thread header action still names its registration", () => {
  assert.equal(
    pluginUiSurfacePromptContext("experimental_threadHeaderAction").registration,
    "app.slots.experimental_threadHeaderAction",
  );
});

test("a sidebar navigation row names both the drawing plugin and the entry", () => {
  const navigationBoundary: Fiber = {
    memoizedProps: { pluginId: "navigation", slotId: "navigation", slotKind: "sidebarNavigation" },
  };
  const row = new FakeElement({ attributes: { "data-sidebar-navigation-item": "github/issues" } });
  const label = withFiber(new FakeElement({ closest: { "[data-sidebar-navigation-item]": row } }), {
    return: navigationBoundary,
  });
  assert.deepEqual(pluginUiSurfaceFor(asElement(label), "/"), {
    pluginId: "navigation",
    surface: "experimental_sidebarNavigation",
    surfaceId: "navigation",
    navigationItemId: "github/issues",
  });

  // A navigation plugin that does not mark its rows is still attributed.
  const unmarked = withFiber(new FakeElement(), { return: navigationBoundary });
  assert.deepEqual(pluginUiSurfaceFor(asElement(unmarked), "/"), {
    pluginId: "navigation",
    surface: "experimental_sidebarNavigation",
    surfaceId: "navigation",
  });
});

test("an unknown future component boundary remains useful without a code update", () => {
  const target = withFiber(new FakeElement(), {
    memoizedProps: {
      pluginId: "future-plugin",
      slotId: "preview",
      slotKind: "futurePreview",
    },
  });

  assert.deepEqual(pluginUiSurfaceFor(asElement(target), "/"), {
    pluginId: "future-plugin",
    surface: "futurePreview",
    surfaceId: "preview",
  });
});

test("composer paint and host-rendered actions carry their owning plugin", () => {
  const richText = new FakeElement({
    attributes: { "data-bb-plugin-decoration": "amp" },
  });
  richText.closestResults["[data-bb-plugin-decoration]"] = richText;
  assert.deepEqual(pluginUiSurfaceFor(asElement(richText), "/threads/thr_1"), {
    pluginId: "amp",
    surface: "composer.richText",
    surfaceId: null,
  });

  const composerAction = new FakeElement({
    attributes: { "data-plugin-composer-action-plugin": "review" },
  });
  composerAction.closestResults["[data-plugin-composer-action-plugin]"] = composerAction;
  assert.deepEqual(pluginUiSurfaceFor(asElement(composerAction), "/threads/thr_1"), {
    pluginId: "review",
    surface: "composer.actions",
    surfaceId: null,
  });
});

test("host-rendered action descriptors distinguish launchers, messages, and the footer", () => {
  const cases = [
    {
      element: withFiber(new FakeElement({ attributes: { "aria-label": "GitHub Stack" } }), {
        memoizedProps: {
          actions: [
            {
              id: "plugin-action:gh-stack:stack",
              pluginId: "gh-stack",
              title: "GitHub Stack",
            },
          ],
        },
      }),
      expected: {
        pluginId: "gh-stack",
        surface: "experimental_tab.run",
        surfaceId: "stack",
      },
    },
    {
      element: withFiber(new FakeElement({ attributes: { "aria-label": "Plan work" } }), {
        memoizedProps: {
          actions: [
            {
              id: "plugin-new-thread-action:planner:plan",
              pluginId: "planner",
              title: "Plan work",
            },
          ],
        },
      }),
      expected: {
        pluginId: "planner",
        surface: "experimental_newThreadPanelAction.run",
        surfaceId: "plan",
      },
    },
    {
      element: withFiber(new FakeElement({ attributes: { "aria-label": "Send to inbox" } }), {
        memoizedProps: {
          pluginActions: [
            {
              key: "support/send-to-inbox/3",
              label: "Send to inbox",
              pluginId: "support",
            },
          ],
        },
      }),
      expected: {
        pluginId: "support",
        surface: "messageAction",
        surfaceId: "send-to-inbox",
      },
    },
  ] as const;

  for (const entry of cases) {
    assert.deepEqual(
      pluginUiSurfaceFor(asElement(entry.element), "/threads/thr_1"),
      entry.expected,
    );
  }

  const footer = withFiber(
    new FakeElement({
      attributes: {
        "aria-label": "Remote access",
        "data-testid": "plugin-sidebar-footer-action-connect-remote-access",
      },
    }),
    {
      memoizedProps: {
        actions: [{ id: "remote-access", pluginId: "connect", title: "Remote access" }],
      },
    },
  );
  footer.closestResults["[data-testid^='plugin-sidebar-footer-action-']"] = footer;
  assert.deepEqual(pluginUiSurfaceFor(asElement(footer), "/"), {
    pluginId: "connect",
    surface: "sidebarFooterAction",
    surfaceId: "remote-access",
  });
});

test("a thread action names its contributing plugin inside the drawing plugin's menu", () => {
  const threadListBoundary: Fiber = {
    memoizedProps: { pluginId: "thread-list", slotId: "thread-list", slotKind: "threadList" },
  };
  const entry = (pluginId: string, key: string) => ({
    entry: { key, pluginId, group: "20-share", action: { label: "Share", icon: "Share" } },
  });

  const menuRow = withFiber(new FakeElement({ text: "Share" }), {
    return: { memoizedProps: entry("gh-stack", "gh-stack/share"), return: threadListBoundary },
  });
  assert.deepEqual(pluginUiSurfaceFor(asElement(menuRow), "/"), {
    pluginId: "gh-stack",
    surface: "experimental_threadAction",
    surfaceId: "share",
  });

  // bb's own registry entries stay attributed to the plugin drawing the menu.
  const coreRow = withFiber(new FakeElement({ text: "Archive" }), {
    return: { memoizedProps: entry("bb--core", "bb--core/archive"), return: threadListBoundary },
  });
  assert.deepEqual(pluginUiSurfaceFor(asElement(coreRow), "/"), {
    pluginId: "thread-list",
    surface: "experimental_threadList",
    surfaceId: "thread-list",
  });

  // An entry above the nearest boundary belongs to another surface.
  const nested = withFiber(new FakeElement(), {
    memoizedProps: { pluginId: "notes", slotId: "notes", slotKind: "tab" },
    return: { memoizedProps: entry("gh-stack", "gh-stack/share") },
  });
  assert.deepEqual(pluginUiSurfaceFor(asElement(nested), "/"), {
    pluginId: "notes",
    surface: "experimental_tab",
    surfaceId: "notes",
  });
});

test("a page-title hook boundary is transparent to the page it wraps", () => {
  const pageTitle: Fiber = {
    memoizedProps: { pluginId: "notes", slotId: "notes", slotKind: "navPanelPageTitle" },
  };
  const body = withFiber(new FakeElement(), {
    memoizedProps: { pluginId: "notes", slotId: "notes", slotKind: "navPanel" },
    return: pageTitle,
  });
  assert.deepEqual(pluginUiSurfaceFor(asElement(body), "/plugins/notes/notes"), {
    pluginId: "notes",
    surface: "navPanel",
    surfaceId: "notes",
  });
});

test("composer decorations win over the bundled Composer plugin's boundary", () => {
  const decoration = withFiber(
    new FakeElement({ attributes: { "data-bb-plugin-decoration": "amp" } }),
    {
      return: {
        memoizedProps: { pluginId: "bb--composer", slotId: "composer", slotKind: "composer" },
      },
    },
  );
  decoration.closestResults["[data-bb-plugin-decoration]"] = decoration;
  assert.deepEqual(pluginUiSurfaceFor(asElement(decoration), "/threads/thr_1"), {
    pluginId: "amp",
    surface: "composer.richText",
    surfaceId: null,
  });
});

test("manual plugin roots retain precise header and route fallbacks", () => {
  const owner = new FakeElement({ attributes: { "data-bb-plugin": "notes" } });
  // bb renders headerContent in the page chrome under a host component that
  // holds the panel record, wrapped in the page-title hook's boundary.
  const header = withFiber(new FakeElement(), {
    return: {
      memoizedProps: {
        panel: { pluginId: "notes", id: "notes", path: "notes", headerContent: () => null },
        subPath: "",
      },
      return: {
        memoizedProps: { pluginId: "notes", slotId: "notes", slotKind: "navPanelPageTitle" },
      },
    },
  });
  header.closestResults["[data-bb-plugin]"] = owner;
  assert.deepEqual(pluginUiSurfaceFor(asElement(header), "/plugins/notes/notes"), {
    pluginId: "notes",
    surface: "navPanel.headerContent",
    surfaceId: "notes",
  });

  const body = new FakeElement();
  body.closestResults["[data-bb-plugin]"] = owner;
  assert.deepEqual(pluginUiSurfaceFor(asElement(body), "/plugins/notes/notes"), {
    pluginId: "notes",
    surface: "navPanel",
    surfaceId: null,
  });

  assert.deepEqual(pluginUiSurfaceFor(null, "/"), {
    pluginId: null,
    surface: null,
    surfaceId: null,
  });
});
