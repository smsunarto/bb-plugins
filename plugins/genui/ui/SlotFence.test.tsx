// @vitest-environment jsdom
import { act, useSyncExternalStore, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { within } from "@testing-library/react";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExperimentalCodeFenceRendererProps, PluginSettingsState } from "@get-bb/plugin-sdk/app";
import { answerPullRequestReviewAvailability, takePullRequestReviews, type PullRequestReviewRequest } from "@bb-plugins/review-request";
import { SlotFence } from "./SlotFence";

/** The plugin's settings as BB serves them: a store its subscribers re-render from, like BB's query. */
const settings = vi.hoisted(() => {
  let state: PluginSettingsState = { values: { animations: true }, isLoading: false };
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(values: PluginSettingsState["values"]) {
      state = { values, isLoading: false };
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});

/** Source Control's rows as `statusForThread` serves them to a keyed read, by thread id. */
const sourceControl = vi.hoisted(() => ({ rows: {} as Record<string, unknown> }));
const markdown = vi.hoisted(() => vi.fn());
// Keep the host clients stable like the SDK harness so code updates don't also replace the runtime.
const { sdk, navigate, rpc } = vi.hoisted(() => ({
  sdk: {},
  navigate: { openUrl: vi.fn((_url: string) => true) },
  rpc: { call: vi.fn() },
}));
const { openUrl } = navigate;
const copyToClipboard = vi.hoisted(() => vi.fn<typeof PluginSdkApp.experimental_copyToClipboard>());

// Only BB's runtime is replaced; compilation, Fence, AppBlock and diagnostics are real.
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  useComposers: () => [],
  useSdk: () => sdk,
  useBbNavigate: () => navigate,
  experimental_copyToClipboard: copyToClipboard,
  useRpc: () => rpc,
  useSettings: () => useSyncExternalStore(settings.subscribe, settings.get),
  Markdown: ({ content }: { content: string }) => {
    markdown(content);
    return <p>{content}</p>;
  },
  experimental_WideBlock: ({ fit, children }: { fit: string; children: ReactNode }) => <div data-wide-block={fit}>{children}</div>,
  experimental_Icon: ({ name }: { name?: string }) => <span aria-hidden="true" data-icon={name} />,
  UrlLink: ({ href, className, children }: { href: string; className?: string; children: ReactNode }) => (
    <a href={href} className={className}>
      {children}
    </a>
  ),
  experimental_useRpcKeyedQuery: ({ keys, enabled }: { keys: readonly string[]; enabled?: boolean }) => ({
    data: enabled === false ? undefined : Object.fromEntries(keys.flatMap((key) => (key in sourceControl.rows ? [[key, sourceControl.rows[key]]] : []))),
  }),
}));
vi.mock("./useSuperseded", () => ({ useSuperseded: () => false, useReplyIndex: () => null }));

let container: HTMLDivElement;
let root: Root;
const message = { id: "orbit:assistant:1", threadId: "orbit", turnId: "turn", projectId: "project" };
const html = '<button onclick="this.textContent=\'Started\'">Start Orbit</button>';
const original = () => <pre>{html}</pre>;

function render(language: "ui" | "app", status: ExperimentalCodeFenceRendererProps["status"], code: string, id = message.id): void {
  act(() => root.render(<SlotFence language={language} status={status} code={code} index={0} message={{ ...message, id }} Original={original} />));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ addEventListener() {}, removeEventListener() {} }));
  settings.set({ animations: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("SlotFence completion", () => {
  it("runs the app only after its fence closes, without restarting it on a repeated closed update", () => {
    render("app", "streaming", html);
    // While it streams, only the preview frame, which never runs the model's scripts.
    expect(container.querySelector('iframe[title="App"]')).toBeNull();
    expect(container.querySelector('iframe[title="App preview"]')?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(within(container).getByRole("status").textContent).toContain("Building app");
    render("app", "closed", html);
    const frame = container.querySelector("iframe");
    expect(frame?.title).toBe("App");
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(within(container).queryByRole("status")).toBeNull();
    render("app", "closed", html);
    expect(container.querySelector("iframe")).toBe(frame);
  });

  it("shows source instead of executing an app when a streaming reply ends without its closing fence", () => {
    render("app", "streaming", html);
    render("app", "unclosed", html);
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("pre")).not.toBeNull();
    expect(within(container).queryByRole("status")).toBeNull();
  });

  it.each(["closed", "unclosed"] as const)("finalizes invalid UI diagnostics when the fence is %s", (status) => {
    render("ui", "streaming", "$seats = (");
    expect(container.querySelector('[role="status"]')).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    render("ui", status, "$seats = (");
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });
});

/** A rendered block: no entrance to play, and jsdom's missing observers stubbed. */
function renderedBlocks() {
  beforeEach(() => {
    settings.set({ animations: false });
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value: () => ({ cancel() {}, finished: Promise.resolve() }) });
  });
  afterEach(() => {
    Reflect.deleteProperty(Element.prototype, "animate");
  });
}

describe("Handoff progress", () => {
  renderedBlocks();

  it("counts only completed work and labels the running spinner", () => {
    render("ui", "closed", `Handoff("Migrate components", status: "in_progress", tried: [
      {text: "Backup", status: "done"},
      {text: "Inputs", status: "in_progress"}
    ])`);
    expect(container.querySelector('[data-slot="badge"]')?.textContent).toBe("In progress");
    expect(container.textContent).toContain("1 of 2 done");
    const running = within(container).getByText("Inputs").closest("li")!;
    expect(running.querySelector('[data-icon="Spinner"]')).not.toBeNull();
    expect(within(running).getByText("In progress")).toBeTruthy();
  });
});

describe("a streaming card", () => {
  renderedBlocks();

  it("keeps the same preview while a reference grows, then shows changed content and the final action", () => {
    const prefix = 'Card("Plan", [Text("Ready"), Button("Proceed", Send("';
    const id = "stream:assistant:1";
    render("ui", "streaming", prefix, id);
    expect(container.textContent).toContain("Ready");
    markdown.mockClear();
    render("ui", "streaming", prefix + "contin", id);
    render("ui", "streaming", prefix + "continue", id);
    expect(markdown).not.toHaveBeenCalled();

    const revised = prefix.replace("Ready", "Later");
    render("ui", "streaming", revised + "continue", id);
    expect(markdown).toHaveBeenCalledWith("Later");
    expect(container.textContent).not.toContain("Ready");
    render("ui", "closed", revised + 'continue"))])', id);
    expect(container.textContent).toContain("Proceed");
  });
});

describe("a block that doesn't compile", () => {
  renderedBlocks();
  // A Decision option with too few scores; before the fix the compiling start of it rendered as a question.
  const DECISION = 'Decision("Which?", [{name: "A", scores: [4]}])';

  it("says so once its fence closes, instead of rendering the part that compiles", () => {
    render("ui", "closed", DECISION, "broken:assistant:1");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Decision");
    expect(container.querySelector('[role="radiogroup"]')).toBeNull();
  });

  it("keeps the compiler's diagnostics behind Show details", () => {
    render("ui", "closed", DECISION, "details:assistant:1");
    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.querySelector("ul")).toBeNull();
    const toggle = [...alert.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === "Show details")!;
    act(() => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(alert.querySelector("ul")?.textContent).toMatch(/^\d+:\d+ error: /);
    expect(toggle.getAttribute("aria-label")).toBe("Hide details");
    expect(toggle.title).toBeTruthy();
    expect(alert.querySelector("ul")?.textContent).toContain(toggle.title);
  });

  it("keeps the part that compiles when the reply ended before the fence closed", () => {
    render("ui", "unclosed", 'Card("Plan", [Text("Kept")])\nCard("x", [Choice(', "cut:assistant:1");
    expect(container.textContent).toContain("Kept");
  });
});

describe("an Input bound to a number", () => {
  renderedBlocks();
  it("keeps the state a number while its text reads as one, so the arithmetic on it keeps working", async () => {
    const { fireEvent } = await import("@testing-library/react");
    render(
      "ui",
      "closed",
      '$ee = 750\n$n = 2\nCard("Cost", [Input($ee, label: "Premium"), Metric("Total", "$" + fmt($ee * $n))])',
      "number:assistant:1",
    );
    const input = container.querySelector("input") as HTMLInputElement;
    act(() => fireEvent.change(input, { target: { value: "1,250" } }));
    expect(input.value).toBe("1,250");
    expect(container.textContent).toContain("$2,500");
    expect(container.textContent).not.toContain("needs a number");
  });
});

describe("the retired PullRequest", () => {
  renderedBlocks();
  it("shows Source Control's state on the ref that is this thread's pull request, and the rest as links", () => {
    sourceControl.rows = {
      orbit: { state: "change", key: "gh:1", branch: "b", pullRequest: { number: 7, title: "Fix", url: "https://github.com/acme/client/pull/7", state: "open" }, line: "Checks failing", chips: [], tone: "error", sort: 0 },
    };
    render("ui", "closed", 'PullRequest(["acme/client#7", "acme/client#8"])', "pr:assistant:1");
    const items = [...container.querySelectorAll("li")].map((item) => item.textContent);
    expect(items).toEqual(["acme/client#7Open · Checks failing", "acme/client#8"]);
    sourceControl.rows = {};
  });
});

describe("the Animations setting", () => {
  // jsdom has no Web Animations or ResizeObserver; an entrance that plays is recorded here.
  const animate = vi.fn(() => ({ cancel() {} }));
  beforeEach(() => {
    animate.mockClear();
    Object.defineProperty(Element.prototype, "animate", { configurable: true, value: animate });
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  });
  afterEach(() => {
    Reflect.deleteProperty(Element.prototype, "animate");
  });

  // Each test is its own reply: a block mounted before in this page doesn't replay its entrance (LiveUi's MOUNTED).
  it("plays a block's entrance while it is on", () => {
    render("ui", "closed", 'Text("Hello")', "moving:assistant:1");
    expect(container.querySelector("[data-genui-motion]")).toBeNull();
    expect(animate).toHaveBeenCalled();
  });

  it("marks a block and its placeholder still, and plays no entrance, while it is off", () => {
    settings.set({ animations: false });
    render("ui", "streaming", "$seats = (", "still:assistant:1");
    expect(container.querySelector('[role="status"]')?.getAttribute("data-genui-motion")).toBe("off");
    render("ui", "closed", 'Text("Hello")', "still:assistant:1");
    expect(container.querySelector('[data-genui-motion="off"]')?.textContent).toContain("Hello");
    expect(animate).not.toHaveBeenCalled();
  });

  it("follows the setting while the block is on screen", () => {
    render("ui", "closed", 'Text("Hello")', "live:assistant:1");
    expect(container.querySelector("[data-genui-motion]")).toBeNull();
    act(() => settings.set({ animations: false }));
    expect(container.querySelector('[data-genui-motion="off"]')).not.toBeNull();
    act(() => settings.set({ animations: true }));
    expect(container.querySelector("[data-genui-motion]")).toBeNull();
  });
});

describe("a button opening a pull request", () => {
  const PR = "https://github.com/acme/api/pull/12";
  const code = `Button("Review it", OpenUrl("${PR}"))`;
  let asks: PullRequestReviewRequest[];
  let stop: AbortController;
  /** Source Control's content script, answering `taken` to every ask. */
  function sourceControl(taken: boolean) {
    stop = new AbortController();
    takePullRequestReviews((ask) => (asks.push(ask), taken), stop.signal);
  }
  beforeEach(() => {
    asks = [];
    openUrl.mockClear();
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  });
  afterEach(() => stop?.abort());
  const click = (init?: MouseEventInit) =>
    act(() => {
      container.querySelector("button")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
    });

  it("asks Source Control for its Review beside the block's thread, and opens nothing when it takes it", async () => {
    sourceControl(true);
    render("ui", "closed", code, "pr-taken:assistant:1");
    click();
    await act(async () => undefined);
    expect(asks).toEqual([{ url: PR, threadId: "orbit", navigating: false }]);
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("opens GitHub when Source Control doesn't take it", async () => {
    sourceControl(false);
    render("ui", "closed", code, "pr-declined:assistant:1");
    click();
    await act(async () => undefined);
    expect(asks).toHaveLength(1);
    expect(openUrl).toHaveBeenCalledWith(PR);
  });

  it("keeps a modified click on GitHub when an awaited action runs before the link", async () => {
    sourceControl(true);
    // The clipboard write settles on a later task, after any timer the click set.
    copyToClipboard.mockImplementationOnce(() => new Promise((done) => setTimeout(() => done(true), 5)));
    render("ui", "closed", `Button("Copy and review", [Copy("x"), OpenUrl("${PR}")])`, "pr-awaited:assistant:1");
    click({ ctrlKey: true });
    await act(async () => new Promise((done) => setTimeout(done, 20)));
    expect(asks).toEqual([]);
    expect(openUrl).toHaveBeenCalledWith(PR);
  });

  it("opens GitHub on a middle click without asking", async () => {
    sourceControl(true);
    render("ui", "closed", code, "pr-middle:assistant:1");
    act(() => {
      container.querySelector("button")!.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    });
    await act(async () => undefined);
    expect(asks).toEqual([]);
    expect(openUrl).toHaveBeenCalledWith(PR);
  });

  it("names the link, with the web link glyph, while Review is not available beside the thread", () => {
    render("ui", "closed", code, "pr-unknown:assistant:1");
    const button = container.querySelector("button")!;
    expect(button.querySelector('[data-icon="ExternalLink"]')).not.toBeNull();
    expect(button.querySelector('[data-icon="GitPullRequest"]')).toBeNull();
  });

  it("names the link for a pull request Source Control says it cannot show, while another opens in Review", () => {
    const OTHER = "https://github.com/acme/api/pull/13";
    answerPullRequestReviewAvailability((threadId, url) => threadId === "orbit" && url !== PR, (stop = new AbortController()).signal);
    render("ui", "closed", `Stack([Button("Missed", OpenUrl("${PR}")), Button("Fine", OpenUrl("${OTHER}"))])`, "pr-missed:assistant:1");
    const [missed, fine] = [...container.querySelectorAll("button")];
    expect(missed!.querySelector('[data-icon="ExternalLink"]')).not.toBeNull();
    expect(missed!.querySelector('[data-icon="GitPullRequest"]')).toBeNull();
    expect(fine!.querySelector('[data-icon="GitPullRequest"]')).not.toBeNull();
  });

  it("reads a link as its parsed address, so an upper-case host still opens in Review", () => {
    answerPullRequestReviewAvailability((threadId, url) => threadId === "orbit" && url === PR, (stop = new AbortController()).signal);
    render("ui", "closed", `Button("Review it", OpenUrl("HTTPS://GITHUB.COM/acme/api/pull/12"))`, "pr-upper:assistant:1");
    expect(container.querySelector('button [data-icon="GitPullRequest"]')).not.toBeNull();
  });

  it("asks about Review only from controls that hold a link to a pull request", () => {
    let probes = 0;
    const changed = answerPullRequestReviewAvailability(() => (probes++, true), (stop = new AbortController()).signal);
    render("ui", "closed", `List([{title: "a"}, {title: "b"}, {title: "c", action: OpenUrl("https://example.com")}])`, "pr-rows:assistant:1");
    act(() => changed());
    expect(probes).toBe(0);
    render("ui", "closed", code, "pr-asks:assistant:1");
    expect(probes).toBeGreaterThan(0);
  });

  it("shows the pull request glyph, not the web link glyph, once Source Control says Review is available", () => {
    let available = false;
    const changed = answerPullRequestReviewAvailability((threadId) => available && threadId === "orbit", (stop = new AbortController()).signal);
    render("ui", "closed", code, "pr-glyph:assistant:1");
    expect(container.querySelector('button [data-icon="ExternalLink"]')).not.toBeNull();
    act(() => {
      available = true;
      changed();
    });
    const button = container.querySelector("button")!;
    expect(button.querySelector('[data-icon="GitPullRequest"]')).not.toBeNull();
    expect(button.querySelector('[data-icon="ExternalLink"]')).toBeNull();
  });

  it("opens GitHub on a modified click without asking", async () => {
    sourceControl(true);
    render("ui", "closed", code, "pr-modified:assistant:1");
    click({ metaKey: true });
    await act(async () => undefined);
    expect(asks).toEqual([]);
    expect(openUrl).toHaveBeenCalledWith(PR);
  });
});
