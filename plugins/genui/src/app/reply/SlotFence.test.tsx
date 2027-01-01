// @vitest-environment jsdom
import { act, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { within } from "@testing-library/react";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type {
  ExperimentalCodeFenceRendererProps,
  PluginSettingsState,
} from "@get-bb/plugin-sdk/app";
import { takePullRequestReviews, type PullRequestReviewRequest } from "@bb-plugins/review-request";
import { SlotFence } from "./SlotFence";
import { loadComponents } from "../../../test/chunks";

beforeAll(loadComponents);

// Before motion.ts reads it: heights glide where `height: auto` interpolates.
vi.hoisted(() => {
  CSS.supports = (property: string) => property === "interpolate-size";
});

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
  useRealtimeConnectionState: () => "connected",
  useSdk: () => sdk,
  useBbNavigate: () => navigate,
  experimental_usePluginId: () => "genui",
  experimental_copyToClipboard: copyToClipboard,
  useRpc: () => rpc,
  useSettings: () => useSyncExternalStore(settings.subscribe, settings.get),
  Markdown: ({ content }: { content: string }) => {
    markdown(content);
    return <p>{content}</p>;
  },
  experimental_WideBlock: ({ fit, children }: { fit: string; children: ReactNode }) => (
    <div data-wide-block={fit}>{children}</div>
  ),
  experimental_Icon: ({ name }: { name?: string }) => <span aria-hidden="true" data-icon={name} />,
  UrlLink: ({
    href,
    className,
    children,
  }: {
    href: string;
    className?: string;
    children: ReactNode;
  }) => (
    <a href={href} className={className}>
      {children}
    </a>
  ),
  experimental_useRpcQuery: ({ method, input }: { method: string; input: unknown }) => {
    const [data, setData] = useState<unknown>();
    const asked = JSON.stringify(input);
    useEffect(() => {
      void Promise.resolve(rpc.call(method, JSON.parse(asked))).then(setData);
    }, [method, asked]);
    return { data, error: null, isLoading: false, isFetching: false, refetch: async () => {} };
  },
  experimental_useRpcMutation: () => ({ mutate: async () => ({}) }),
  experimental_useRpcKeyedQuery: ({
    keys,
    enabled,
  }: {
    keys: readonly string[];
    enabled?: boolean;
  }) => ({
    data:
      enabled === false
        ? undefined
        : Object.fromEntries(
            keys.flatMap((key) =>
              key in sourceControl.rows ? [[key, sourceControl.rows[key]]] : [],
            ),
          ),
  }),
}));
vi.mock("./useSuperseded", () => ({ useSuperseded: () => false, useReplyIndex: () => null }));

let container: HTMLDivElement;
let root: Root;
const message = {
  id: "orbit:assistant:1",
  threadId: "orbit",
  turnId: "turn",
  projectId: "project",
};
const html = "<button onclick=\"this.textContent='Started'\">Start Orbit</button>";
const original = () => <pre>{html}</pre>;

function render(
  language: "ui" | "app",
  status: ExperimentalCodeFenceRendererProps["status"],
  code: string,
  id = message.id,
): void {
  act(() =>
    root.render(
      <SlotFence
        language={language}
        status={status}
        code={code}
        index={0}
        message={{ ...message, id }}
        Original={original}
      />,
    ),
  );
}

/** Structural cut points in streaming DSL source (before/at/after delimiters, instead of every character). */
function streamCutPoints(source: string, from: number, inclusiveEnd: boolean): number[] {
  const limit = inclusiveEnd ? source.length : source.length - 1;
  const cuts = new Set<number>([from, limit]);
  for (let i = from; i <= limit; i++) {
    const ch = source[i - 1];
    if (ch && /[{}[\](),:"]/.test(ch)) {
      if (i - 1 >= from) cuts.add(i - 1);
      cuts.add(i);
      if (i + 1 <= limit) cuts.add(i + 1);
    }
  }
  return [...cuts].sort((a, b) => a - b);
}

// Every mounted block can animate, including buttons in non-motion tests.
const animate = vi.fn(() => ({ cancel() {}, finished: Promise.resolve() }));
beforeEach(() => {
  animate.mockClear();
  Object.defineProperty(Element.prototype, "animate", { configurable: true, value: animate });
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
  Reflect.deleteProperty(Element.prototype, "animate");
  vi.unstubAllGlobals();
});

describe("SlotFence completion", () => {
  it("runs the app only after its fence closes, without restarting it on a repeated closed update", () => {
    render("app", "streaming", html);
    // While it streams, only the preview frame, which never runs the model's scripts.
    expect(container.querySelector('iframe[title="App"]')).toBeNull();
    expect(container.querySelector('iframe[title="App preview"]')?.getAttribute("sandbox")).toBe(
      "allow-scripts",
    );
    expect(within(container).getByRole("status").textContent).toContain("Building app");
    render("app", "closed", html);
    const frame = container.querySelector("iframe");
    expect(frame?.title).toBe("App");
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(within(container).queryByRole("status")).toBeNull();
    render("app", "closed", html);
    expect(container.querySelector("iframe")).toBe(frame);
  });
});

/** Render the block without an entrance. */
function renderedBlocks() {
  beforeEach(() => {
    settings.set({ animations: false });
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });
}

describe("Handoff", () => {
  renderedBlocks();

  it("counts only completed work and labels the running spinner", () => {
    render(
      "ui",
      "closed",
      `Handoff("Migrate components", status: "in_progress", tried: [
      {text: "Backup", status: "done"},
      {text: "Inputs", status: "in_progress"}
    ])`,
    );
    expect(within(container).getByRole("region", { name: "Handoff: In progress" })).toBeTruthy();
    expect(container.textContent).toContain("1 of 2 steps");
    const running = within(container).getByText("Inputs").closest("li")!;
    expect(running.querySelector('[data-icon="Spinner"]')).not.toBeNull();
    expect(within(running).getByText("In progress")).toBeTruthy();
  });
});

describe("Details around a reply's evidence", () => {
  renderedBlocks();
  const CHECK = 'Acceptance([{name: "Unit tests", status: "passed"}])';
  const fold = () => within(container).queryByRole("button", { name: "Proof" });

  it.each([
    ["checks", CHECK],
    ["changed files", 'Changes("94c05fa")'],
    ["pictures", 'Gallery(["a.png"]), Image("a.png"), Compare(["a.png", "b.png"])'],
    ["a video", 'Video("a.mp4")'],
    ["a handoff", 'Handoff("Fix it")'],
    ["checks still loading", 'Acceptance(Load("checks.json"))'],
    ["evidence in a row", `Row([Image("a.png"), Stack([${CHECK}])])`],
  ])("shows %s under a plain heading", (_, children) => {
    rpc.call.mockReturnValue(new Promise(() => {}));
    render("ui", "closed", `Card("Fixes", [Details("Proof", [${children}])])`);
    const heading = within(container).getByRole("heading", { name: "Proof" });
    expect(heading.closest("button")).toBeNull();
    expect(
      within(container).getByRole("region", { name: "Proof" }).childElementCount,
    ).toBeGreaterThan(0);
    expect(within(container).queryByRole("button", { name: "Proof" })).toBeNull();
  });

  it("keeps evidence on screen when prose streams in after it", () => {
    const start = `Card("Fixes", [Details("Proof", [`;
    render("ui", "streaming", start);
    // Neither a heading nor a fold until it is known which.
    expect(container.textContent).not.toContain("Proof");
    render("ui", "streaming", `${start}${CHECK},`);
    expect(within(container).getByRole("heading", { name: "Proof" })).toBeTruthy();
    expect(fold()).toBeNull();
    expect(container.textContent).toContain("Unit tests");
    render("ui", "closed", `${start}${CHECK}, Text("And a note")])])`);
    expect(fold()?.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("Unit tests");
  });
});

describe("long evidence lists", () => {
  renderedBlocks();
  const check = (index: number, extra = 'status: "passed"') => `{name: "Check ${index}", ${extra}}`;
  const rows = () =>
    [...container.querySelectorAll('ul[aria-label="Criteria"] > li')].map(
      (row) => /Check \d+/.exec(row.textContent!)![0],
    );
  const first = ["Check 1", "Check 2", "Check 3"];
  const list = (count: number, special: Record<number, string> = {}) =>
    Array.from({ length: count }, (_, at) => check(at + 1, special[at + 1])).join(", ");

  it("folds a check nobody ran, in a list or a matrix, and says so in the heading at every width", () => {
    const untested = { 8: 'status: "untested"' };
    render("ui", "closed", `Acceptance([${list(9, untested)}])`);
    expect(rows()).toEqual(first);
    expect(container.textContent).toContain("8 of 9 criteria proven1 not tested");

    const cells = Array.from(
      { length: 9 },
      (_, at) =>
        `{name: "Check ${at + 1}", cells: ["${at === 7 ? "untested" : "passed"}", "passed"]}`,
    ).join(", ");
    render(
      "ui",
      "closed",
      `Acceptance({columns: ["Chrome", "Safari"], criteria: [${cells}]})`,
      "matrix",
    );
    expect(rows()).toEqual(first);
    expect(container.querySelectorAll("tbody tr")).toHaveLength(3);
    expect(container.textContent).toContain("8 of 9 criteria proven1 not tested");

    // With three kinds of gap a phone shows the others as an icon and a number.
    render(
      "ui",
      "closed",
      `Acceptance([${list(9, { ...untested, 4: 'status: "failed"', 9: 'status: "blocked"' })}])`,
      "three",
    );
    expect(rows()).toEqual([...first, "Check 4", "Check 9"]);
    const narrow = (word: string) => within(container).getAllByText(word)[0].className;
    expect(narrow("failing")).toContain("sr-only");
    expect(narrow("not tested")).not.toContain("sr-only");
    expect(narrow("proven")).toContain("sr-only");
  });
});

describe("a half-written block", () => {
  renderedBlocks();

  it("shimmers for checks before the first is complete, and says so of a finished empty list", () => {
    const source = 'Acceptance([{name: "Unit tests", status: "passed"}])';
    for (const end of streamCutPoints(source, "Acceptance(".length, false)) {
      render("ui", "streaming", source.slice(0, end));
      const drawn = container.querySelector("section")?.textContent ?? "";
      expect(["", "Acceptance", "AcceptanceDone: 1 criterion provenUnit testsPassed"]).toContain(
        drawn,
      );
      if (drawn === "Acceptance") expect(container.querySelector(".animate-pulse")).not.toBeNull();
      expect(container.textContent).not.toContain("No criteri");
    }
    render("ui", "closed", "Acceptance([])");
    expect(container.textContent).toContain("No criteria yet.");
  });

  it("shows no status or button of a Handoff before it is known, then puts both in their place", () => {
    const start = 'Handoff("Add export",';
    render("ui", "streaming", start);
    expect(container.querySelector("section")!.getAttribute("aria-label")).toBe("Handoff");
    render(
      "ui",
      "streaming",
      `${start} status: "blocked", actions: [Button("Open it", OpenUrl("https://example.com"),`,
    );
    expect(container.querySelector("section")!.getAttribute("aria-label")).toBe("Handoff: Blocked");
    expect(container.querySelector("button")).toBeNull();
    render(
      "ui",
      "streaming",
      `${start} status: "blocked", actions: [Button("Open it", OpenUrl("https://example.com"), variant: "primary"), Button("Hold`,
    );
    expect([...container.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "Open it",
    ]);
    render("ui", "closed", `${start} actions: [Button("Open it")])`);
    expect(container.querySelector("section")!.getAttribute("aria-label")).toBe("Handoff: Done");
  });

  it("sums up what it needs from the user below the checks, once they are all in", () => {
    const start = 'Acceptance([{name: "Live match", status: "blocked", needs: "Restore billing"}, ';
    render("ui", "streaming", `${start}{name: "Build", status: "passed"},`);
    expect(container.textContent).not.toMatch(/Build.*Restore billing/);
    render("ui", "closed", `${start}{name: "Build", status: "passed"}])`);
    expect(container.textContent).toMatch(/Build.*Restore billing/);
  });
});

describe("a block that doesn't compile", () => {
  renderedBlocks();
  // A Decision option with too few scores; before the fix the compiling start of it rendered as a question.
  const DECISION = 'Decision("Which?", [{name: "A", scores: [4]}])';

  it("keeps the compiler's diagnostics behind Show details", () => {
    render("ui", "closed", DECISION, "details:assistant:1");
    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.querySelector("ul")).toBeNull();
    const toggle = [...alert.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === "Show details",
    )!;
    act(() => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(alert.querySelector("ul")?.textContent).toMatch(/^\d+:\d+ error: /);
    expect(toggle.getAttribute("aria-label")).toBe("Hide details");
    expect(toggle.title).toBeTruthy();
    expect(alert.querySelector("ul")?.textContent).toContain(toggle.title);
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

describe("the Animations setting", () => {
  it("marks a block and its placeholder still, and plays no entrance, while it is off", () => {
    settings.set({ animations: false });
    render("ui", "streaming", "$seats = (", "still:assistant:1");
    expect(
      container.querySelector('output, [role="status"]')?.getAttribute("data-genui-motion"),
    ).toBe("off");
    render("ui", "closed", 'Text("Hello")', "still:assistant:1");
    expect(container.querySelector('[data-genui-motion="off"]')?.textContent).toContain("Hello");
    expect(animate).not.toHaveBeenCalled();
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
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
  });
  afterEach(() => stop?.abort());
  const click = (init?: MouseEventInit) =>
    act(() => {
      container
        .querySelector("button")!
        .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
    });

  it("opens GitHub on a middle click without asking", async () => {
    sourceControl(true);
    render("ui", "closed", code, "pr-middle:assistant:1");
    act(() => {
      container
        .querySelector("button")!
        .dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    });
    await act(async () => undefined);
    expect(asks).toEqual([]);
    expect(openUrl).toHaveBeenCalledWith(PR);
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
