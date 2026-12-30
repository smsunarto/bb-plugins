import { afterEach, expect, mock, test } from "bun:test";
import { runIsolatedChildTest } from "./fixtures.ts";

// Isolate module mocks in a child process so they never leak to other test files.
if (
  !runIsolatedChildTest(
    "BB_AGENTATION_LAZY_INIT_CHILD",
    import.meta.url,
    "toolbar overlay lazy initialization",
  )
) {
  const { installDom } = await import("@bb-plugins/testing");
  installDom();
  const jsdomWindow = window as unknown as {
    AbortController: typeof AbortController;
    AbortSignal: typeof AbortSignal;
  };
  Object.assign(globalThis, {
    AbortController: jsdomWindow.AbortController,
    AbortSignal: jsdomWindow.AbortSignal,
  });
  const { createElement } = await import("react");
  const { act, cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");

  let agentationRenderCount = 0;
  let lastAgentationActive: boolean | undefined;
  let openedStreams = 0;
  const openSessionCalls: string[] = [];

  class FakeEventSource extends EventTarget {
    readyState = 1;
    constructor() {
      super();
      openedStreams += 1;
    }
    close() {
      this.readyState = 2;
    }
  }
  Object.defineProperty(globalThis, "EventSource", {
    configurable: true,
    writable: true,
    value: FakeEventSource,
  });

  const { getStorageKey, loadAnnotations, saveAnnotations } =
    await import("../vendor/agentation/dist/index.mjs");
  mock.module("../vendor/agentation/dist/index.mjs", () => ({
    Agentation: (props: { active?: boolean }) => {
      agentationRenderCount += 1;
      lastAgentationActive = props.active;
      return createElement("div", {
        "data-testid": "fake-agentation",
        "data-active": String(props.active),
      });
    },
    loadAnnotations,
    saveAnnotations,
  }));

  mock.module("../lib/plugin-rpc.ts", () => ({
    createRpcClient: () => ({
      call: async (method: string, input: Record<string, unknown>) => {
        if (method === "openSession") {
          const route = String(input.route);
          openSessionCalls.push(route);
          return {
            session: { id: `session:${route}` },
            annotations: [],
            cursor: 1,
            config: { toolbarEnabled: true },
          };
        }
        if (method === "pullSession") {
          return {
            cursor: 1,
            changed: false,
            config: { toolbarEnabled: true },
          };
        }
        throw new Error(`Unexpected RPC ${method}`);
      },
    }),
  }));

  const { AnnotationToolbarOverlay } = await import("../components/annotation-toolbar.tsx");
  const { activateFeedbackMode, setFeedbackModeActive } = await import("../lib/feedback-mode.ts");

  afterEach(() => {
    cleanup();
    setFeedbackModeActive(false);
    localStorage.clear();
    openSessionCalls.length = 0;
    agentationRenderCount = 0;
    lastAgentationActive = undefined;
    openedStreams = 0;
    window.history.replaceState(null, "", "/");
  });

  test("inactive with no local annotations makes 0 openSession/SSE calls and does not mount Agentation", async () => {
    render(createElement(AnnotationToolbarOverlay));
    await act(async () => {
      await Promise.resolve();
    });

    expect(openSessionCalls).toEqual([]);
    expect(openedStreams).toBe(0);
    expect(agentationRenderCount).toBe(0);

    // Activating feedback mode lazily starts the toolbar, opens a session, and connects SSE.
    act(() => {
      activateFeedbackMode();
    });
    await waitFor(() => expect(openSessionCalls).toEqual(["/"]));
    expect(openedStreams).toBe(1);
    expect(agentationRenderCount).toBeGreaterThan(0);
    expect(lastAgentationActive).toBe(true);
  });

  test("Mod+Shift+F while idle activates feedback mode and mounts Agentation", async () => {
    render(createElement(AnnotationToolbarOverlay));
    await act(async () => {
      await Promise.resolve();
    });
    expect(openSessionCalls).toEqual([]);
    expect(agentationRenderCount).toBe(0);

    fireEvent.keyDown(document, { key: "F", shiftKey: true, ctrlKey: true });
    await waitFor(() => expect(openSessionCalls).toEqual(["/"]));
    expect(openedStreams).toBe(1);
    expect(lastAgentationActive).toBe(true);
  });

  test("checks for live annotations again when a pending import is overtaken by navigation", async () => {
    saveAnnotations("/old", [{ id: "ann_old", timestamp: 1 }]);
    saveAnnotations("/notes", [{ id: "ann_here", timestamp: Date.now() }]);
    expect(localStorage.getItem(getStorageKey("/notes"))).toContain("ann_here");
    render(createElement(AnnotationToolbarOverlay));
    await act(async () => {
      window.history.pushState(null, "", "/notes");
      window.history.pushState(null, "", "/old");
      await import("../components/active-toolbar.tsx");
    });
    expect(openSessionCalls).toEqual([]);
    expect(openedStreams).toBe(0);
    window.history.pushState(null, "", "/notes");
    await waitFor(() => expect(openSessionCalls).toEqual(["/notes"]));
    expect(lastAgentationActive).toBe(false);
  });

  test("an activation cancelled before the module arrives starts no session", async () => {
    render(createElement(AnnotationToolbarOverlay));
    await act(async () => {
      activateFeedbackMode();
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(openSessionCalls).toEqual([]);
    expect(openedStreams).toBe(0);
    expect(agentationRenderCount).toBe(0);
  });

  test("local annotations on the current route engage the toolbar even while inactive", async () => {
    saveAnnotations("/", [{ id: "ann_local", comment: "existing" }]);
    render(createElement(AnnotationToolbarOverlay));

    await waitFor(() => expect(openSessionCalls).toEqual(["/"]));
    expect(openedStreams).toBe(1);
    expect(agentationRenderCount).toBeGreaterThan(0);
    expect(lastAgentationActive).toBe(false);
  });
}
