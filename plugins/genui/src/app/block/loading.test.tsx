// @vitest-environment jsdom
// What each block shows before BB has answered, and when an answer fails.
import type { ReactNode } from "react";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { EnvironmentDetail, EnvironmentInfo } from "../../core/components/manage/environments";
import { threadTag } from "../../core/components/project/sourceControl";
import { GalleryFooter } from "./FrameFooter";
import { rememberHeight } from "./reservedHeight";
import { SlotFence } from "../reply/SlotFence";
import { loadComponents } from "../../../test/chunks";

beforeAll(loadComponents);

/** The elements on screen now, called back at once and again by `rowsReappear`. */
const observers = new Set<{ appear(on: boolean): void }>();
beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      private readonly seen = new Set<Element>();
      constructor(private readonly notify: IntersectionObserverCallback) {
        observers.add(this);
      }
      observe(target: Element) {
        this.seen.add(target);
        queueMicrotask(() => this.appear(true));
      }
      unobserve(target: Element) {
        this.seen.delete(target);
      }
      disconnect() {
        this.seen.clear();
        observers.delete(this);
      }
      appear(on: boolean) {
        const entries = [...this.seen].map((target) => ({ target, isIntersecting: on }));
        if (entries.length > 0)
          act(() =>
            this.notify(
              entries as unknown as IntersectionObserverEntry[],
              this as unknown as IntersectionObserver,
            ),
          );
      }
    },
  );
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    value: () => ({ cancel() {}, finished: Promise.resolve() }),
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  observers.clear();
});

/** Unmounts every block, as leaving the thread does. */
function cleanup() {
  for (const slot of mounted.splice(0)) slot.lifecycle.unmount();
}
const mounted: { readonly lifecycle: { unmount(): void } }[] = [];

const held = () => new Promise<never>(() => {});
let blocks = 0;
type Options = Record<string, unknown>;

/** A block as a reply of its own thread holds it; `answered` null keeps the thread's outline unread. */
function block(
  code: string,
  {
    language = "ui",
    status = "closed",
    answered = false,
    thread = `thr_${++blocks}`,
    ...options
  }: Options & {
    answered?: boolean | null;
    language?: string;
    status?: string;
    thread?: string;
  } = {},
) {
  const id = `${thread}:1`;
  const item = (key: string, role: string, messageSeq: number) => ({
    id: key,
    role,
    messageSeq,
    preview: "",
    attachmentSummary: null,
  });
  let read!: (later: boolean) => void;
  const outline = new Promise((resolve) => {
    read = (later) =>
      resolve({
        items: [item(id, "assistant", 1), ...(later ? [item("later", "user", 2)] : [])],
        maxSeq: 2,
      });
  });
  if (answered !== null) read(answered);
  const props = (now: string, text: string) => ({
    language,
    status: now,
    code: text,
    index: 0,
    message: { id, threadId: thread, turnId: "turn", projectId: "proj" },
    Original: () => <pre>{text}</pre>,
  });
  const handlers = { ...(options.rpc as Record<string, (input: never) => unknown>) };
  const slot: ReturnType<typeof renderSlot> = renderSlot(
    { component: SlotFence as never },
    props(status, code) as never,
    {
      pluginId: "genui",
      ...options,
      rpc: Object.fromEntries(
        Object.keys(handlers).map((name) => [name, (input: never) => handlers[name]!(input)]),
      ),
      sdk: { subscribe: () => () => {}, threads: { conversationOutline: () => outline } },
    } as never,
  );
  mounted.push(slot);
  return {
    ...slot,
    thread,
    readOutline: (later: boolean) => act(async () => read(later)),
    rerender: (now: string, text: string) =>
      slot.lifecycle.rerender(<Fence {...(props(now, text) as object)} />),
    /** Scrolled out of bb's timeline, and back, when `rpc` answers its reads. */
    leave: () => slot.lifecycle.rerender(<></>),
    back(rpc: typeof handlers = {}) {
      Object.assign(handlers, rpc);
      slot.lifecycle.rerender(<Fence {...(props(status, code) as object)} />);
    },
  };
}
const Fence = SlotFence as unknown as (props: object) => ReactNode;
const shimmer = (container: Element) => container.querySelector(".animate-pulse");
const waits = (container: Element, label: string | RegExp) => {
  const found = [...container.querySelectorAll('output, [role="status"]')].find((element) =>
    typeof label === "string"
      ? element.getAttribute("aria-label") === label
      : label.test(element.getAttribute("aria-label") ?? ""),
  );
  return found ?? null;
};

describe("a block that is still being written", () => {
  it.each([
    ["Findings([", "Findings([])", "No findings"],
    ["Findings(found)\nfound = [", "Findings(found)\nfound = []", "No findings"],
    ["Tests([", "Tests([])", "No tests ran."],
    [
      'Chart(type: "bar", labels: ["Mon"], series: [',
      'Chart(type: "bar", labels: ["Mon"], series: [])',
      "No data",
    ],
    ["Plan([", "Plan([])", "No steps in this plan yet."],
    [
      'Decision(criteria: ["Cost"], options: [',
      'Decision([], ["Cost"])',
      "No options to compare yet.",
    ],
    ["Estimate([", "Estimate([])", "No tasks to estimate yet."],
    ["Roadmap([", "Roadmap([])", "No roadmap items."],
    ["Status([", "Status([])", "Nothing to report."],
    ["Flashcards([", "Flashcards([])", "No cards"],
    ["Quiz([", "Quiz([])", "No questions"],
    ["Compare([", "Compare([])", "No images to compare"],
    ["Waterfall([", "Waterfall([])", "No timings to show"],
    ["CalendarHeatmap([", "CalendarHeatmap([])", "No data"],
  ])("shimmers for %s and says so of a finished %s", (half, whole, claim) => {
    const { container, rerender } = block(half, { status: "streaming" });
    expect(container.textContent).not.toContain(claim);
    expect(shimmer(container)).not.toBeNull();
    rerender("closed", whole);
    expect(container.textContent).toContain(claim);
    expect(shimmer(container)).toBeNull();
  });
});

describe("files", () => {
  it("wait for the file a state starts from, instead of calling it wrong", async () => {
    let answer!: (value: unknown) => void;
    const { container } = block('$rows = Load("todo.json")\nChecklist($done, $rows)\n$done = []', {
      rpc: { load_data: () => new Promise((resolve) => (answer = resolve)) },
    });
    expect(container.textContent).not.toContain("needs a list");
    expect(shimmer(container)).not.toBeNull();
    await act(async () => answer({ ok: true, value: ["Write", "Test"] }));
    await waitFor(() => expect(container.textContent).toContain("Write"));
  });

  it("wait for a checkout BB is still creating, and then load by themselves", async () => {
    vi.useFakeTimers();
    let ready = false;
    const load_data = vi.fn(() =>
      ready
        ? { ok: true, value: [{ name: "a", value: 1 }] }
        : { ok: false, pending: true, error: "BB is still setting up this thread's checkout" },
    );
    const { container } = block('Table(["name"], Load("rows.json"))', { rpc: { load_data } });
    await act(async () => void (await vi.advanceTimersByTimeAsync(100)));
    expect(load_data).toHaveBeenCalled();
    expect(container.textContent).not.toContain("still setting up");
    expect(shimmer(container)).not.toBeNull();
    ready = true;
    await act(async () => void (await vi.advanceTimersByTimeAsync(8_000)));
    expect(container.querySelector("table")).not.toBeNull();
  }, 12_000);
});

describe("a question in a thread BB hasn't read yet", () => {
  it.each([
    ["buttons", 'Row([Button("Ship it"), Button("Hold")])', "Ship it"],
    ["a form", '$name = "Ann"\nForm([Input($name, label: "Name")])', "Name"],
    ["a plan", 'Plan([{title: "Write"}, {title: "Test"}])', "Approve"],
    [
      "a decision",
      'Decision([{name: "A", scores: [1]}, {name: "B", scores: [2]}], ["Cost"])',
      "Go with B",
    ],
    ["a list", 'List([{title: "Ship it", action: Send("ship")}])', "Ship it"],
    ["follow-ups", 'FollowUps(["Ship it?", "Wait?"])', "Ship it?"],
  ])("can't be answered through %s until it is known to be open", async (_name, code, control) => {
    const { container, readOutline } = block(code, { answered: null });
    const buttons = () =>
      [...container.querySelectorAll("button, input")].filter((element) =>
        (element.textContent || element.closest("label, fieldset")?.textContent || "").includes(
          control,
        ),
      );
    expect(buttons().length).toBeGreaterThan(0);
    for (const button of buttons()) expect(button.closest("[inert]")).not.toBeNull();
    await readOutline(false);
    expect(buttons().length).toBeGreaterThan(0);
    for (const button of buttons()) expect(button.closest("[inert]")).toBeNull();
  });
});

const VIEW = {
  ok: true,
  scope: { kind: "uncommitted", branch: "wt", unborn: false },
  totalFiles: 1,
  filter: null,
  listTruncated: false,
  patches: [],
  livePatches: true,
  takenAt: Date.now(),
  stored: false,
  files: [
    {
      path: "src/a.ts",
      previousPath: null,
      kind: "modified",
      untracked: false,
      additions: 1,
      deletions: 0,
      diff: "text",
    },
  ],
};

describe("Changes, Commits, Threads and Plugins", () => {
  it.each([
    ["Changes()", "project_changes", "Loading changes", 3, "h-8"],
    ["Commits()", "project_commits", "Loading commits", 3, "h-9"],
    [
      'Threads(["thr_a", "thr_b", "thr_c", "thr_d", "thr_e"])',
      "project_threads",
      "Loading threads",
      5,
      "h-14",
    ],
    [
      `Plugins([${[1, 2, 3, 4, 5, 6].map((id) => `{id: "p${id}", action: "reloaded"}`).join(", ")}])`,
      "project_plugins",
      "Loading plugins",
      6,
      "h-14",
    ],
  ])(
    "%s holds the space of its header and of the rows it expects",
    (code, method, label, rows, height) => {
      const { container } = block(code, { rpc: { [method]: held } });
      expect(container.querySelector("header .animate-pulse")).not.toBeNull();
      // Every row as tall as the panel's own rows, not some row of some height.
      const placeholders = [...waits(container, label)!.children].map(
        (row) => row.firstElementChild!,
      );
      expect(placeholders).toHaveLength(rows);
      for (const row of placeholders) {
        expect([...row.classList]).toContain(height);
        expect(shimmer(row)).not.toBeNull();
      }
    },
  );

  it("waits for a checkout BB is still creating, and then shows its files by itself", async () => {
    vi.useFakeTimers();
    let ready = false;
    const { container } = block("Changes()", {
      rpc: {
        project_changes: () =>
          ready
            ? VIEW
            : {
                ok: false,
                reason: "pending",
                message: "BB is still setting up this thread's checkout",
              },
      },
    });
    await pass(100);
    expect(container.textContent).toContain("Setting up the checkout…");
    expect(waits(container, "Loading changes")).not.toBeNull();
    ready = true;
    await pass(8_000);
    expect(container.textContent).toContain("a.ts");
    expect(container.textContent).not.toContain("Setting up");
  }, 12_000);

  it("reads again without showing the old failure when the reply is scrolled back to", async () => {
    const { container, findByText, leave, back } = block("Commits()", {
      rpc: {
        project_commits: () => ({ ok: false, reason: "unavailable", message: "m1 is offline" }),
      },
    });
    await findByText("m1 is offline");
    leave();
    back({ project_commits: held });
    expect(container.textContent).not.toContain("offline");
    expect(waits(container, "Loading commits")).not.toBeNull();
  });

  /** Moves fake time on, with what it sets off. */
  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const SETTING_UP = { ok: false, reason: "pending", message: "BB is still setting up" };

  it("a pending remount read cannot replace the result of Refresh", async () => {
    const { container, findByText, getByRole, leave, back } = block("Changes()", {
      rpc: { project_changes: () => VIEW },
    });
    await findByText("a.ts");
    leave();
    let finish!: (result: typeof VIEW) => void;
    let kept: unknown = new Promise<typeof VIEW>((resolve) => (finish = resolve));
    // As the server does: a refresh replaces what later reads are answered from.
    const project_changes = vi.fn(({ refresh }: { refresh: boolean }) => {
      if (refresh) kept = { ...VIEW, files: [{ ...VIEW.files[0], path: "src/new.ts" }] };
      return kept;
    });
    back({ project_changes });
    await waitFor(() => expect(project_changes).toHaveBeenCalledTimes(1));
    fireEvent.click(getByRole("button", { name: "Refresh" }));
    await findByText("new.ts");
    await act(async () => finish(VIEW));
    expect(container.textContent).toContain("new.ts");
    expect(container.textContent).not.toContain("a.ts");
  });

  it("says so when a read fails while the checkout is set up, and asks no more until Retry", async () => {
    vi.useFakeTimers();
    let answer = (): unknown => SETTING_UP;
    const project_changes = vi.fn(() => answer());
    const { container, getByRole } = block("Changes()", { rpc: { project_changes } });
    await pass(100);
    expect(container.textContent).toContain("Setting up the checkout…");
    answer = () => {
      throw new Error("m1 is offline");
    };
    await pass(8_000);
    expect(container.textContent).toContain("m1 is offline");
    expect(container.textContent).not.toContain("Setting up");
    expect(shimmer(container)).toBeNull();
    const asked = project_changes.mock.calls.length;
    await pass(60_000);
    expect(project_changes).toHaveBeenCalledTimes(asked);
    answer = held;
    fireEvent.click(getByRole("button", { name: "Retry" }));
    await pass(10);
    expect(container.textContent).not.toContain("offline");
    expect(waits(container, "Loading changes")).not.toBeNull();
  });
});

describe("Environments", () => {
  const THREAD = {
    id: "thr_e1",
    title: "Work",
    status: "idle",
    subthread: false,
    archived: false,
    needsInput: false,
    updatedAt: 1,
  };
  const environment = (life: string): EnvironmentInfo =>
    ({
      id: "env_1",
      name: null,
      kind: "worktree",
      provider: null,
      path: "/w",
      branch: "feat",
      defaultBranch: "main",
      base: "main",
      git: true,
      life,
      current: false,
      threads: [THREAD],
      threadCounts: { total: 1, live: 1, running: 0, needsInput: 0 },
      activeAt: 1,
      updatedAt: 1,
      detail: null,
    }) as unknown as EnvironmentInfo;
  const PULL = {
    ok: true,
    pullRequest: { number: 7, title: "Fix", url: "https://github.com/a/b/pull/7", state: "open" },
    line: "Checks passing",
    tone: "success",
    forge: { state: "read", at: 1 },
  } as const;
  const detail = (pull: unknown): EnvironmentDetail =>
    ({
      ok: true,
      id: "env_1",
      threadIds: ["thr_e1"],
      fetchedAt: 1,
      pull,
      checkout: {
        ok: true,
        branch: "feat",
        checkout: "branch",
        head: "abc",
        defaultBranch: "main",
        base: "main",
        onBase: false,
        ahead: 1,
        behind: 0,
        uncommitted: { files: 0, additions: 0, deletions: 0, complete: true },
      },
    }) as EnvironmentDetail;
  const card = (
    rpc: Options,
    {
      life = "ready",
      thread,
      code = "Environments()",
    }: { life?: string; thread?: string; code?: string } = {},
  ) =>
    block(code, {
      ...(thread === undefined ? {} : { thread }),
      rpc: {
        project_environments: () => ({
          ok: true,
          environments: [environment(life)],
          threadsTruncated: false,
          fetchedAt: Date.now(),
        }),
        ...rpc,
      },
    });

  /** Moves fake time on. React renders as each part ends: the list, its rows, then what they read. */
  const pass = async (ms: number) => {
    const steps =
      ms > 4_000 ? [1, 1, 1, 1, 1_000, 2_000, ms - 3_004] : [1, 1, 1, 1, Math.max(0, ms - 4)];
    for (const part of steps) await act(async () => void (await vi.advanceTimersByTimeAsync(part)));
  };

  it("shows the pull request a thread's row names when another thread's can't be read", async () => {
    const pending = { ok: false, message: "Not read yet" };
    const { findByText } = card(
      {
        project_environment: () => ({ ...detail(pending), threadIds: ["thr_e1", "thr_e2"] }),
        statusForThread: ({ keys }: { keys: string[] }) => {
          if (keys.includes("thr_e2")) throw new Error("no gh");
          return {
            thr_e1: { state: "change", key: "gh:1", branch: "feat", chips: [], sort: 3, ...PULL },
          };
        },
      },
      { code: 'Card("Work", [PullRequest(), Environments()])', thread: "thr_e1" },
    );
    await findByText("#7", {}, { timeout: 8000 });
  }, 12_000);

  /** Two threads on one branch: the first has no pull request, `peer` answers for the second. */
  const pair = (first: string, peer: (ask: number) => unknown, code = "Environments()") => {
    let asks = 0;
    const second = `${first}_peer`;
    const slot = card(
      {
        project_environment: () => ({
          ...detail({ ...PULL, pullRequest: null }),
          threadIds: [first, second],
        }),
        statusForThread: ({ keys }: { keys: string[] }) => ({
          ...(keys.includes(first) ? { [first]: NO_PULL } : {}),
          ...(keys.includes(second) ? { [second]: peer(++asks) } : {}),
        }),
      },
      { code },
    );
    return {
      ...slot,
      readAgain: () => slot.experimental_invalidateRpc([threadTag(second)], "source-control"),
    };
  };
  const READING = "Reading the pull request";

  it.each([
    ["isn't read yet", { state: "pending" }],
    ["waits for GitHub", () => ({ ...NO_PULL, forge: { state: "unread" } })],
    ["has no branch yet", () => ({ ...NO_PULL, branch: null, forge: { state: "unsupported" } })],
  ])("waits while another thread on the branch %s, then says what it says", async (what, row) => {
    vi.useFakeTimers();
    const early = typeof row === "function" ? row() : row;
    const { container, readAgain } = pair(`thr_wait_${what.length}`, (ask) =>
      ask === 1 ? early : NO_PULL,
    );
    await pass(200);
    expect(waits(container, READING)).not.toBeNull();
    expect(container.textContent).not.toMatch(/no PR|PR unknown/);
    await readAgain();
    await pass(200);
    expect(waits(container, READING)).toBeNull();
    expect(container.textContent).toContain("no PR");
  });

  const NO_PULL = {
    state: "change",
    key: "gh:1",
    branch: "feat",
    chips: [],
    sort: 3,
    ...PULL,
    pullRequest: null,
  };

  /**
   * One row, on thread A until `move` has Refresh put others there. `drawn` is
   * all that was on the page meanwhile, frame by frame.
   */
  const moving = (
    test: string,
    rows: (key: string) => unknown,
    options: { pull?: unknown; rpc?: Options } = {},
  ) => {
    vi.useFakeTimers();
    const [a, b] = [`thr_${test}_a`, `thr_${test}_b`];
    let threadIds = [a];
    const slot = card({
      project_environment: () => ({
        ...detail(options.pull ?? { ok: false, message: "Not read yet" }),
        threadIds,
      }),
      statusForThread: async ({ keys }: { keys: string[] }) =>
        Object.fromEntries(await Promise.all(keys.map(async (key) => [key, await rows(key)]))),
      ...options.rpc,
    });
    const move = async (to: string[]) => {
      const drawn: string[] = [];
      const watch = new MutationObserver((records) => {
        for (const { addedNodes } of records)
          for (const node of addedNodes)
            drawn.push(node instanceof Element ? node.outerHTML : (node.textContent ?? ""));
      });
      watch.observe(slot.container, { childList: true, subtree: true });
      threadIds = to;
      fireEvent.click(slot.getByRole("button", { name: "Refresh" }));
      await pass(200);
      watch.disconnect();
      return drawn.join("\n");
    };
    const unknown = () => slot.queryByRole("button", { name: "PR unknown: retry" });
    return { ...slot, a, b, move, unknown };
  };

  it("isn't told of a Retry that ends after another thread took the place", async () => {
    let fail!: (cause: Error) => void;
    const { container, b, move, unknown } = moving("late", () => ({ state: "pending" }), {
      rpc: { refreshThread: () => new Promise((_, reject) => (fail = reject)) },
    });
    await pass(200);
    await pass(16_000);
    fireEvent.click(unknown()!);
    await pass(200);
    await move([b]);
    await act(async () => fail(new Error("no gh")));
    await pass(200);
    expect(waits(container, READING)).not.toBeNull();
    expect(unknown()).toBeNull();
  });

  /**
   * Two rows. The first is on the block's own thread, whose row (`own`) is in
   * before the environments are, and on another thread, which `other` answers.
   */
  const two = (
    thread: string,
    own: object,
    other: () => unknown,
    second: Partial<EnvironmentDetail>,
  ) => {
    let answered!: () => void;
    const ownIsIn = new Promise<void>((resolve) => (answered = resolve));
    return card(
      {
        project_environments: async () => {
          await ownIsIn;
          return {
            ok: true,
            environments: [environment("ready"), { ...environment("ready"), id: "env_2" }],
            threadsTruncated: false,
            fetchedAt: Date.now(),
          };
        },
        project_environment: ({ environmentId }: { environmentId: string }) => ({
          ...detail({ ok: false, message: "Not read yet" }),
          threadIds: [thread, "thr_other"],
          ...(environmentId === "env_2" ? { id: "env_2", ...second } : {}),
        }),
        statusForThread: ({ keys }: { keys: string[] }) => {
          if (keys.includes("thr_other")) return other();
          setTimeout(answered, 20);
          return { [thread]: own };
        },
      },
      { code: 'Card("Work", [PullRequest(), Environments()])', thread },
    );
  };

  it("keeps the other rows as they are while one row's Retry runs", async () => {
    vi.useFakeTimers();
    let answer = (): unknown => {
      throw new Error("no gh");
    };
    const { container, getByRole } = two("thr_two_b", { state: "none" }, () => answer(), {
      threadIds: [],
      pull: { ok: false, message: "No thread on this environment" },
    });
    // The second row has no thread to ask about, so it has nothing to retry.
    await pass(8_000);
    const retry = getByRole("button", { name: "PR unknown: retry" });
    expect(container.textContent!.match(/PR unknown/g)).toHaveLength(2);
    answer = held;
    fireEvent.click(retry);
    await pass(200);
    expect(waits(container, "Reading the pull request")).not.toBeNull();
    expect(container.textContent!.match(/PR unknown/g)).toHaveLength(1);
  }, 12_000);

  it("reads a row again whose git status failed, without showing that failure", async () => {
    const offline = () => ({
      ...detail(null),
      checkout: { ok: false, reason: "unavailable", message: "m1 is offline", path: null },
    });
    const { container, findByText, leave, back } = card({ project_environment: offline });
    await findByText("m1 is offline");
    leave();
    const project_environment = vi.fn(held);
    back({ project_environment });
    await waitFor(() => expect(project_environment).toHaveBeenCalled());
    expect(container.textContent).not.toContain("offline");
    expect(waits(container, "Reading git status")).not.toBeNull();
  });
});

describe("a report's paths before the checkout is known", () => {
  const loading = (thread: string) => ({
    thread,
    threads: { [thread]: { status: "loading", thread: null } },
  });
  const known = (thread: string) => ({
    thread,
    threads: {
      [thread]: {
        status: "ready",
        thread: { id: thread, environmentId: "env_1", workEnvironmentIds: [] },
      },
    },
    environments: {
      env_1: { status: "ready", environment: { id: "env_1", status: "ready", path: "/work/repo" } },
    },
  });
  it.each([
    [
      "Findings",
      'Findings([{severity: "high", title: "Off by one", file: "/work/repo/src/a.ts", line: 3}])',
      "src/a.ts",
    ],
    [
      "Tests",
      'Tests([{name: "adds", status: "failed", file: "/work/repo/src/a.test.ts", message: "no"}])',
      "src/a.test.ts",
    ],
  ])("shimmer in %s instead of being cut short", async (name, code, path) => {
    const { container } = block(code, loading(`thr_paths_${name}`));
    expect(container.textContent).not.toMatch(/a\.(test\.)?ts/);
    expect(waits(container, /^Loading the path of/)).not.toBeNull();
    cleanup();
    const ready = block(code, known(`thr_known_${name}`));
    await waitFor(() => expect(ready.container.textContent).toContain(path));
  });

  it("shimmer in Acceptance's evidence", () => {
    const { container, getByText } = block(
      'Acceptance([{name: "Gate", status: "passed", evidence: {path: "/work/repo/out/gate.json"}}])',
      loading("thr_paths_acceptance"),
    );
    fireEvent.click(getByText("Gate"));
    expect(container.textContent).not.toContain("/work/repo/out/gate.json");
    expect(waits(container, /^Loading the path of/)).not.toBeNull();
  });
});

describe("a retired PullRequest", () => {
  const ROW = {
    state: "change",
    key: "gh:1",
    branch: "b",
    pullRequest: {
      number: 7,
      title: "Fix",
      url: "https://github.com/acme/app/pull/7",
      state: "open",
    },
    line: "Checks passing",
    chips: [],
    tone: "success",
    sort: 3,
  };

  it.each(["PullRequest()", 'PullRequest(["acme/app#7"])'])(
    "says %s couldn't be read when the read after a pending row fails, and retries",
    async (code) => {
      vi.useFakeTimers();
      let answer = (): unknown => ({ state: "pending" });
      const slot = block(code, {
        rpc: {
          statusForThread: ({ keys }: { keys: string[] }) => ({ [keys[0]!]: answer() }),
        },
      });
      const { container, getByRole } = slot;
      const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
      await pass(200);
      expect(shimmer(container)).not.toBeNull();
      answer = () => {
        throw new Error("no gh");
      };
      await slot.experimental_invalidateRpc([threadTag(slot.thread)], "source-control");
      await pass(8_000);
      expect(shimmer(container)).toBeNull();
      expect(container.textContent).toContain("Couldn't read the pull request's state");
      answer = () => ROW;
      fireEvent.click(getByRole("button", { name: "Retry" }));
      await pass(200);
      expect(container.textContent).toContain("Checks passing");
      expect(container.textContent).not.toContain("Couldn't read");
    },
  );
});

describe("Retry of a pull request", () => {
  const NO_PULL = {
    state: "change",
    key: "gh:1",
    branch: "feat",
    pullRequest: null,
    line: "Unpushed",
    chips: [],
    tone: "neutral",
    sort: 3,
    forge: { state: "read", at: 1 },
  };
  const ENVIRONMENT = {
    id: "env_1",
    name: null,
    kind: "worktree",
    provider: null,
    path: "/w",
    branch: "feat",
    defaultBranch: "main",
    base: "main",
    git: true,
    life: "ready",
    current: false,
    threads: [],
    threadCounts: { total: 1, live: 1, running: 0, needsInput: 0 },
    activeAt: 1,
    updatedAt: 1,
    detail: null,
  };
  const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

  describe.each([
    ["Environments", "Environments()", /PR unknown: retry/, "Reading the pull request"],
    ["PullRequest", "PullRequest()", /^Retry$/, "Loading the pull request"],
  ])("in %s", (name, code, button, label) => {
    /** The block's thread is stuck; in Environments another one on its branch has answered. */
    const stuck = async (test: string, refresh?: (input: unknown) => unknown) => {
      vi.useFakeTimers();
      const thread = `thr_retry_${name}_${test}`;
      const other = `${thread}_other`;
      const rows: Record<string, unknown> = { [thread]: { state: "pending" }, [other]: NO_PULL };
      const asked: unknown[] = [];
      const slot = block(code, {
        thread,
        rpc: {
          project_environments: () => ({
            ok: true,
            environments: [ENVIRONMENT],
            threadsTruncated: false,
            fetchedAt: Date.now(),
          }),
          project_environment: () => ({
            ok: true,
            id: "env_1",
            threadIds: [other, thread],
            fetchedAt: 1,
            pull: { ok: false, message: "Not read yet" },
            checkout: {
              ok: true,
              branch: "feat",
              checkout: "branch",
              head: "abc",
              defaultBranch: "main",
              base: "main",
              onBase: false,
              ahead: 1,
              behind: 0,
              uncommitted: { files: 0, additions: 0, deletions: 0, complete: true },
            },
          }),
          statusForThread: ({ keys }: { keys: string[] }) =>
            Object.fromEntries(keys.map((key) => [key, rows[key]])),
          ...(refresh === undefined
            ? {}
            : {
                refreshThread: (input: unknown) => {
                  asked.push(input);
                  return refresh(input);
                },
              }),
        },
      });
      await pass(200);
      await pass(16_000);
      const retry = () => slot.queryByRole("button", { name: button });
      const press = async () => {
        fireEvent.click(retry()!);
        await pass(200);
      };
      await press();
      return {
        ...slot,
        thread,
        rows,
        asked,
        retry,
        press,
        waiting: () => waits(slot.container, label),
      };
    };

    it("says at once that a row is still no answer after the call", async () => {
      const { retry, waiting } = await stuck("stays", () => ({ ok: true }));
      expect(waiting()).toBeNull();
      expect(retry()).not.toBeNull();
    });
  });
});

describe("an app that uses a library", () => {
  const APP = "<!-- genui: chart --><p>Hi</p>";
  it("shimmers at the height it last had until the library is in, connected or not", async () => {
    const thread = "thr_library";
    rememberHeight(`bb.genui.state:${thread}:1#app#0`, 600, 480);
    const { container } = block(APP, {
      thread,
      language: "app",
      realtimeConnectionState: "connecting",
      rpc: { app_library: held },
    });
    expect(container.textContent).not.toContain("Waiting for the server");
    const placeholder = waits(container, "Loading app libraries") as HTMLElement;
    expect(placeholder.style.height).toBe("480px");
  });
});

/** Holds one answer back until the test gives it. */
function later<T>() {
  let answer!: (value: T) => void;
  const read = new Promise<T>((resolve) => (answer = resolve));
  return { read: () => read, answer: (value: T) => act(async () => answer(value)) };
}
const PNG = { ok: true, dataUrl: "data:image/png;base64,iVBORw0KGgo=" };
/** Every content box measured is this large, as in a browser once it is laid out; border boxes (a map's button rail) are narrow. */
const measured = (width: number, height: number) =>
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly notify: ResizeObserverCallback) {}
      observe(target: Element, options?: ResizeObserverOptions) {
        const contentRect =
          options?.box === "border-box"
            ? new DOMRect(0, 0, 28, 84)
            : new DOMRect(0, 0, width, height);
        queueMicrotask(() =>
          act(() =>
            this.notify(
              [{ target, contentRect } as unknown as ResizeObserverEntry],
              this as unknown as ResizeObserver,
            ),
          ),
        );
      }
      unobserve() {}
      disconnect() {}
    },
  );

describe("Map", () => {
  const NAMED = 'Map([{name: "Belém Tower, first try"}])';

  it("fetches no tiles and moves nowhere until the first place is found", async () => {
    measured(600, 300);
    const place = later<object>();
    const web_tile = vi.fn(held);
    const { container } = block(NAMED, { rpc: { web_geocode: place.read, web_tile } });
    await act(async () => {});
    expect(waits(container, "Loading the map")).not.toBeNull();
    expect(waits(container, "Locating Belém Tower, first try")).not.toBeNull();
    expect(container.textContent).not.toContain("Locating…");
    expect(web_tile).not.toHaveBeenCalled();
    await place.answer({ ok: true, name: "Belém Tower", lat: 38.69, lng: -9.21 });
    await waitFor(() => expect(web_tile).toHaveBeenCalled());
    expect(waits(container, /^Locating/)).toBeNull();
  });

  it("shimmers under its pins until the tiles are in", async () => {
    measured(600, 300);
    const tile = later<object>();
    const { container } = block('Map([{name: "Here", lat: 10.5, lng: 20.5}])', {
      rpc: { web_tile: tile.read },
    });
    await waitFor(() =>
      expect(container.querySelector('button[aria-label*="Here"]')).not.toBeNull(),
    );
    expect(waits(container, "Loading the map")).not.toBeNull();
    await tile.answer(PNG);
    await waitFor(() => expect(waits(container, "Loading the map")).toBeNull());
  });

  it("is one line from the start with web lookups off", () => {
    measured(600, 300);
    const { container } = block('Map([{name: "Here", lat: 11.5, lng: 21.5}])', {
      settings: { webLookups: false },
      rpc: { web_tile: held },
    });
    expect(shimmer(container)).toBeNull();
    expect(container.textContent).toContain("not shown, because web lookups a");
  });

  it("keeps the credit's line under a photo that is on its way", async () => {
    const { container } = block(
      'Map([{name: "Tower", lat: 12.5, lng: 22.5, wiki: "Belém Tower"}])',
      { rpc: { web_photo: held, web_tile: held } },
    );
    await waitFor(() => expect(waits(container, "Loading a photo of Tower")).not.toBeNull());
    const [photo, credit] = waits(container, "Loading a photo of Tower")!.children;
    expect(photo!.className).toContain("aspect-[16/9]");
    expect([...credit!.classList]).toEqual(expect.arrayContaining(["h-4", "max-md:h-11"]));
    expect(shimmer(credit!)).not.toBeNull();
  });
});

describe("Compare", () => {
  it("states no size, zoom or progress before its images are in", async () => {
    measured(800, 400);
    const { container, getByRole } = block(
      'Compare([{src: "one.png", label: "Before"}, {src: "two.png", label: "After"}])',
      { rpc: { load_image: held } },
    );
    await act(async () => {});
    expect(waits(container, "Loading both images")).not.toBeNull();
    expect(waits(container, "Loading the size of Before")).not.toBeNull();
    expect(waits(container, "Loading the zoom")).not.toBeNull();
    expect(container.textContent).not.toMatch(/\d%|…/);
    fireEvent.click(getByRole("radio", { name: /Difference/ }));
    expect(container.textContent).not.toMatch(/…/);
  });
});

describe("Entity", () => {
  it("keeps the picture's place in an open card", async () => {
    const { getByRole, findByRole } = block(
      'Entity("Halo 800", kind: "product", image: "halo.png", facts: {Price: "$39"})',
      { rpc: { load_image: held } },
    );
    fireEvent.click(getByRole("button", { name: /Halo 800/ }));
    const card = await findByRole("dialog");
    expect(waits(card, "Loading the picture")).not.toBeNull();
  });
});

describe("Diagram", () => {
  it("shimmers for its part buttons instead of naming them by id", async () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
    }));
    const { container } = block(
      'Diagram("flowchart LR\\n  n1[Pedals] --> n2[Chain]", {n1: "Push", n2: "Pull"})',
      { rpc: { sketch_font: held } },
    );
    await act(async () => {});
    expect(waits(container, "Loading a part of the diagram")).not.toBeNull();
    expect(
      [...container.querySelectorAll("button")].map((button) => button.textContent),
    ).not.toContain("n1");
  });
});

// workaround:genui/lazy-markdown-height begin
describe("a text drawn by bb's Markdown", () => {
  /** The words an element's skeleton holds the place of. */
  const words = (skeleton: Element | null) =>
    [...(skeleton?.querySelectorAll("p") ?? [])].map((p) => p.getAttribute("data-prose"));

  it.each([
    'Table(["Note"], [["a **bold** word"]])',
    'KeyValue({Note: "a **bold** word"})',
    'Status([{name: "API", status: "ok", note: "a **bold** word"}])',
    'Plan([{title: "Step", detail: "a **bold** word"}])',
    'Quiz([{q: "Which?", options: ["a **bold** word", "none"], answer: 0}])',
    'Flashcards([{front: "a **bold** word", back: "back"}])',
    'Flashcards([{front: "front", back: "a **bold** word"}])',
    'Findings([{title: "Leak", severity: "high", detail: "a **bold** word"}])',
  ])("keeps its space until bb's Markdown is in: %s", (code) => {
    const { container } = block(code);
    // A finding's detail is behind its row.
    for (const row of container.querySelectorAll('[aria-expanded="false"]')) fireEvent.click(row);
    const markdown = [...container.querySelectorAll('[data-testid="bb-markdown"]')].find(
      (element) => element.textContent === "a **bold** word",
    );
    const skeleton = markdown?.nextElementSibling ?? null;
    // Either one shows: bb's text, or the shimmer beside it while that is busy.
    expect([...(markdown?.classList ?? [])]).toEqual(
      expect.arrayContaining(["peer/prose", "aria-busy:hidden"]),
    );
    expect([...(skeleton?.classList ?? [])]).toEqual(
      expect.arrayContaining([
        "animate-pulse",
        "peer-not-aria-busy/prose:hidden",
        "text-transparent",
      ]),
    );
    expect(skeleton?.getAttribute("aria-hidden")).toBe("true");
    // bb Monokai sizes a reply's text by this mark.
    expect(skeleton?.hasAttribute("data-markdown-preview")).toBe(true);
    expect(words(skeleton)).toEqual(["a bold word"]);
    expect(skeleton?.textContent).toBe("");
  });

  it("leaves a caller's clamp and word breaking to the caller", () => {
    const { container } = block(
      'Entity("Bell", note: "a **bold** word")\nStatus([{name: "API", status: "ok", note: "a **bold** word"}])',
    );
    const [note, status] = [...container.querySelectorAll('[data-testid="bb-markdown"] + *')];
    expect(note?.classList.contains("line-clamp-2")).toBe(true);
    expect([...(note?.classList ?? [])].filter((name) => /^(hidden|block)$/.test(name))).toEqual(
      [],
    );
    expect(status?.classList.contains("[overflow-wrap:anywhere]")).toBe(true);
  });

  it("is a drawing's shape, never its source, for a diagram", async () => {
    vi.useFakeTimers();
    const { container } = block('Diagram("flowchart LR\\n  a --> b")', {
      rpc: { sketch_font: held },
    });
    // The wait for the drawing's font gives up.
    await act(async () => vi.advanceTimersByTime(60_000));
    const holder = container.querySelector(".genui-drawing + *");
    expect(holder?.classList.contains("peer-not-aria-busy/prose:hidden")).toBe(true);
    expect(holder && waits(holder, "Drawing diagram")).not.toBeNull();
    expect(container.querySelector("[data-prose]")).toBeNull();
  });
});
// workaround:genui/lazy-markdown-height end

describe("a gallery example's Source panel", () => {
  it("shimmers for a file being read", () => {
    const example = {
      file: "Table.ui",
      component: "Table",
      variant: null,
      open: null,
      retryData() {},
    };
    const slot: ReturnType<typeof renderSlot> = renderSlot(
      { component: GalleryFooter as never },
      {
        example,
        source: "Table()",
        diagnostics: [],
        language: "ui",
        files: [{ kind: "data", path: "rows.json", status: "reading" }],
      } as never,
      { pluginId: "genui" } as never,
    );
    mounted.push(slot);
    fireEvent.click(slot.getByRole("button", { name: "Source" }));
    expect(waits(slot.container, "Reading rows.json")).not.toBeNull();
    expect(slot.container.textContent).not.toContain("reading…");
  });
});
