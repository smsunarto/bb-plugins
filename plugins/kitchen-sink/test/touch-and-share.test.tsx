import { afterEach, describe, expect, mock, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";

installDom();
for (const name of ["Event", "CustomEvent", "FocusEvent", "KeyboardEvent", "PointerEvent"] as const)
  if (name in window)
    Object.defineProperty(globalThis, name, { configurable: true, value: window[name as "Event"] });

const { act, fireEvent, waitFor } = await import("@testing-library/react");
const { createElement, Fragment } = await import("react");
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { queryClient } = await import("../src/app/query.ts");

const originalShare = Object.getOwnPropertyDescriptor(navigator, "share");
const originalMatchMedia = window.matchMedia;

function setNavigatorShare(fn: ((data?: ShareData) => Promise<void>) | undefined) {
  Object.defineProperty(navigator, "share", {
    configurable: true,
    writable: true,
    value: fn,
  });
}

function setMedia({ compact, coarse }: { compact: boolean; coarse: boolean }) {
  window.matchMedia = ((query: string) => {
    const matches =
      (query.includes("max-width: 767px") && compact) ||
      (query.includes("pointer: coarse") && coarse);
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    } as MediaQueryList;
  }) as typeof window.matchMedia;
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
  document.body.innerHTML = "";
});

async function renderThreadDetails({
  projectId = "proj_1",
  scripts = [] as Array<{ id: string; name: string; command: string }> | Error,
  displayTitle = "Fix flaky test",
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
        saveProjectScript: mock(async () => ({ scripts: [] })),
      } as never,
    },
  );
  return { app, slot };
}

describe("kitchen-sink share thread link", () => {
  test("hides Share thread link when neither bridge nor navigator.share exists", async () => {
    setNavigatorShare(undefined);
    setMedia({ compact: false, coarse: false });
    const { slot } = await renderThreadDetails();
    expect(slot.queryByText("Share thread link")).toBeNull();
    slot.unmount();
  });

  test("shares the thread URL via the native bridge from thread details", async () => {
    setNavigatorShare(undefined);
    setMedia({ compact: true, coarse: true });
    const { requests } = installFakeBridge(["share"]);
    const { slot } = await renderThreadDetails({ projectId: "proj_1", displayTitle: "BBP-177" });

    fireEvent.click(slot.getByText("Share thread link"));
    expect(requests).toEqual([
      {
        kind: "share",
        payload: {
          title: "BBP-177",
          url: `${window.location.origin}/projects/proj_1/threads/thr_1`,
        },
      },
    ]);
    slot.unmount();
  });

  test("uses /threads/<id> for personal threads and falls back to navigator.share in a browser", async () => {
    const webShares: ShareData[] = [];
    setNavigatorShare(async (data) => {
      if (data) webShares.push(data);
    });
    setMedia({ compact: true, coarse: true });
    const { slot } = await renderThreadDetails({
      projectId: "proj_personal",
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

  test("shares the thread URL from the Thread Info panel row (mobile thread details)", async () => {
    setNavigatorShare(undefined);
    setMedia({ compact: true, coarse: true });
    const { requests } = installFakeBridge(["share"]);
    const app = await loadPluginApp(() => import("../src/app/app.tsx"));
    const infoRow = app.threadInfoRows.find((entry) => entry.id === "share-thread");
    expect(infoRow).toBeDefined();
    const slot = renderSlot(
      infoRow as never,
      { threadId: "thr_1", projectId: "proj_1", environment: null } as never,
      {
        pluginId: "kitchen-sink",
        sidebarThreads: {
          status: "ready",
          threads: [{ id: "thr_1", projectId: "proj_1", displayTitle: "Mobile thread" }] as never,
          projects: [{ id: "proj_1", name: "bb-plugins" }] as never,
        },
      },
    );
    fireEvent.click(slot.getByRole("button", { name: "Share thread link" }));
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

  test("registers the Share thread link command and gates availability on share support", async () => {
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
    expect(command?.isAvailable?.({ threadId: "thr_1", projectId: "proj_1" })).toBe(true);
    await command?.run({ threadId: "thr_1", projectId: "proj_1" });
    expect(requests).toEqual([
      {
        kind: "share",
        payload: {
          title: "Thread",
          url: `${window.location.origin}/projects/proj_1/threads/thr_1`,
        },
      },
    ]);
  });
});

describe("kitchen-sink touch UI", () => {
  test("tapping MachineRow on touch opens Checkout actions bottom sheet with visible heading and path", async () => {
    setMedia({ compact: true, coarse: true });
    const { slot } = await renderThreadDetails();

    fireEvent.click(slot.getByText("Scott's MacBook Pro"));
    await waitFor(() => {
      const sheet = document.querySelector<HTMLElement>("[data-persistent-drawer-content]");
      expect(sheet).not.toBeNull();
      expect(sheet?.getAttribute("data-state")).toBe("open");
      expect(sheet?.textContent).toContain("Checkout actions");
      expect(sheet?.textContent).toContain("/Users/scott/git/bb-plugins");
    });
    expect(document.querySelector("[data-persistent-drawer-handle]")).not.toBeNull();
    slot.unmount();
  });

  test("shows failed scripts error message inline on touch instead of hover-only title", async () => {
    setMedia({ compact: true, coarse: true });
    const { slot } = await renderThreadDetails({ scripts: new Error("host offline") });
    await waitFor(() => {
      expect(slot.getByText("Scripts unavailable")).toBeTruthy();
      expect(slot.getByText(/host offline/)).toBeTruthy();
    });
    slot.unmount();
  });

  test("ScriptDialog renders as a ResponsiveOverlay bottom sheet with drag handle on compact widths", async () => {
    setMedia({ compact: true, coarse: true });
    const { slot } = await renderThreadDetails();

    fireEvent.click(await slot.findByText("Add project script"));
    await waitFor(() => {
      const sheet = document.querySelector<HTMLElement>("[data-persistent-drawer-content]");
      expect(sheet).not.toBeNull();
      expect(sheet?.getAttribute("data-state")).toBe("open");
      expect(sheet?.textContent).toContain("Add project script");
    });
    expect(document.querySelector("[data-persistent-drawer-handle]")).not.toBeNull();

    // Closing dismisses the sheet cleanly.
    const cancel = await slot.findByRole("button", { name: "Cancel" });
    expect(cancel.className).toContain("max-md:pointer-coarse:min-h-11");
    await act(async () => {
      fireEvent.click(cancel);
    });
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    slot.unmount();
  });

  test("TodoRow expands truncated text on tap in touch layouts", async () => {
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
    expect(itemButton.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(itemButton);
    expect(itemButton.getAttribute("aria-expanded")).toBe("true");
    slot.unmount();
  });
});
