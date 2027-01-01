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
import {
  answerPullRequestReviewAvailability,
  takePullRequestReviews,
  type PullRequestReviewRequest,
} from "@bb-plugins/review-request";
import { styles } from "../../../../../packages/ui/src/styles";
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

  it("shows source instead of executing an app when a streaming reply ends without its closing fence", () => {
    render("app", "streaming", html);
    render("app", "unclosed", html);
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("pre")).not.toBeNull();
    expect(within(container).queryByRole("status")).toBeNull();
  });

  it.each(["closed", "unclosed"] as const)(
    "finalizes invalid UI diagnostics when the fence is %s",
    (status) => {
      render("ui", "streaming", "$seats = (");
      expect(container.querySelector('output, [role="status"]')).not.toBeNull();
      expect(container.querySelector('[role="alert"]')).toBeNull();
      render("ui", status, "$seats = (");
      expect(container.querySelector('output, [role="status"]')).toBeNull();
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
    },
  );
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

  it("says a finished request in one line, without naming the parts it doesn't have", () => {
    render("ui", "closed", 'Handoff("Rename the settings tab")');
    expect(within(container).getByRole("heading").textContent).toBe("Rename the settings tab");
    expect(within(container).getByRole("region").textContent).toBe(
      "DoneRename the settings tabDone",
    );
  });

  it("puts a primary link beside the title and keeps answers together under the question", () => {
    render(
      "ui",
      "closed",
      `Handoff("Add export", status: "blocked", questions: ["Ship it?"], actions: [
      Button("Open the preview", OpenUrl("https://example.com"), variant: "primary"), Button("Ship it"), Button("Hold it")
    ])`,
    );
    const groups = [...container.querySelectorAll("[data-button-group]")].map((group) =>
      [...group.querySelectorAll("button")].map((button) => button.textContent),
    );
    expect(groups).toEqual([["Open the preview"], ["Ship it", "Hold it"]]);
  });

  it("never splits a set of answers, whichever is primary", () => {
    render(
      "ui",
      "closed",
      'Handoff("Add export", actions: [Button("Ship it", variant: "primary"), Button("Hold it")])',
    );
    expect(container.querySelectorAll("[data-button-group]")).toHaveLength(1);
  });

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

  it.each([
    ["prose", 'Text("Long output")'],
    ["prose beside evidence", `Text("Long output"), ${CHECK}`],
  ])("still folds %s", (_, children) => {
    render("ui", "closed", `Card("Fixes", [Details("Notes", [${children}])])`);
    expect(
      within(container).getByRole("button", { name: "Notes" }).getAttribute("aria-expanded"),
    ).toBe("false");
    expect(container.textContent).not.toContain("Long output");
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

  it.each(["Row", "Stack", "Grid"])(
    "shows nothing around a %s that is still empty, then never a fold",
    (layout) => {
      const source = `Card("Fixes", [Details("Proof", [${layout}([Image("a.png")]), ${layout}([${CHECK}])])])`;
      rpc.call.mockReturnValue(new Promise(() => {}));
      let shown = false;
      for (const end of streamCutPoints(source, source.indexOf("Details"), false)) {
        render("ui", "streaming", source.slice(0, end));
        expect(fold()).toBeNull();
        const heading = within(container).queryByRole("heading", { name: "Proof" }) !== null;
        if (heading) expect(source.slice(0, end)).toContain("Image(");
        expect(heading || !shown).toBe(true);
        shown = heading;
      }
      expect(shown).toBe(true);
    },
  );

  it("glides a fold that streamed in, and leaves a plain heading alone", () => {
    const observed: Element[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(target: Element) {
          observed.push(target);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    const watched = (title: string) =>
      observed.some((box) => box.firstElementChild?.matches(title));
    render("ui", "streaming", 'Details("Proof", [');
    render("ui", "streaming", 'Details("Proof", [Text("Long output"),');
    expect(watched("button[aria-expanded]")).toBe(true);
    act(() => root.render(null));
    render("ui", "closed", 'Details("Proof", [Video("a.mp4")])');
    expect(within(container).getByRole("heading", { name: "Proof" })).toBeTruthy();
    expect(watched("h4")).toBe(false);
  });
});

describe("long evidence lists", () => {
  renderedBlocks();
  const check = (index: number, extra = 'status: "passed"') => `{name: "Check ${index}", ${extra}}`;
  const rows = () =>
    [...container.querySelectorAll('ul[aria-label="Criteria"] > li')].map(
      (row) => /Check \d+/.exec(row.textContent!)![0],
    );
  const press = (name: string) =>
    act(() => within(container).getByRole("button", { name }).click());
  const first = ["Check 1", "Check 2", "Check 3"];
  const list = (count: number, special: Record<number, string> = {}) =>
    Array.from({ length: count }, (_, at) => check(at + 1, special[at + 1])).join(", ");

  it("shows the first checks and every required failed or blocked one, opens in place and closes", () => {
    render(
      "ui",
      "closed",
      `Acceptance([${list(40, {
        9: 'status: "failed"',
        12: 'status: "blocked"',
        20: 'status: "untested"',
        25: 'status: "failed", required: false',
        30: 'status: "claimed"',
      })}])`,
    );
    const collapsed = [...first, "Check 9", "Check 12"];
    expect(rows()).toEqual(collapsed);
    const control = within(container).getByRole("button", { name: "Show all 40 checks" });
    const atRest = control.className;
    press("Show all 40 checks");
    // It looks the same open: the kit's ghost button would stay filled, like a stuck selection.
    expect(control.getAttribute("aria-expanded")).toBe("true");
    expect(control.className).toBe(atRest);
    expect(control.className.split(" ")).not.toContain(styles.ghost);
    // Opening only appends: what was on screen stays where it was.
    expect(rows().slice(0, collapsed.length)).toEqual(collapsed);
    expect(new Set(rows()).size).toBe(40);
    press("Show fewer");
    expect(rows()).toEqual(collapsed);
  });

  it("shows three checks whole, with no control, and folds a fourth", () => {
    render("ui", "closed", `Acceptance([${list(3)}])`);
    expect(rows()).toEqual(first);
    expect(container.textContent).not.toContain("Show all");
    render("ui", "closed", `Acceptance([${list(4)}])`, "four");
    expect(rows()).toEqual(first);
    press("Show all 4 checks");
    expect(rows()).toEqual([...first, "Check 4"]);
  });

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

  it("never takes a check away while the list streams in, at every token boundary", () => {
    const source = `Acceptance([${list(9, { 5: 'status: "failed", note: "Broke", required: false', 6: 'status: "untested"', 8: 'status: "failed", note: "Broke"' })}])`;
    let before: string[] = [];
    for (const end of streamCutPoints(source, source.indexOf("{"), true)) {
      render("ui", end === source.length ? "closed" : "streaming", source.slice(0, end));
      expect(rows().slice(0, before.length)).toEqual(before);
      before = rows();
    }
    expect(before).toEqual([...first, "Check 8"]);
  });

  it.each([
    ["list", (checks: string) => `Acceptance([${checks}`, "])"],
    [
      "matrix",
      (checks: string) =>
        `Acceptance({columns: ["Chrome"], criteria: [${checks.replace(/status: ("\w+")/g, "cells: [$1]")}`,
      "]})",
    ],
  ])(
    "offers Show all under a streaming %s only once all of it is in, so no later failure lands above a row",
    (_, open, close) => {
      const control = () => within(container).queryByRole("button", { name: /^Show/ });
      const checks = list(7, { 6: 'status: "failed"' });
      let before: string[] = [];
      for (const end of streamCutPoints(checks, checks.indexOf("}"), true)) {
        render("ui", "streaming", `Card("Fixes", [${open(checks.slice(0, end))}`);
        expect(control()).toBeNull();
        expect(rows().slice(0, before.length)).toEqual(before);
        before = rows();
      }
      expect(before).toEqual([...first, "Check 6"]);
      // The list is whole, though the card around it is still being written.
      render("ui", "streaming", `Card("Fixes", [${open(checks)}${close}, Text("And`);
      expect(rows()).toEqual(before);
      press("Show all 7 checks");
      expect(rows()).toEqual([...before, "Check 4", "Check 5", "Check 7"]);
      render("ui", "closed", `Card("Fixes", [${open(checks)}${close}, Text("And a note")])`);
      expect(rows()).toEqual([...before, "Check 4", "Check 5", "Check 7"]);
      press("Show fewer");
      expect(rows()).toEqual(before);
    },
  );

  it("waits for a half-written check instead of calling it untested, until the reply ends", () => {
    const start = `Acceptance([${check(1)}, `;
    render("ui", "streaming", `${start}{name: "Check 2",`);
    expect(rows()).toEqual(["Check 1"]);
    expect(container.textContent).not.toContain("Not done");
    render("ui", "closed", `${start}{name: "Check 2"}])`);
    expect(rows()).toEqual(["Check 1", "Check 2"]);
    expect(container.textContent).toContain("Not done");
  });

  const changes = (count: number) => {
    const files = Array.from({ length: count }, (_, at) => ({
      path: `src/file-${at}.ts`,
      previousPath: null,
      kind: "modified",
      untracked: false,
      diff: "text",
      additions: 1,
      deletions: 0,
    }));
    rpc.call.mockResolvedValue({
      ok: true,
      scope: { kind: "commit", sha: "267c06d", subject: null },
      files,
      totalFiles: count,
      filter: null,
      patches: [],
      livePatches: true,
      stored: false,
      takenAt: 0,
      listTruncated: false,
    });
  };
  const files = () => container.querySelectorAll('ul[aria-label="Changed files"] > li').length;

  it("shows three changed files whole, with no control", async () => {
    changes(3);
    render("ui", "closed", 'Changes("267c063")');
    await vi.waitFor(() => expect(files()).toBe(3));
    expect(container.textContent).not.toContain("Show all");
  });

  it.each([
    [4, "267c064"],
    [12, "267c06c"],
  ])(
    "shows three of %i changed files, opens in place, closes, and stays open when the reply is scrolled back to",
    async (count, sha) => {
      changes(count);
      render("ui", "closed", `Changes("${sha}")`);
      await vi.waitFor(() => expect(files()).toBe(3));
      press(`Show all ${count} files`);
      expect(files()).toBe(count);
      act(() => root.render(null));
      render("ui", "closed", `Changes("${sha}")`);
      await vi.waitFor(() => expect(files()).toBe(count));
      press("Show fewer");
      expect(files()).toBe(3);
    },
  );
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

describe("a half-written block", () => {
  renderedBlocks();

  it("shows no error for what has yet to arrive, and shows it once the reply ends without it", () => {
    render("ui", "streaming", 'Card("Fixes", [Gallery([');
    expect(container.textContent).toBe("Fixes");
    render("ui", "closed", 'Card("Fixes", [Gallery([])])');
    expect(container.textContent).toContain("Gallery needs images");
  });

  it("hides only what is half-written: a finished part keeps its error and its untested check while the rest streams", () => {
    const acceptance =
      'Acceptance([{name: "Unit tests", status: "passed", evidence: "a.test.ts"}, {name: "Safari"}])';
    render("ui", "streaming", `Card("Fixes", [Gallery([]), ${acceptance}, Text("Next`);
    expect(container.textContent).toContain("Gallery needs images");
    expect(container.textContent).toContain("Safari");
    expect(container.textContent).toContain("1 not tested");
  });

  it.each(["closed", "unclosed"] as const)(
    "shows an untested last check once the reply ends, its fence %s",
    (status) => {
      const half =
        'Acceptance([{name: "Unit tests", status: "passed", evidence: "a.test.ts"}, {name: "Safari"}';
      render("ui", "streaming", half);
      expect(container.textContent).not.toContain("Safari");
      render("ui", status, status === "closed" ? `${half}])` : half);
      expect(container.textContent).toContain("Safari");
      expect(container.textContent).toContain("1 not tested");
    },
  );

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

  it("keeps every finished step of a Handoff while the rest streams in", () => {
    const source = `Handoff("Add export", tried: [{text: "Plan"}, {text: "Build", status: "failed"}, {text: "Ship"}], actions: [Button("Open it", OpenUrl("https://example.com")), Button("Hold")])`;
    let before: string[] = [];
    for (const end of streamCutPoints(source, source.indexOf("tried"), true)) {
      render("ui", end === source.length ? "closed" : "streaming", source.slice(0, end));
      const steps = [...container.querySelectorAll('ul[aria-label="Steps"] > li')].map(
        (step) => step.textContent!,
      );
      expect(steps.slice(0, before.length)).toEqual(before);
      before = steps;
    }
    expect(before).toEqual(["DonePlan", "FailedBuild", "DoneShip"]);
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

  it("says so once its fence closes, instead of rendering the part that compiles", () => {
    render("ui", "closed", DECISION, "broken:assistant:1");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Decision");
    expect(container.querySelector('[role="radiogroup"]')).toBeNull();
  });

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
      orbit: {
        state: "change",
        key: "gh:1",
        branch: "b",
        pullRequest: {
          number: 7,
          title: "Fix",
          url: "https://github.com/acme/client/pull/7",
          state: "open",
        },
        line: "Checks failing",
        chips: [],
        tone: "error",
        sort: 0,
      },
    };
    render("ui", "closed", 'PullRequest(["acme/client#7", "acme/client#8"])', "pr:assistant:1");
    const items = [...container.querySelectorAll("li")].map((item) => item.textContent);
    expect(items).toEqual(["acme/client#7Open · Checks failing", "acme/client#8"]);
    sourceControl.rows = {};
  });
});

describe("the Animations setting", () => {
  // Each test is its own reply: a block mounted before in this page doesn't replay its entrance (LiveUi's MOUNTED).
  it("plays a block's entrance while it is on", () => {
    render("ui", "closed", 'Text("Hello")', "moving:assistant:1");
    expect(container.querySelector("[data-genui-motion]")).toBeNull();
    expect(animate).toHaveBeenCalled();
  });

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
    copyToClipboard.mockImplementationOnce(
      () => new Promise((done) => setTimeout(() => done(true), 5)),
    );
    render(
      "ui",
      "closed",
      `Button("Copy and review", [Copy("x"), OpenUrl("${PR}")])`,
      "pr-awaited:assistant:1",
    );
    click({ ctrlKey: true });
    await act(async () => new Promise((done) => setTimeout(done, 20)));
    expect(asks).toEqual([]);
    expect(openUrl).toHaveBeenCalledWith(PR);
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

  it("names the link, with the web link glyph, while Review is not available beside the thread", () => {
    render("ui", "closed", code, "pr-unknown:assistant:1");
    const button = container.querySelector("button")!;
    expect(button.querySelector('[data-icon="ExternalLink"]')).not.toBeNull();
    expect(button.querySelector('[data-icon="GitPullRequest"]')).toBeNull();
  });

  it("names the link for a pull request Source Control says it cannot show, while another opens in Review", () => {
    const OTHER = "https://github.com/acme/api/pull/13";
    answerPullRequestReviewAvailability(
      (threadId, url) => threadId === "orbit" && url !== PR,
      (stop = new AbortController()).signal,
    );
    render(
      "ui",
      "closed",
      `Stack([Button("Missed", OpenUrl("${PR}")), Button("Fine", OpenUrl("${OTHER}"))])`,
      "pr-missed:assistant:1",
    );
    const [missed, fine] = [...container.querySelectorAll("button")];
    expect(missed!.querySelector('[data-icon="ExternalLink"]')).not.toBeNull();
    expect(missed!.querySelector('[data-icon="GitPullRequest"]')).toBeNull();
    expect(fine!.querySelector('[data-icon="GitPullRequest"]')).not.toBeNull();
  });

  it("reads a link as its parsed address, so an upper-case host still opens in Review", () => {
    answerPullRequestReviewAvailability(
      (threadId, url) => threadId === "orbit" && url === PR,
      (stop = new AbortController()).signal,
    );
    render(
      "ui",
      "closed",
      `Button("Review it", OpenUrl("HTTPS://GITHUB.COM/acme/api/pull/12"))`,
      "pr-upper:assistant:1",
    );
    expect(container.querySelector('button [data-icon="GitPullRequest"]')).not.toBeNull();
  });

  it("asks about Review only from controls that hold a link to a pull request", () => {
    let probes = 0;
    const changed = answerPullRequestReviewAvailability(
      () => (probes++, true),
      (stop = new AbortController()).signal,
    );
    render(
      "ui",
      "closed",
      `List([{title: "a"}, {title: "b"}, {title: "c", action: OpenUrl("https://example.com")}])`,
      "pr-rows:assistant:1",
    );
    act(() => changed());
    expect(probes).toBe(0);
    render("ui", "closed", code, "pr-asks:assistant:1");
    expect(probes).toBeGreaterThan(0);
  });

  it("shows the pull request glyph, not the web link glyph, once Source Control says Review is available", () => {
    let available = false;
    const changed = answerPullRequestReviewAvailability(
      (threadId) => available && threadId === "orbit",
      (stop = new AbortController()).signal,
    );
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
