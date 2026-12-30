import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import type { PluginCommandContext } from "@get-bb/plugin-sdk/app";

installDom();
for (const name of ["Event", "CustomEvent", "FocusEvent", "KeyboardEvent", "PointerEvent"] as const)
  if (name in window)
    Object.defineProperty(globalThis, name, { configurable: true, value: window[name as "Event"] });

const { act, fireEvent, render, waitFor } = await import("@testing-library/react");
const { createElement, Fragment } = await import("react");
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { experimental_makeActionContext: makeActionContext } =
  await import("@get-bb/plugin-sdk/testing");
const { queryClient } = await import("../src/app/query.ts");
const { RPIV_TODO_CHANNEL } = await import("../src/shared/rpiv-todo.ts");
const { RowActionButton } = await import("../src/app/thread-details/rows.tsx");

const originalShare = Object.getOwnPropertyDescriptor(navigator, "share");
const originalMatchMedia = window.matchMedia;
const originalResizeObserver = globalThis.ResizeObserver;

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
  Reflect.deleteProperty(window as { bb?: unknown }, "bb");
  if (originalShare) Object.defineProperty(navigator, "share", originalShare);
  else Reflect.deleteProperty(navigator, "share");
  window.matchMedia = originalMatchMedia;
  globalThis.ResizeObserver = originalResizeObserver;
  window.history.replaceState({}, "", "/");
  document.title = "";
  document.body.innerHTML = "";
});

async function renderThreadDetails({
  projectId = "proj_1",
  href = "/projects/proj_1/threads/thr_1",
  scripts = [] as Array<{ id: string; name: string; command: string }> | Error,
  displayTitle = "Fix flaky test",
  onSave = vi.fn(async () => ({
    scripts: [] as Array<{ id: string; name: string; command: string }>,
  })),
  onScriptsRead = vi.fn(() => {
    if (scripts instanceof Error) throw scripts;
    return { scripts };
  }),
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
      sdk: { terminals: { create: vi.fn(async () => ({ id: "term_1" })) as never } },
      rpc: {
        projectScripts: onScriptsRead,
        saveProjectScript: onSave,
      } as never,
    },
  );
  return { app, slot, onSave, onScriptsRead };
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

  test("says so when the browser refuses a share, but not when the user dismisses it", async () => {
    const { toast } = await import("sonner");
    const failure = vi.spyOn(toast, "error");
    let refusal = new window.DOMException("Share blocked", "NotAllowedError");
    setNavigatorShare(async () => {
      throw refusal;
    });
    setMedia({ compact: false, coarse: false });
    const { slot } = await renderThreadDetails({
      projectId: "proj_personal",
      href: "/threads/thr_1",
      displayTitle: "Personal note",
    });
    fireEvent.click(slot.getByText("Share thread link"));
    await waitFor(() => expect(failure).toHaveBeenCalledWith("Could not share the thread link."));

    failure.mockClear();
    refusal = new window.DOMException("Share canceled", "AbortError");
    fireEvent.click(slot.getByText("Share thread link"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(failure).not.toHaveBeenCalled();
    failure.mockRestore();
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

  test("registers the Share thread link command with bb's thread link and gates availability", async () => {
    setNavigatorShare(undefined);
    const app = (await loadPluginApp(() => import("../src/app/app.tsx"))) as unknown as {
      commandPaletteActions: Array<{
        id: string;
        isAvailable?: (ctx: PluginCommandContext) => boolean;
        run: (ctx: PluginCommandContext) => unknown;
      }>;
    };
    const command = app.commandPaletteActions.find((entry) => entry.id === "share-thread-link");
    expect(command).toBeDefined();
    const hrefs: unknown[][] = [];
    const base = makeActionContext();
    const context = (threadId: string | null): PluginCommandContext => ({
      ...base,
      navigate: {
        ...base.navigate,
        experimental_threadHref: (...args: [string, { messageSeq?: number }?]) => {
          hrefs.push(args);
          return `/projects/proj_1/threads/${args[0]}`;
        },
      },
      threadId,
      projectId: "proj_1",
    });
    // No share surface: unavailable.
    expect(command?.isAvailable?.(context("thr_1"))).toBe(false);

    const { requests } = installFakeBridge(["share"]);
    expect(command?.isAvailable?.(context(null))).toBe(false);
    // Off the thread's route (a split pane, another page): bb builds the link,
    // and the page title, which belongs to another page, is not used.
    window.history.replaceState({}, "", "/projects/proj_1/threads/thr_other");
    document.title = "Other thread";
    expect(command?.isAvailable?.(context("thr_1"))).toBe(true);
    await command?.run(context("thr_1"));

    window.history.replaceState({}, "", "/projects/proj_1/threads/thr_1");
    document.title = "Active thread";
    await command?.run(context("thr_1"));
    expect(requests).toEqual([
      {
        kind: "share",
        payload: {
          title: "Thread",
          url: `${window.location.origin}/projects/proj_1/threads/thr_1`,
        },
      },
      {
        kind: "share",
        payload: {
          title: "Active thread",
          url: `${window.location.origin}/projects/proj_1/threads/thr_1`,
        },
      },
    ]);
    // Every link bb built was for the command's thread.
    expect(hrefs.length).toBeGreaterThan(0);
    expect(hrefs.every((args) => args.length === 1 && args[0] === "thr_1")).toBe(true);
  });
});

describe("kitchen-sink touch UI", () => {
  test("on tablet touch, MachineRow is not a button and RowMenu shows one heading in the floating dropdown", async () => {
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
      // Floating tablet dropdown shows the group heading once ("Checkout"), not "Checkout actions" stacked above it.
      expect(menu?.textContent).not.toContain("Checkout actions");
      expect(menu?.textContent).toContain("Checkout");
      expect(menu?.textContent).toContain("/Users/scott/git/bb-plugins");
    });
    slot.unmount();
  });

  test("shows full failed scripts error message outside CardRow on coarse pointer only, and Retry refetches", async () => {
    const longError =
      "The checkout host is offline and could not read project scripts from /Users/scott/git/bb-plugins";

    // Narrow desktop with a mouse: stays like main (no extra inline error block).
    setMedia({ compact: true, coarse: false });
    const fine = await renderThreadDetails({ scripts: new Error(longError) });
    await waitFor(() => expect(fine.slot.getByText("Scripts unavailable")).toBeTruthy());
    expect(fine.slot.queryByText(longError)).toBeNull();
    fine.slot.unmount();

    // Coarse pointer: shows the full error outside the clickable retry row; clicking Retry refetches.
    setMedia({ compact: false, coarse: true });
    const coarse = await renderThreadDetails({ scripts: new Error(longError) });
    await waitFor(() => {
      expect(coarse.slot.getByText("Scripts unavailable")).toBeTruthy();
      const message = coarse.slot.getByText(longError);
      expect(message.closest("button")).toBeNull();
    });
    const readsBefore = coarse.onScriptsRead.mock.calls.length;
    fireEvent.click(coarse.slot.getByText("Scripts unavailable"));
    await waitFor(() =>
      expect(coarse.onScriptsRead.mock.calls.length).toBeGreaterThan(readsBefore),
    );
    coarse.slot.unmount();
  });

  test("RowActionButton keeps the same button instance when pointer coarseness flips", () => {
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

  test("ScriptDialog presents as a compact bottom sheet and saves a new script cleanly", async () => {
    setMedia({ compact: true, coarse: true });
    const onSave = vi.fn(async () => ({
      scripts: [{ id: "s1", name: "Test", command: "bun test" }],
    }));
    const { slot } = await renderThreadDetails({ onSave });

    fireEvent.click(await slot.findByText("Add project script"));
    await waitFor(() => {
      const sheet = document.querySelector<HTMLElement>("[data-persistent-drawer-content]");
      expect(sheet).not.toBeNull();
      expect(sheet?.getAttribute("data-state")).toBe("open");
      expect(document.querySelector("[data-persistent-drawer-handle]")).not.toBeNull();
    });

    fireEvent.change(await slot.findByLabelText("Name"), { target: { value: "Test" } });
    fireEvent.change(await slot.findByLabelText("Command"), { target: { value: "bun test" } });
    fireEvent.click(await slot.findByRole("button", { name: "Save" }));

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    slot.unmount();
  });

  test("TodoRow stays static on narrow fine pointer; on coarse pointer only truncated rows are buttons, re-measured on content changes and resize", async () => {
    const app = await loadPluginApp(() => import("../src/app/app.tsx"));
    const banner = app.composerCustomizations.find((entry) => entry.id === "rpiv-todo")
      ?.banners?.[0];
    if (!banner) throw new Error("Missing rpiv-todo banner");

    const longText = "Verify long todo description wraps cleanly on tap without clipping";
    const shortText = "Short task";
    const longActiveForm = "Streaming a very long active status message that overflows one line";

    let currentItems: Array<{
      id: string;
      text: string;
      status: "pending" | "in_progress" | "completed";
      activeForm?: string;
    }> = [
      { id: "1", text: longText, status: "in_progress", activeForm: "Working" },
      { id: "2", text: shortText, status: "pending" },
    ];

    const renderBanner = (threadId: string) =>
      renderSlot(
        { id: "todos", component: banner.component } as never,
        {},
        {
          pluginId: "kitchen-sink",
          sdk: { subscribe: () => () => {} },
          composer: { scope: { kind: "thread", threadId }, isRunning: false } as never,
          settings: { values: { expandTodoList: true }, isLoading: false } as never,
          rpc: {
            getRpivTodos: () => ({
              truncated: false,
              items: currentItems,
            }),
          } as never,
        },
      );

    // Narrow desktop (700px) with a mouse: rows remain static with hover titles, no expand buttons.
    setMedia({ compact: true, coarse: false });
    const fine = renderBanner("thr_todo_fine");
    await fine.findByText(`#1 ${longText}`);
    expect(fine.queryByRole("button", { name: new RegExp(longText) })).toBeNull();
    expect(fine.queryByRole("button", { name: new RegExp(shortText) })).toBeNull();
    fine.unmount();

    // Controllable ResizeObserver that tracks live targets and can fire after observe().
    let availableWidth = 180;
    const observers = new Set<{ cb: () => void; targets: Set<Element> }>();
    const syncElementMetrics = (el: Element) => {
      Object.defineProperty(el, "clientWidth", {
        configurable: true,
        get: () => availableWidth,
      });
      Object.defineProperty(el, "scrollWidth", {
        configurable: true,
        get: () => (el.textContent ?? "").length * 8,
      });
    };
    const fireResize = () => {
      act(() => {
        for (const entry of observers) {
          if (entry.targets.size === 0) continue;
          for (const target of entry.targets) {
            expect(target.isConnected).toBe(true);
            syncElementMetrics(target);
          }
          entry.cb();
        }
      });
    };

    globalThis.ResizeObserver = class {
      private entry: { cb: () => void; targets: Set<Element> };
      constructor(cb: ResizeObserverCallback) {
        this.entry = {
          cb: () => cb([], this as unknown as ResizeObserver),
          targets: new Set(),
        };
        observers.add(this.entry);
      }
      observe(target: Element) {
        this.entry.targets.add(target);
        syncElementMetrics(target);
        queueMicrotask(this.entry.cb);
      }
      unobserve(target: Element) {
        this.entry.targets.delete(target);
      }
      // A disconnected observer can observe again, so it stays listed; one with no targets gets no resize.
      disconnect() {
        this.entry.targets.clear();
      }
    } as unknown as typeof ResizeObserver;

    setMedia({ compact: true, coarse: true });
    const coarse = renderBanner("thr_todo_coarse");
    const rowControl = (label: string) => coarse.getByText(label).closest("li")!.firstElementChild!;
    const toggle = (text: string) => coarse.queryByRole("button", { name: new RegExp(text) });

    // Only the truncated row is a button; the row that fits is not a control or a tab stop.
    await waitFor(() => expect(toggle(longText)?.getAttribute("aria-expanded")).toBe("false"));
    const shortRow = rowControl(`#2 ${shortText}`);
    expect(toggle(shortText)).toBeNull();
    // Each row keeps one observer through content changes and its button/div swaps.
    const created = observers.size;
    expect(shortRow.tagName).toBe("DIV");
    expect(shortRow.hasAttribute("tabindex")).toBe(false);
    expect(shortRow.hasAttribute("aria-expanded")).toBe(false);

    // Pointer down on either row cancels focus theft so a phone keyboard stays in the composer.
    for (const row of [toggle(longText)!, shortRow]) {
      const down = new Event("pointerdown", { bubbles: true, cancelable: true });
      row.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
    }

    // Tapping toggles aria-expanded on the truncated row.
    fireEvent.click(toggle(longText)!);
    expect(toggle(longText)!.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle(longText)!);
    expect(toggle(longText)!.getAttribute("aria-expanded")).toBe("false");

    // Content change 1: #2 becomes in_progress with a short activeForm (mounts secondaryEl, still fits).
    currentItems = [
      { id: "1", text: longText, status: "in_progress", activeForm: "Working" },
      { id: "2", text: shortText, status: "in_progress", activeForm: "Step 1" },
    ];
    await act(async () => {
      await coarse.behavior.emitRealtime(RPIV_TODO_CHANNEL, { threadId: "thr_todo_coarse" });
    });
    await coarse.findByText("Step 1");
    await act(async () => {
      await Promise.resolve();
    });
    expect(toggle(shortText)).toBeNull();

    // Content change 2: rename activeForm under the same id (no resize) -> re-observing re-measures.
    currentItems = [
      { id: "1", text: longText, status: "in_progress", activeForm: "Working" },
      { id: "2", text: shortText, status: "in_progress", activeForm: longActiveForm },
    ];
    await act(async () => {
      await coarse.behavior.emitRealtime(RPIV_TODO_CHANNEL, { threadId: "thr_todo_coarse" });
    });
    await coarse.findByText(longActiveForm);
    await waitFor(() => expect(toggle(shortText)?.getAttribute("aria-expanded")).toBe("false"));

    expect(observers.size).toBe(created);

    // Resize: the container widens so both rows fit -> the observer fires and neither row stays a button.
    availableWidth = 800;
    fireResize();
    await waitFor(() => expect(toggle(longText)).toBeNull());
    await waitFor(() => expect(toggle(shortText)).toBeNull());
    coarse.unmount();
  });
});
