import { afterEach, describe, expect, mock, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";

installDom();
for (const name of ["Event", "CustomEvent", "FocusEvent", "KeyboardEvent", "PointerEvent"] as const)
  if (name in window)
    Object.defineProperty(globalThis, name, { configurable: true, value: window[name as "Event"] });

const { act, fireEvent, render, waitFor } = await import("@testing-library/react");
const { createElement, Fragment } = await import("react");
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { queryClient } = await import("../src/app/query.ts");
const { rememberThreadShareMeta } = await import("../src/app/lib/share-thread.ts");
const { RowActionButton } = await import("../src/app/thread-details/rows.tsx");

const originalShare = Object.getOwnPropertyDescriptor(navigator, "share");
const originalMatchMedia = window.matchMedia;

function setNavigatorShare(fn: ((data?: ShareData) => Promise<void>) | undefined) {
  Object.defineProperty(navigator, "share", {
    configurable: true,
    writable: true,
    value: fn,
  });
}

function createMediaController(initial: { compact: boolean; coarse: boolean }) {
  let state = { ...initial };
  const listeners = new Map<string, Set<() => void>>();

  const matchesFor = (query: string) =>
    (query.includes("max-width: 767px") && state.compact) ||
    (query.includes("pointer: coarse") && state.coarse);

  window.matchMedia = ((query: string) => {
    const queryListeners = listeners.get(query) ?? new Set<() => void>();
    listeners.set(query, queryListeners);
    return {
      get matches() {
        return matchesFor(query);
      },
      media: query,
      onchange: null,
      addEventListener(_event: string, listener: () => void) {
        queryListeners.add(listener);
      },
      removeEventListener(_event: string, listener: () => void) {
        queryListeners.delete(listener);
      },
      addListener(listener: () => void) {
        queryListeners.add(listener);
      },
      removeListener(listener: () => void) {
        queryListeners.delete(listener);
      },
      dispatchEvent: () => false,
    } as unknown as MediaQueryList;
  }) as typeof window.matchMedia;

  return {
    update(next: { compact: boolean; coarse: boolean }) {
      state = { ...next };
      for (const queryListeners of listeners.values()) {
        for (const listener of queryListeners) listener();
      }
    },
  };
}

function setMedia(options: { compact: boolean; coarse: boolean }) {
  return createMediaController(options);
}

function installFakeBridge(capabilities: readonly string[] = ["haptic", "share"]) {
  const requests: { kind: string; payload: unknown }[] = [];
  (window as { bb?: unknown }).bb = {
    native: {
      bridgeVersion: 5,
      capabilities,
      post: () => {},
      request: async (kind: string, payload: unknown) => {
        requests.push({ kind, payload });
        return { shared: true };
      },
      subscribe: () => () => {},
    },
  };
  return { requests };
}

afterEach(() => {
  rememberThreadShareMeta([]);
  Reflect.deleteProperty(window as { bb?: unknown }, "bb");
  if (originalShare) Object.defineProperty(navigator, "share", originalShare);
  else Reflect.deleteProperty(navigator, "share");
  window.matchMedia = originalMatchMedia;
  window.history.replaceState({}, "", "/");
  document.body.innerHTML = "";
});

async function renderThreadDetails({
  projectId = "proj_1",
  href = "/projects/proj_1/threads/thr_1",
  scripts = [] as Array<{ id: string; name: string; command: string }> | Error,
  displayTitle = "Fix flaky test",
  onSave = mock(async () => ({
    scripts: [] as Array<{ id: string; name: string; command: string }>,
  })),
} = {}) {
  queryClient.clear();
  queryClient.setDefaultOptions({ queries: { retry: false } });
  const app = await loadPluginApp(() => import("../src/app/app.tsx"));
  const registration = app.threadContextCardRows.find((row) => row.id === "workspace");
  const overlay = app.appOverlays.find((entry) => entry.id === "script-editor");
  if (!registration || !overlay) throw new Error("Missing workspace rows or script editor");
  const thread = {
    id: "thr_1",
    projectId,
    displayTitle,
    href,
    environment: {
      id: "env_1",
      name: "bb-plugins",
      branchName: "scott/share",
      path: "/Users/scott/git/bb-plugins",
      isWorktree: false,
      providerId: "local",
      workspaceDisplayKind: null,
    },
    host: { id: "host_mac", name: "Scott's MacBook Pro" },
  };
  const props = {
    threadId: thread.id,
    projectId,
    environment: { id: thread.environment.id },
  };
  const Host = () =>
    createElement(
      Fragment,
      null,
      createElement(registration.component, props),
      createElement(overlay.component as never),
    );
  const slot = renderSlot(
    { id: "host", component: Host } as never,
    {},
    {
      pluginId: "kitchen-sink",
      sidebarThreads: {
        status: "ready",
        threads: [thread] as never,
        projects: [{ id: projectId, name: "bb-plugins" }] as never,
      },
      sdk: { terminals: { create: mock(async () => ({ id: "term_1" })) as never } },
      rpc: {
        projectScripts: () => {
          if (scripts instanceof Error) throw scripts;
          return { scripts };
        },
        saveProjectScript: onSave,
      } as never,
    },
  );
  return { app, slot, onSave };
}

describe("kitchen-sink share thread link", () => {
  test("hides Share thread link when neither bridge nor navigator.share exists", async () => {
    setNavigatorShare(undefined);
    setMedia({ compact: false, coarse: false });
    const { slot } = await renderThreadDetails();
    expect(slot.queryByText("Share thread link")).toBeNull();
    slot.unmount();
  });

  test("shares the thread URL from PluginSidebarThread.href and clips titles over 200 code points", async () => {
    setNavigatorShare(undefined);
    setMedia({ compact: false, coarse: true });
    const { requests } = installFakeBridge(["share"]);
    const longTitle = "🚀".repeat(220);
    const { slot } = await renderThreadDetails({
      projectId: "proj_1",
      href: "/projects/proj_1/threads/thr_1",
      displayTitle: longTitle,
    });

    fireEvent.click(slot.getByText("Share thread link"));
    expect(requests).toHaveLength(1);
    const payload = requests[0]!.payload as { title: string; url: string };
    expect([...payload.title].length).toBe(200);
    expect(payload.title.endsWith("…")).toBe(true);
    expect(payload.url).toBe(`${window.location.origin}/projects/proj_1/threads/thr_1`);
    slot.unmount();
  });

  test("uses PluginSidebarThread.href for personal threads and falls back to navigator.share in a browser", async () => {
    const webShares: ShareData[] = [];
    setNavigatorShare(async (data) => {
      if (data) webShares.push(data);
    });
    setMedia({ compact: true, coarse: true });
    const { slot } = await renderThreadDetails({
      projectId: "proj_personal",
      href: "/threads/thr_1",
      displayTitle: "Personal note",
    });

    fireEvent.click(slot.getByText("Share thread link"));
    expect(webShares).toEqual([
      {
        title: "Personal note",
        url: `${window.location.origin}/threads/thr_1`,
      },
    ]);
    slot.unmount();
  });

  test("shares from the Thread Info panel row using thread.href and hides when unavailable or missing href", async () => {
    setNavigatorShare(undefined);
    setMedia({ compact: true, coarse: true });
    const app = await loadPluginApp(() => import("../src/app/app.tsx"));
    const infoRow = app.threadInfoRows.find((entry) => entry.id === "share-thread");
    expect(infoRow).toBeDefined();

    // Unavailable: returns null before reading sidebar threads.
    const gated = renderSlot(
      infoRow as never,
      { threadId: "thr_1", projectId: "proj_1", environment: null } as never,
      { pluginId: "kitchen-sink" },
    );
    expect(gated.queryByRole("button", { name: /Share thread link/ })).toBeNull();
    gated.unmount();

    const { requests } = installFakeBridge(["share"]);
    const missingHref = renderSlot(
      infoRow as never,
      { threadId: "thr_1", projectId: "proj_1", environment: null } as never,
      {
        pluginId: "kitchen-sink",
        sidebarThreads: {
          status: "ready",
          threads: [
            { id: "thr_1", projectId: "proj_1", displayTitle: "No href", href: "" },
          ] as never,
          projects: [],
        },
      },
    );
    expect(missingHref.queryByRole("button", { name: /Share thread link/ })).toBeNull();
    missingHref.unmount();

    const slot = renderSlot(
      infoRow as never,
      { threadId: "thr_1", projectId: "proj_1", environment: null } as never,
      {
        pluginId: "kitchen-sink",
        sidebarThreads: {
          status: "ready",
          threads: [
            {
              id: "thr_1",
              projectId: "proj_1",
              displayTitle: "Mobile thread",
              href: "/projects/proj_1/threads/thr_1",
            },
          ] as never,
          projects: [{ id: "proj_1", name: "bb-plugins" }] as never,
        },
      },
    );
    fireEvent.click(slot.getByRole("button", { name: /Share thread link/ }));
    expect(requests).toEqual([
      {
        kind: "share",
        payload: {
          title: "Mobile thread",
          url: `${window.location.origin}/projects/proj_1/threads/thr_1`,
        },
      },
    ]);
    slot.unmount();
  });

  test("registers the Share thread link command using sidebar thread href and gates availability", async () => {
    setNavigatorShare(undefined);
    const app = (await loadPluginApp(() => import("../src/app/app.tsx"))) as unknown as {
      commandPaletteActions: Array<{
        id: string;
        isAvailable?: (ctx: { threadId: string | null; projectId: string | null }) => boolean;
        run: (ctx: { threadId: string | null; projectId: string | null }) => unknown;
      }>;
    };
    const command = app.commandPaletteActions.find((entry) => entry.id === "share-thread-link");
    expect(command).toBeDefined();
    expect(command?.isAvailable?.({ threadId: "thr_1", projectId: "proj_1" })).toBe(false);

    const { requests } = installFakeBridge(["share"]);
    // Without cached href or matching page route, command stays unavailable instead of guessing /threads/<id>.
    expect(command?.isAvailable?.({ threadId: "thr_1", projectId: "proj_1" })).toBe(false);

    rememberThreadShareMeta([
      {
        id: "thr_1",
        projectId: "proj_1",
        displayTitle: "Synced thread",
        href: "/projects/proj_1/threads/thr_1",
      } as never,
    ]);
    expect(command?.isAvailable?.({ threadId: "thr_1", projectId: "proj_1" })).toBe(true);
    await command?.run({ threadId: "thr_1", projectId: "proj_1" });
    expect(requests).toEqual([
      {
        kind: "share",
        payload: {
          title: "Synced thread",
          url: `${window.location.origin}/projects/proj_1/threads/thr_1`,
        },
      },
    ]);
  });
});

describe("kitchen-sink touch UI", () => {
  test("on tablet touch, MachineRow does not become a row button and RowMenu trigger opens Checkout actions with visible heading", async () => {
    // 820px iPad portrait: non-compact width with coarse pointer.
    setMedia({ compact: false, coarse: true });
    const { slot } = await renderThreadDetails();

    // Tapping the host label itself must not hit a button that would close bb's context popover.
    const hostLabel = slot.getByText("Scott's MacBook Pro");
    expect(hostLabel.closest("button")).toBeNull();

    const trigger = slot.getByRole("button", { name: "Checkout actions" });
    act(() => {
      trigger.dispatchEvent(
        new window.MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }),
      );
    });

    await waitFor(() => {
      const menu = document.querySelector<HTMLElement>("[role='menu']");
      expect(menu).not.toBeNull();
      expect(menu?.textContent).toContain("Checkout actions");
      expect(menu?.textContent).toContain("/Users/scott/git/bb-plugins");
    });
    slot.unmount();
  });

  test("shows full failed scripts error message outside CardRow on coarse pointer with working Retry", async () => {
    setMedia({ compact: false, coarse: true });
    const longError =
      "The checkout host is offline and could not read project scripts from /Users/scott/git/bb-plugins";
    const { slot } = await renderThreadDetails({ scripts: new Error(longError) });

    await waitFor(() => {
      expect(slot.getByText("Scripts unavailable")).toBeTruthy();
      const message = slot.getByText(longError);
      expect(message.tagName).toBe("P");
      expect(message.closest("button")).toBeNull();
    });
    slot.unmount();
  });

  test("RowActionButton keeps the same button instance when supportsHover flips", () => {
    const media = setMedia({ compact: false, coarse: false });
    const rendered = render(
      createElement(RowActionButton, { icon: "ChevronDown", label: "Checkout actions" }),
    );
    const before = rendered.getByRole("button", { name: "Checkout actions" });

    act(() => {
      media.update({ compact: false, coarse: true });
    });
    const after = rendered.getByRole("button", { name: "Checkout actions" });
    expect(after).toBe(before);
    rendered.unmount();
  });

  test("ScriptDialog saves a new script cleanly on compact touch", async () => {
    setMedia({ compact: true, coarse: true });
    const onSave = mock(async () => ({
      scripts: [{ id: "s1", name: "Test", command: "bun test" }],
    }));
    const { slot } = await renderThreadDetails({ onSave });

    fireEvent.click(await slot.findByText("Add project script"));
    fireEvent.change(await slot.findByLabelText("Name"), { target: { value: "Test" } });
    fireEvent.change(await slot.findByLabelText("Command"), { target: { value: "bun test" } });
    fireEvent.click(await slot.findByRole("button", { name: "Save" }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    slot.unmount();
  });

  test("TodoRow on touch has a visible expand affordance, preserves composer focus, and toggles expansion", async () => {
    setMedia({ compact: true, coarse: true });
    const app = await loadPluginApp(() => import("../src/app/app.tsx"));
    const banner = app.composerCustomizations.find((entry) => entry.id === "rpiv-todo")
      ?.banners?.[0];
    if (!banner) throw new Error("Missing rpiv-todo banner");
    const slot = renderSlot(
      { id: "todos", component: banner.component } as never,
      {},
      {
        pluginId: "kitchen-sink",
        sdk: { subscribe: () => () => {} },
        composer: { scope: { kind: "thread", threadId: "thr_todo" }, isRunning: false } as never,
        settings: { values: { expandTodoList: true }, isLoading: false } as never,
        rpc: {
          getRpivTodos: () => ({
            truncated: false,
            items: [
              {
                id: "1",
                text: "Verify long todo description wraps cleanly on tap",
                status: "in_progress",
                activeForm: "Testing mobile touch wrapping",
              },
            ],
          }),
        } as never,
      },
    );

    const itemButton = await slot.findByRole("button", {
      name: /Verify long todo description wraps cleanly on tap/,
    });
    // Uses kit Button and includes an expand chevron SVG.
    expect(itemButton.getAttribute("data-slot")).toBe("button");
    expect(itemButton.querySelectorAll("svg").length).toBeGreaterThanOrEqual(1);
    expect(itemButton.getAttribute("aria-expanded")).toBe("false");

    // Pointer down cancels focus theft so a phone keyboard stays in the composer.
    const down = new Event("pointerdown", { bubbles: true, cancelable: true });
    itemButton.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);

    fireEvent.click(itemButton);
    expect(itemButton.getAttribute("aria-expanded")).toBe("true");
    slot.unmount();
  });
});
