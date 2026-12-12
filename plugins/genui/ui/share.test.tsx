// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { useEffect, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppBlock } from "./AppBlock";
import { Code, Snippet } from "./components/code";
import { Logs } from "./components/Logs";
import { GalleryFooter } from "./FrameFooter";
import { UiRuntimeContext, type UiRuntime } from "./runtime";
import { SlotFence } from "./SlotFence";

declare const jsdom: { window: Window & typeof globalThis };

type MockThread = {
  id: string;
  projectId: string;
  displayTitle: string;
  href: string;
  visibility?: "visible" | "hidden";
  archivedAt?: number | null;
};

const mockPageContext = vi.hoisted(() => ({
  threadId: "thr_parent" as string | null,
  projectId: "proj_1" as string | null,
  threadSubscribers: 0,
  threads: [
    {
      id: "thr_parent",
      projectId: "proj_1",
      displayTitle: "Parent thread",
      href: "/projects/proj_1/threads/thr_parent",
    },
    {
      id: "thr_personal",
      projectId: "proj_personal",
      displayTitle: "Personal note",
      href: "/threads/thr_personal",
    },
  ] as MockThread[],
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  useBbContext: () => ({
    threadId: mockPageContext.threadId,
    projectId: mockPageContext.projectId,
  }),
  experimental_WideBlock: ({ fit, children }: { fit: string; children: ReactNode }) => (
    <div data-wide-block={fit}>{children}</div>
  ),
  experimental_useSidebarThreads: () => {
    throw new Error("Share must read its one thread, not the whole sidebar");
  },
  // bb asks nothing for an empty id, so only real thread reads count as subscriptions.
  experimental_useThread: (threadId: string) => {
    useEffect(() => {
      if (threadId === "") return;
      mockPageContext.threadSubscribers += 1;
      return () => {
        mockPageContext.threadSubscribers -= 1;
      };
    }, [threadId]);
    const thread = mockPageContext.threads.find((candidate) => candidate.id === threadId);
    return thread === undefined
      ? { status: "notFound", thread: null }
      : { status: "ready", thread: { visibility: "visible", archivedAt: null, ...thread } };
  },
  experimental_useEnvironment: () => ({ status: "notFound", environment: null }),
  useComposers: () => [],
  useSdk: () => ({ threads: { send: vi.fn() } }),
  useBbNavigate: () => ({
    openUrl: vi.fn(() => true),
    experimental_threadHref: (threadId: string) =>
      mockPageContext.threads.find((candidate) => candidate.id === threadId)?.href ??
      `/threads/${threadId}`,
  }),
  useRpc: () => ({ call: vi.fn() }),
  useSettings: () => ({ values: { animations: false }, isLoading: false }),
  Markdown: ({ content }: { content: string }) => <p>{content}</p>,
  experimental_Icon: ({ name }: { name: string }) => <i data-icon={name} />,
  experimental_SourceCode: ({ content }: { content: string }) => <pre>{content}</pre>,
}));
vi.mock("./useSuperseded", () => ({ useSuperseded: () => false, useReplyIndex: () => 0 }));

const runtime: UiRuntime = {
  setValue() {},
  run: async () => {},
  openFile: null,
  loadImage: null,
  holdHeight: () => () => {},
  readText: null,
  loadVideo: null,
  superseded: false,
  threadId: "thr_parent",
  blockKey: "block:1",
};

const originalShare = Object.getOwnPropertyDescriptor(navigator, "share");

function setNavigatorShare(fn: ((data?: ShareData) => Promise<void>) | undefined) {
  Object.defineProperty(navigator, "share", {
    configurable: true,
    writable: true,
    value: fn,
  });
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

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("CSS", { supports: () => false });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("localStorage", jsdom.window.localStorage);
  localStorage.clear();
  mockPageContext.threadId = "thr_parent";
  mockPageContext.projectId = "proj_1";
  mockPageContext.threadSubscribers = 0;
  mockPageContext.threads = [
    {
      id: "thr_parent",
      projectId: "proj_1",
      displayTitle: "Parent thread",
      href: "/projects/proj_1/threads/thr_parent",
    },
    {
      id: "thr_personal",
      projectId: "proj_personal",
      displayTitle: "Personal note",
      href: "/threads/thr_personal",
    },
  ];
  window.history.replaceState({}, "", "/projects/proj_1/threads/thr_parent");
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window as { bb?: unknown }, "bb");
  if (originalShare) Object.defineProperty(navigator, "share", originalShare);
  else Reflect.deleteProperty(navigator, "share");
  vi.unstubAllGlobals();
});

describe("genui sharing", () => {
  it("hides Share controls on app blocks, ui cards, code blocks, and gallery footers when neither bridge nor navigator.share exists", () => {
    setNavigatorShare(undefined);
    const { rerender } = render(
      <AppBlock
        html="<title>Orbit</title><p>hi</p>"
        ready
        stateKey="app:hidden"
        answers={{
          kind: "thread",
          threadId: "thr_parent",
          messageId: "m1",
          fence: 0,
          reply: 0,
          send: vi.fn(),
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: /Share/, hidden: true })).toBeNull();
    expect(mockPageContext.threadSubscribers).toBe(0);

    rerender(
      <SlotFence
        language="ui"
        status="closed"
        code={`Card("Release check", [Text("All checks pass")])`}
        index={0}
        message={{
          id: "thr_parent:assistant:1",
          threadId: "thr_parent",
          turnId: "t1",
          projectId: "proj_1",
        }}
        Original={() => <pre />}
      />,
    );
    expect(screen.queryByRole("button", { name: /Share/, hidden: true })).toBeNull();
    expect(mockPageContext.threadSubscribers).toBe(0);

    rerender(
      <UiRuntimeContext value={runtime}>
        <Code props={{ code: "const x = 1;", language: "typescript" }} />
      </UiRuntimeContext>,
    );
    expect(screen.getByRole("button", { name: "Copy code" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Share/, hidden: true })).toBeNull();
    expect(mockPageContext.threadSubscribers).toBe(0);

    rerender(
      <GalleryFooter
        example={{ file: "Card.ui", component: "Card", variant: null, open: null }}
        source={`Card("Demo", [Text("hi")])`}
        language="ui"
        files={[]}
        diagnostics={[]}
      />,
    );
    expect(screen.queryByRole("button", { name: /Share/, hidden: true })).toBeNull();
    expect(mockPageContext.threadSubscribers).toBe(0);
  });

  it("shares an app block using PluginSidebarThread.href for its runtime thread", () => {
    const { requests } = installFakeBridge();
    render(
      <AppBlock
        html="<head><title>Orbit: launch / plan</title></head><body>ok</body>"
        ready
        stateKey="app:listed"
        answers={{
          kind: "thread",
          threadId: "thr_parent",
          messageId: "m2",
          fence: 0,
          reply: 0,
          send: vi.fn(),
        }}
      />,
    );

    const shareButton = screen.getByRole("button", { name: "Share app", hidden: true });
    expect(screen.getByRole("button", { name: "Download as HTML", hidden: true })).toBeTruthy();
    fireEvent.click(shareButton);

    expect(requests).toEqual([
      {
        kind: "share",
        payload: {
          title: "Orbit launch plan",
          url: `${window.location.origin}/projects/proj_1/threads/thr_parent`,
        },
      },
    ]);
  });

  it.each([
    ["a hidden side-chat thread", { visibility: "hidden" as const }],
    ["an archived thread", { archivedAt: 1_700_000_000_000 }],
  ])("hides Share on an app block in %s bb knows about", (_label, state) => {
    installFakeBridge();
    mockPageContext.threads = [
      ...mockPageContext.threads,
      {
        id: "thr_known",
        projectId: "proj_1",
        displayTitle: "Known",
        href: "/projects/proj_1/threads/thr_known",
        ...state,
      },
    ];
    render(
      <AppBlock
        html="<head><title>Known app</title></head><body>ok</body>"
        ready
        stateKey="app:known"
        answers={{
          kind: "thread",
          threadId: "thr_known",
          messageId: "m_known",
          fence: 0,
          reply: 0,
          send: vi.fn(),
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: /Share/, hidden: true })).toBeNull();
    expect(screen.getByRole("button", { name: "Download as HTML", hidden: true })).toBeTruthy();
  });

  it("hides Share on Card and app blocks in an unlisted side-chat thread on a thr_parent page", () => {
    installFakeBridge();
    const { rerender } = render(
      <AppBlock
        html="<head><title>Side chat app</title></head><body>ok</body>"
        ready
        stateKey="app:sidechat"
        answers={{
          kind: "thread",
          threadId: "thr_side",
          messageId: "m_side",
          fence: 0,
          reply: 0,
          send: vi.fn(),
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: /Share/, hidden: true })).toBeNull();
    expect(screen.getByRole("button", { name: "Download as HTML", hidden: true })).toBeTruthy();

    rerender(
      <SlotFence
        language="ui"
        status="closed"
        code={`Card("Side check", [Text("Only in side chat")])`}
        index={0}
        message={{
          id: "thr_side:assistant:1",
          threadId: "thr_side",
          turnId: "t_side",
          projectId: "proj_1",
        }}
        Original={() => <pre />}
      />,
    );
    expect(screen.queryByRole("button", { name: /Share/, hidden: true })).toBeNull();
  });

  it("hides Share on an app block when no thread URL is available instead of falling back to HTML", () => {
    installFakeBridge();
    render(
      <AppBlock
        html="<title>Standalone</title><p>body</p>"
        ready
        stateKey="app:no-url"
        answers={{ kind: "gallery" }}
      />,
    );

    expect(screen.queryByRole("button", { name: "Share app", hidden: true })).toBeNull();
    expect(screen.getByRole("button", { name: "Download as HTML", hidden: true })).toBeTruthy();
  });

  it("shares a titled top-level Card as the thread URL with one thread subscription across 3 inner blocks", () => {
    const { requests } = installFakeBridge();
    render(
      <SlotFence
        language="ui"
        status="closed"
        code={`Card("Release check", [Code("const x = 1;", "typescript"), Logs("line 1\\nline 2", "bun test"), Json({"ok": true}), Card("Nested", [Text("Detail")])])`}
        index={0}
        message={{
          id: "thr_parent:assistant:2",
          threadId: "thr_parent",
          turnId: "t2",
          projectId: "proj_1",
        }}
        Original={() => <pre />}
      />,
    );

    // One thread subscription for the Card regardless of inner Share-capable blocks.
    expect(mockPageContext.threadSubscribers).toBe(1);
    // Only one Share button for the whole titled card surface (none on inner Code, Logs, Json, or nested Card).
    const buttons = screen.getAllByRole("button", { name: /Share/ });
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.getAttribute("aria-label")).toBe("Share Release check");
    expect(screen.getByRole("button", { name: "Copy code" })).toBeTruthy();

    fireEvent.click(buttons[0]!);
    expect(requests).toEqual([
      {
        kind: "share",
        payload: {
          title: "Release check",
          url: `${window.location.origin}/projects/proj_1/threads/thr_parent`,
        },
      },
    ]);
  });

  it("keeps Card children mounted, Input focus, and the inner Share's pending tap when a state-bound title changes from empty to non-empty and back", () => {
    // A share that never settles: a second tap on the same Share sends nothing.
    const requests: { kind: string; payload: unknown }[] = [];
    (window as { bb?: unknown }).bb = {
      native: {
        bridgeVersion: 5,
        capabilities: ["share"],
        post: () => {},
        request: (kind: string, payload: unknown) => {
          requests.push({ kind, payload });
          return new Promise<unknown>(() => {});
        },
        subscribe: () => () => {},
      },
    };
    render(
      <SlotFence
        language="ui"
        status="closed"
        code={`$t = ""\nCard($t, [Input($t, label: "Title"), Code("echo ok", "bash")])`}
        index={0}
        message={{
          id: "thr_parent:assistant:state-title",
          threadId: "thr_parent",
          turnId: "t_state",
          projectId: "proj_1",
        }}
        Original={() => <pre />}
      />,
    );
    const shareNames = () =>
      screen
        .queryAllByRole("button", { name: /Share/ })
        .map((button) => button.getAttribute("aria-label"));

    const input = screen.getByLabelText("Title") as HTMLInputElement;
    input.focus();
    expect(document.activeElement).toBe(input);
    expect(shareNames()).toEqual(["Share code"]);
    fireEvent.click(screen.getByRole("button", { name: "Share code" }));
    expect(requests).toHaveLength(1);

    fireEvent.change(input, { target: { value: "x" } });
    expect(screen.getByRole("heading", { name: "x" })).toBeTruthy();
    expect(shareNames()).toEqual(["Share x"]);
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: "" } });
    expect(screen.queryByRole("heading")).toBeNull();
    expect(shareNames()).toEqual(["Share code"]);
    expect(document.activeElement).toBe(input);
    // The inner Share stayed mounted across the flip, so its share is still pending.
    fireEvent.click(screen.getByRole("button", { name: "Share code" }));
    expect(requests).toHaveLength(1);
  });

  it("adds no header row or Share button to an untitled Card, while keeping Share on a Code block inside it", () => {
    const { requests } = installFakeBridge();
    const { container } = render(
      <SlotFence
        language="ui"
        status="closed"
        code={`Card("", [Code("echo ok", "bash")])`}
        index={0}
        message={{
          id: "thr_parent:assistant:3",
          threadId: "thr_parent",
          turnId: "t3",
          projectId: "proj_1",
        }}
        Original={() => <pre />}
      />,
    );

    expect(container.querySelector("h3")).toBeNull();
    // One thread subscription per top-level Card regardless of title or inner blocks.
    expect(mockPageContext.threadSubscribers).toBe(1);
    const buttons = screen.getAllByRole("button", { name: /Share/ });
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.getAttribute("aria-label")).toBe("Share code");

    fireEvent.click(buttons[0]!);
    expect(requests).toEqual([
      {
        kind: "share",
        payload: {
          title: "bash",
          text: "echo ok",
        },
      },
    ]);
  });

  it("shares Code, Snippet, and Logs as text, clips oversized text to 4000 code points, and hides Share when text is empty", () => {
    const { requests } = installFakeBridge();
    const { rerender } = render(
      <UiRuntimeContext value={runtime}>
        <Code props={{ code: "   \n  ", language: "typescript" }} />
      </UiRuntimeContext>,
    );
    expect(screen.queryByRole("button", { name: /Share/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Copy code" })).toBeTruthy();

    rerender(
      <UiRuntimeContext value={runtime}>
        <Code props={{ code: "const x = 1;", language: "typescript" }} />
      </UiRuntimeContext>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Share code" }));
    expect(requests).toEqual([
      {
        kind: "share",
        payload: { title: "typescript", text: "const x = 1;" },
      },
    ]);

    requests.length = 0;
    rerender(
      <UiRuntimeContext value={runtime}>
        <Snippet
          props={{
            path: "src/app.ts",
            from: 3,
            to: 4,
            language: "typescript",
            shown: { status: "ready", code: "const a = 1;\nconst b = 2;" },
          }}
        />
      </UiRuntimeContext>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Share src/app.ts L3–4" }));
    expect(requests).toEqual([
      {
        kind: "share",
        payload: { title: "src/app.ts L3–4", text: "const a = 1;\nconst b = 2;" },
      },
    ]);

    requests.length = 0;
    rerender(
      <UiRuntimeContext value={runtime}>
        <Logs props={{ command: "bun test", output: "line 1\nline 2" }} />
      </UiRuntimeContext>,
    );
    // Logs renders only one Share button (output toolbar), not a second one on the command header.
    const logShareButtons = screen.getAllByRole("button", { name: /Share/ });
    expect(logShareButtons).toHaveLength(1);
    fireEvent.click(logShareButtons[0]!);
    expect(requests).toEqual([
      {
        kind: "share",
        payload: { title: "bun test", text: "line 1\nline 2" },
      },
    ]);

    requests.length = 0;
    const huge = "😀".repeat(4050);
    rerender(
      <UiRuntimeContext value={runtime}>
        <Code props={{ code: huge, language: "text" }} />
      </UiRuntimeContext>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Share code" }));
    expect(requests).toHaveLength(1);
    const sent = requests[0]?.payload as { text: string };
    expect([...sent.text].length).toBe(4000);
    expect(sent.text.endsWith("…")).toBe(true);
  });

  it("falls back to navigator.share in a browser without the native bridge", () => {
    const shared: ShareData[] = [];
    setNavigatorShare(async (data) => {
      if (data) shared.push(data);
    });

    const { rerender } = render(
      <UiRuntimeContext value={runtime}>
        <Code props={{ code: "echo hi", language: "bash" }} />
      </UiRuntimeContext>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Share code" }));

    rerender(
      <GalleryFooter
        example={{ file: "Card.ui", component: "Card", variant: null, open: null }}
        source={`Card("Demo", [Text("hi")])`}
        language="ui"
        files={[]}
        diagnostics={[]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Share" }));

    expect(shared).toEqual([
      { title: "bash", text: "echo hi" },
      { title: "Card, Default", text: `Card("Demo", [Text("hi")])` },
    ]);
  });

  it("prefers the block's runtime thread href in a split pane and ignores a second tap while a share is pending", async () => {
    mockPageContext.threads = [
      ...mockPageContext.threads,
      {
        id: "thr_split_right",
        projectId: "proj_2",
        displayTitle: "Right pane thread",
        href: "/projects/proj_2/threads/thr_split_right",
      },
    ];
    let resolveShare!: () => void;
    const requests: { kind: string; payload: unknown }[] = [];
    (window as { bb?: unknown }).bb = {
      native: {
        bridgeVersion: 5,
        capabilities: ["share"],
        post: () => {},
        request: (kind: string, payload: unknown) => {
          requests.push({ kind, payload });
          return new Promise<unknown>((resolve) => {
            resolveShare = () => resolve({ shared: true });
          });
        },
        subscribe: () => () => {},
      },
    };

    render(
      <SlotFence
        language="ui"
        status="closed"
        code={`Card("Split card", [Text("Body")])`}
        index={0}
        message={{
          id: "thr_split_right:assistant:1",
          threadId: "thr_split_right",
          turnId: "t1",
          projectId: "proj_2",
        }}
        Original={() => <pre />}
      />,
    );

    const shareButton = screen.getByRole("button", { name: "Share Split card" });
    fireEvent.click(shareButton);
    fireEvent.click(shareButton);
    expect(requests).toEqual([
      {
        kind: "share",
        payload: {
          title: "Split card",
          url: `${window.location.origin}/projects/proj_2/threads/thr_split_right`,
        },
      },
    ]);

    resolveShare();
    await Promise.resolve();
    await Promise.resolve();
    fireEvent.click(shareButton);
    expect(requests).toHaveLength(2);
  });
});
