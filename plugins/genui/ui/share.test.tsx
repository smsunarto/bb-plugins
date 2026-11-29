// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppBlock } from "./AppBlock";
import { Code, Snippet } from "./components/code";
import { GalleryFooter } from "./FrameFooter";
import { UiRuntimeContext, type UiRuntime } from "./runtime";
import { clipCodePoints } from "./share";
import { SlotFence } from "./SlotFence";

declare const jsdom: { window: Window & typeof globalThis };

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  useComposers: () => [],
  useSdk: () => ({ threads: { send: vi.fn() } }),
  useBbNavigate: () => ({ openUrl: vi.fn(() => true) }),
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
  loadAudio: null,
  loadAsset: null,
  superseded: false,
  threadId: "thr_1",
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
  window.history.replaceState({}, "", "/projects/proj_1/threads/thr_1");
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window as { bb?: unknown }, "bb");
  if (originalShare) Object.defineProperty(navigator, "share", originalShare);
  else Reflect.deleteProperty(navigator, "share");
  vi.unstubAllGlobals();
});

describe("clipCodePoints", () => {
  it("clips by Unicode code points without splitting surrogate pairs", () => {
    expect(clipCodePoints("😀😀😀", 3)).toBe("😀😀😀");
    expect(clipCodePoints("😀😀😀😀", 3)).toBe("😀😀…");
  });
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
          threadId: "thr_1",
          messageId: "m1",
          fence: 0,
          reply: 0,
          send: vi.fn(),
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: /Share/, hidden: true })).toBeNull();

    rerender(
      <SlotFence
        language="ui"
        status="closed"
        code={`Card("Release check", [Text("All checks pass")])`}
        index={0}
        message={{ id: "thr_1:assistant:1", threadId: "thr_1", turnId: "t1", projectId: "proj_1" }}
        Original={() => <pre />}
      />,
    );
    expect(screen.queryByRole("button", { name: /Share/, hidden: true })).toBeNull();

    rerender(
      <UiRuntimeContext value={runtime}>
        <Code props={{ code: "const x = 1;", language: "typescript" }} />
      </UiRuntimeContext>,
    );
    expect(screen.getByRole("button", { name: "Copy code" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Share/, hidden: true })).toBeNull();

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
  });

  it("shares an app block as a thread link through the native bridge", () => {
    const { requests } = installFakeBridge();
    render(
      <AppBlock
        html="<head><title>Orbit: launch / plan</title></head><body>ok</body>"
        ready
        stateKey="app:share"
        answers={{
          kind: "thread",
          threadId: "thr_1",
          messageId: "m1",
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
          url: `${window.location.origin}/projects/proj_1/threads/thr_1`,
        },
      },
    ]);
  });

  it("uses the thread's own path when sharing an app block from a split pane", () => {
    const { requests } = installFakeBridge();
    render(
      <AppBlock
        html="<title>Split App</title>"
        ready
        stateKey="app:split"
        answers={{
          kind: "thread",
          threadId: "thr_other",
          messageId: "m2",
          fence: 0,
          reply: 0,
          send: vi.fn(),
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Share app", hidden: true }));
    expect(requests).toEqual([
      {
        kind: "share",
        payload: {
          title: "Split App",
          url: `${window.location.origin}/threads/thr_other`,
        },
      },
    ]);
  });

  it("shares a top-level ui Card as rendered markdown text through the native bridge, without adding Share to nested Cards", () => {
    const { requests } = installFakeBridge();
    render(
      <SlotFence
        language="ui"
        status="closed"
        code={`Card("Release check", [Text("All checks pass"), Card("Nested", [Text("Detail")])])`}
        index={0}
        message={{ id: "thr_1:assistant:2", threadId: "thr_1", turnId: "t2", projectId: "proj_1" }}
        Original={() => <pre />}
      />,
    );

    const buttons = screen.getAllByRole("button", { name: /Share/ });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]!);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.kind).toBe("share");
    expect(requests[0]?.payload).toEqual({
      title: "Release check",
      text: "**Release check**\n\nAll checks pass\n\n**Nested**\n\nDetail",
    });
  });

  it("shares Code and Snippet blocks as text through the native bridge and clips oversized code to 4000 code points", () => {
    const { requests } = installFakeBridge();
    const { rerender } = render(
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
});
