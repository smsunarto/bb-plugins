// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";

let app: Awaited<ReturnType<typeof loadPluginApp>>;

beforeEach(async () => {
  app = await loadPluginApp(() => import("./app"));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  document.documentElement.classList.remove("dark");
});

const message = {
  id: "msg_1",
  threadId: "thr_1",
  turnId: "turn_1",
  projectId: "proj_1",
};

function directiveProps(attributes: Record<string, string>) {
  const source = `::inline-vis{${Object.entries(attributes)
    .map(([name, value]) => `${name}="${value}"`)
    .join(" ")}}`;
  return { attributes, source, message, openWorkspaceFile: null };
}

function htmlPreview(file: string, overrides: { content?: string; sha256?: string } = {}) {
  return {
    kind: "html" as const,
    file,
    source: "workspace" as const,
    target: { kind: "workspace" as const, environmentId: "env_1", path: file },
    url: `/api/v1/environments/env_1/files/${file.split("/").map(encodeURIComponent).join("/")}`,
    content: overrides.content ?? "<h1>Demo</h1>",
    sha256: overrides.sha256 ?? `sha-${file}`,
  };
}

async function findFrame(slot: { container: HTMLElement }): Promise<HTMLIFrameElement> {
  return waitFor(() => {
    const el = slot.container.querySelector("iframe");
    if (!(el instanceof HTMLIFrameElement)) {
      throw new Error("Expected the inline visualization iframe to render");
    }
    return el;
  });
}

function frameBox(iframe: HTMLIFrameElement): HTMLElement {
  const box = iframe.closest("[data-inline-vis-frame]");
  if (!(box instanceof HTMLElement)) {
    throw new Error("Expected the iframe to sit in an inline-vis frame");
  }
  return box;
}

function postMessageFrom(source: Window | null, data: unknown): void {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, source }));
  });
}

function markdownPreview(file: string, content: string) {
  return {
    kind: "markdown" as const,
    file,
    source: "workspace" as const,
    target: { kind: "workspace" as const, environmentId: "env_1", path: file },
    rootPath: "/work/repo",
    content,
  };
}

function observeDocumentHeights() {
  const observed = new Map<Element, () => void>();
  let height = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      private readonly notify: () => void;
      constructor(callback: ResizeObserverCallback) {
        this.notify = () => callback([], this as unknown as ResizeObserver);
      }
      observe(element: Element) {
        observed.set(element, this.notify);
      }
      disconnect() {
        for (const [element, notify] of observed) {
          if (notify === this.notify) observed.delete(element);
        }
      }
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(0, 0, 700, height),
  );
  return {
    report(next: number) {
      height = next;
      act(() => {
        for (const notify of observed.values()) notify();
      });
    },
  };
}

function documentBody(slot: { container: HTMLElement }): HTMLElement {
  const body = slot.container.querySelector("[data-inline-vis-document]");
  if (!(body instanceof HTMLElement)) {
    throw new Error("Expected the Markdown document body to render");
  }
  return body;
}

function sizeChanged(height: number) {
  return {
    jsonrpc: "2.0",
    method: "ui/notifications/size-changed",
    params: { height },
  };
}

describe("InlineVisDirective", () => {
  it("requires a file attribute without calling rpc", async () => {
    const slot = renderSlot(
      app.messageDirectives[0]!,
      {
        attributes: {},
        source: "::inline-vis{}",
        message,
        openWorkspaceFile: null,
      },
      { rpc: {} },
    );

    await slot.findByRole("alert");
    expect(slot.getByText(/requires a file attribute/i)).toBeTruthy();
    expect(slot.rpcCalls).toEqual([]);
  });

  it("shows the rpc validation error for an unknown source", async () => {
    const slot = renderSlot(
      app.messageDirectives[0]!,
      {
        attributes: { file: "demo.html", source: "project" },
        source: '::inline-vis{source="project" file="demo.html"}',
        message,
        openWorkspaceFile: null,
      },
      {
        rpc: {
          preparePreview: (input) => {
            expect(input).toEqual({
              threadId: "thr_1",
              file: "demo.html",
              source: "project",
              embedAssets: false,
            });
            throw new Error('Invalid option: expected "workspace"|"thread-storage"');
          },
        },
      },
    );

    const alert = await slot.findByRole("alert");
    expect(alert.textContent).toMatch(/expected "workspace"\|"thread-storage"/i);
    expect(slot.container.querySelector("iframe")).toBeNull();
    expect(slot.rpcCalls).toEqual([
      {
        method: "preparePreview",
        input: {
          threadId: "thr_1",
          file: "demo.html",
          source: "project",
          embedAssets: false,
        },
      },
    ]);
  });

  it("fits the frame to the height its own page reports, remembers it, and honours a height cap", async () => {
    const options = {
      rpc: {
        preparePreview: () => htmlPreview("fit.html", { sha256: "sha-fit" }),
      },
    };
    const first = renderSlot(
      app.messageDirectives[0]!,
      directiveProps({ file: "fit.html" }),
      options,
    );
    const iframe = await findFrame(first);
    expect(frameBox(iframe).style.height).toBe("224px");

    postMessageFrom(window, sizeChanged(640));
    expect(frameBox(iframe).style.height).toBe("224px");

    postMessageFrom(iframe.contentWindow, sizeChanged(640));
    expect(frameBox(iframe).style.height).toBe("640px");

    postMessageFrom(iframe.contentWindow, sizeChanged(12));
    expect(frameBox(iframe).style.height).toBe("80px");

    postMessageFrom(iframe.contentWindow, sizeChanged(640));
    first.unmount();

    const second = renderSlot(
      app.messageDirectives[0]!,
      directiveProps({ file: "fit.html" }),
      options,
    );
    expect(frameBox(await findFrame(second)).style.height).toBe("640px");
    second.unmount();

    const capped = renderSlot(
      app.messageDirectives[0]!,
      directiveProps({ file: "fit.html", height: "300" }),
      options,
    );
    const cappedFrame = await findFrame(capped);
    expect(frameBox(cappedFrame).style.height).toBe("300px");
    postMessageFrom(cappedFrame.contentWindow, sizeChanged(120));
    expect(frameBox(cappedFrame).style.height).toBe("120px");
  });

  it("opens a link the page requests only while the frame has focus", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const slot = renderSlot(app.messageDirectives[0]!, directiveProps({ file: "links.html" }), {
      rpc: { preparePreview: () => htmlPreview("links.html") },
    });
    const iframe = await findFrame(slot);
    const request = {
      jsonrpc: "2.0",
      id: "bb-link-1",
      method: "ui/open-link",
      params: { url: "https://example.com/docs" },
    };

    postMessageFrom(iframe.contentWindow, request);
    expect(open).not.toHaveBeenCalled();

    iframe.focus();
    expect(document.activeElement).toBe(iframe);
    postMessageFrom(window, request);
    postMessageFrom(iframe.contentWindow, {
      ...request,
      params: { url: "javascript:alert(1)" },
    });
    expect(open).not.toHaveBeenCalled();

    postMessageFrom(iframe.contentWindow, request);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith("https://example.com/docs", "_blank", "noopener,noreferrer");
  });

  it("clamps a tall Markdown document to a preview, expands it in place, and keeps the choice across a remount", async () => {
    const heights = observeDocumentHeights();
    const options = {
      rpc: { preparePreview: () => markdownPreview("plan.md", "# Plan") },
    };
    const props = directiveProps({ file: "plan.md" });
    const first = renderSlot(app.messageDirectives[0]!, props, options);
    await first.findByTestId("bb-markdown");
    heights.report(900);

    expect(documentBody(first).style.maxHeight).toBe("256px");
    const more = first.getByRole("button", { name: "Show more" });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(more);

    expect(documentBody(first).style.maxHeight).toBe("");
    expect(first.getByRole("button", { name: "Show less" }).getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(first.getByTestId("bb-markdown")).toBeTruthy();
    first.unmount();

    const second = renderSlot(app.messageDirectives[0]!, props, options);
    await second.findByTestId("bb-markdown");
    heights.report(900);
    expect(documentBody(second).style.maxHeight).toBe("");

    fireEvent.click(second.getByRole("button", { name: "Show less" }));
    expect(documentBody(second).style.maxHeight).toBe("256px");
    second.unmount();

    const third = renderSlot(app.messageDirectives[0]!, props, options);
    await third.findByTestId("bb-markdown");
    heights.report(900);
    expect(documentBody(third).style.maxHeight).toBe("256px");
  });

  it.each([
    ["demo.html", "100vh"],
    ["demo.html", "79"],
    ["demo.html", "2001"],
    ["notes.md", "79"],
  ])("rejects the height of %s set to %s without calling rpc", async (file, height) => {
    const slot = renderSlot(app.messageDirectives[0]!, directiveProps({ file, height }), {
      rpc: {},
    });

    expect((await slot.findByRole("alert")).textContent).toMatch(
      /whole number from 80 to 2000 pixels/i,
    );
    expect(slot.container.querySelector("iframe")).toBeNull();
    expect(slot.rpcCalls).toEqual([]);
  });
});

const Original = () => <pre data-testid="original">fence source</pre>;

function fenceProps(
  overrides: Partial<{
    code: string;
    status: "streaming" | "closed" | "unclosed";
    messageId: string;
    index: number;
  }> = {},
) {
  return {
    code: overrides.code ?? "<p>Fenced chart</p>",
    language: "inline-vis",
    status: overrides.status ?? "closed",
    index: overrides.index ?? 0,
    message: { ...message, id: overrides.messageId ?? "msg_fence" },
    Original,
  };
}

describe("InlineVisFence", () => {
  it("toggles the fence source from the frame", async () => {
    const slot = renderSlot(app.codeFenceRenderers[0]!, fenceProps());
    const iframe = await findFrame(slot);
    const show = slot.getByRole("button", { name: "Show source" });
    expect(frameBox(iframe).contains(show)).toBe(true);
    fireEvent.click(show);
    expect(slot.getByTestId("original")).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Hide source" }));
    expect(slot.queryByTestId("original")).toBeNull();
  });

  it("starts a reopened page's frame at the height it last reported", async () => {
    const props = fenceProps({ messageId: "msg_fence_reload", index: 0 });
    const first = renderSlot(app.codeFenceRenderers[0]!, props);
    postMessageFrom((await findFrame(first)).contentWindow, sizeChanged(456));
    first.unmount();

    vi.resetModules();
    const reloaded = await loadPluginApp(() => import("./app"));
    const reopened = renderSlot(reloaded.codeFenceRenderers[0]!, props);
    expect(frameBox(await findFrame(reopened)).style.height).toBe("456px");
  });
});

describe("expanded page opener", () => {
  it("draws BB's preview of the file with the themed page as its body", async () => {
    document.documentElement.classList.add("dark");
    const url = `${window.location.origin}/api/v1/threads/thr_1/thread-storage/files/reports/result%20file.html`;
    const inlineRequests: unknown[] = [];
    const slot = renderSlot(
      app.fileOpeners[0]!,
      {
        path: "reports/result file.html",
        source: {
          kind: "thread-storage",
          threadId: "thr_1",
          environmentId: null,
          projectId: null,
        },
        Original: () => <div>Built-in preview</div>,
      },
      {
        filePreview: (target) =>
          target.kind === "thread-storage" &&
          target.threadId === "thr_1" &&
          target.path === "reports/result file.html"
            ? { content: '<h1>Report</h1><img src="chart.png">', url }
            : null,
        experiments: ["inlineVisEmbedAssets"],
        rpc: {
          inlineAssets: (input) => {
            inlineRequests.push(input);
            return {
              content: '<h1>Report</h1><img src="data:image/png;base64,AA==">',
            };
          },
        },
      },
    );

    const srcDoc = (await findFrame(slot)).getAttribute("srcdoc") ?? "";
    expect(inlineRequests).toEqual([
      {
        target: {
          kind: "thread-storage",
          threadId: "thr_1",
          path: "reports/result file.html",
        },
        content: '<h1>Report</h1><img src="chart.png">',
      },
    ]);
    expect(srcDoc).toContain('<img src="data:image/png;base64,AA==">');
    expect(slot.getByTestId("bb-file-preview").getAttribute("data-path")).toBe(
      "reports/result file.html",
    );
    expect(srcDoc).toContain('<style id="bb-theme">:root{color-scheme:dark;');
    expect(srcDoc).toContain(`<base href="${url}">`);
    expect(srcDoc).toContain("<h1>Report</h1>");
    expect(slot.queryByText("Built-in preview")).toBeNull();
  });
});

describe("before a page is ready", () => {
  const shimmer = (container: Element) => container.querySelector(".animate-pulse");
  const heightOf = (container: Element) =>
    (container.querySelector("output") as HTMLElement).style.height;

  it("holds the frame's height while the agent is still writing the page", async () => {
    const slot = renderSlot(app.codeFenceRenderers[0]!, {
      ...fenceProps({ messageId: "msg_writing", index: 0 }),
      status: "streaming",
    });
    expect(slot.getByText("Writing visualization…").className).toBe("sr-only");
    expect(heightOf(slot.container)).toBe("224px");
    expect(shimmer(slot.container)).not.toBeNull();
  });
});
