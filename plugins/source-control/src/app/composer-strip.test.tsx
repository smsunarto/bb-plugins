// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { renderSlot, type PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import {
  deferred,
  makePullRequest,
  makeBranch,
  makeCheckoutChange,
  makeKey,
  makeWorkspace,
} from "../../test/builders.ts";
import type { ThreadChange } from "../core/change.ts";
import { summarize, type ChangeSummary } from "../core/status.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import type { ExperimentalEnvironment, PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import {
  useStripVisible as useVisible,
  StripSummary as Summary,
  StripAction,
  stripParts,
  stripTrack,
  stripVisible,
} from "./composer-strip.tsx";
import { draftOutcomeText } from "./status.tsx";

const toasts = vi.hoisted(() => [] as { message: string; id?: string; description?: string }[]);
vi.mock("sonner", () => {
  const record = (message: string, options: { id?: string; description?: string } = {}) =>
    void toasts.push({ message, id: options.id, description: options.description });
  return { toast: { success: record, error: record } };
});

/** The options of every `useSidebarThreads` call; like bb, a disabled read holds no threads. */
const sidebarReads = vi.hoisted(() => [] as { experimental_enabled?: boolean }[]);
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@get-bb/plugin-sdk/app")>();
  const useSidebarThreads: typeof sdk.experimental_useSidebarThreads = (options = {}) => {
    sidebarReads.push(options);
    const state = sdk.experimental_useSidebarThreads(options);
    return options.experimental_enabled === false ? { ...state, threads: [] } : state;
  };
  return { ...sdk, experimental_useSidebarThreads: useSidebarThreads };
});

afterEach(() => {
  cleanup();
  toasts.length = 0;
  sidebarReads.length = 0;
});

type Handlers = PluginRpcTestHandlers<typeof sourceControlContract>;

function rowFor(threadId: string, name = `scott/${threadId}`): ThreadChange {
  return makeCheckoutChange({
    placement: { hostId: "host-a", hostName: "dev-pc", path: "/w", environmentId: "env-1" },
    branch: name,
    key: makeKey(name, "acme/api", "scott"),
    localAt: 1000,
    forgeAt: 1000,
    workspace: makeWorkspace({
      path: "/w",
      checkedOut: name,
      github: { repo: { owner: "acme", name: "api" }, headOwner: "scott" },
      target: {
        ref: "origin/main",
        head: "b".repeat(40),
        behind: 0,
        base: null,
        lastFetched: null,
      },
      stacks: [
        {
          key: "s1",
          branches: [
            makeBranch({
              name,
              head: "a".repeat(40),
              remote: { ref: `origin/${name}`, name },
              status: "pushed",
              push: "none",
              ahead: 0,
              commits: [
                { id: "a".repeat(40), subject: "work", createdAt: null, conflicted: false },
              ],
            }),
          ],
        },
      ],
    }),
  });
}

test("stripParts uses singular '1 finding' rather than '1 findings'", () => {
  const summary: ChangeSummary = {
    key: makeKey("scott/fix", "acme/api", "scott"),
    branch: makeBranch({
      name: "scott/fix",
      head: "a".repeat(40),
      remote: { ref: "origin/scott/fix", name: "scott/fix" },
      status: "pushed",
      push: "none",
      ahead: 0,
      commits: [],
    }),
    pullRequest: null,
    onGitHub: true,
    uncommitted: 0,
    conflicted: false,
    findings: 1,
  };
  expect(stripParts(summary, true)).toContain("1 finding");
});

test("Create PR and Ship to main failure is a short toast with the branch and reason below, never text in the strip", async () => {
  const Action = StripAction as unknown as ComponentType<{
    threadId: string;
    environment: { id: string };
    segments: never[];
  }>;
  const slot = renderSlot(
    { component: Action },
    { threadId: "thr_a", environment: { id: "env-1" }, segments: [] },
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: {
        changeForThread: ({ keys }) => Object.fromEntries(keys.map((k) => [k, rowFor(k)])),
        shipThread: () => ({ ok: false as const, message: "Thread A failed" }),
      } as Partial<Handlers> as Handlers,
    },
  );

  fireEvent.click(await slot.findByTestId("sc-strip-create-pr"));
  await waitFor(() =>
    expect(toasts).toEqual([
      {
        message: "Couldn't create PR",
        id: "sc-strip-ship:thr_a",
        description: "scott/thr_a: Thread A failed",
      },
    ]),
  );
  fireEvent.click(await slot.findByTestId("sc-strip-ship-to-main"));
  await waitFor(() =>
    expect(toasts).toEqual([
      {
        message: "Couldn't create PR",
        id: "sc-strip-ship:thr_a",
        description: "scott/thr_a: Thread A failed",
      },
      {
        message: "Couldn't ship to main",
        id: "sc-strip-ship:thr_a",
        description: "scott/thr_a: Thread A failed",
      },
    ]),
  );
  expect(slot.queryByText("Thread A failed")).toBeNull();

  // Switch to thread B: its strip starts with no outcome of A's.
  await act(async () =>
    slot.lifecycle.rerender(
      <Action threadId="thr_b" environment={{ id: "env-1" }} segments={[]} />,
    ),
  );
  await slot.findByTestId("sc-strip-create-pr");
  await slot.findByTestId("sc-strip-ship-to-main");
  expect(slot.queryByText("Thread A failed")).toBeNull();
});

test("a refused strip request rereads the branch and removes stale actions", async () => {
  let current = rowFor("thr_a");
  const Action = StripAction as unknown as ComponentType<{
    threadId: string;
    environment: { id: string };
    segments: never[];
  }>;
  const slot = renderSlot(
    { component: Action },
    { threadId: "thr_a", environment: { id: "env-1" }, segments: [] },
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: {
        changeForThread: () => ({ thr_a: current }),
        shipThread: () => {
          current = { state: "none", reason: "Moved" };
          return { ok: false as const, message: "Moved" };
        },
      } as Partial<Handlers> as Handlers,
    },
  );
  fireEvent.click(await slot.findByTestId("sc-strip-create-pr"));
  await waitFor(() => expect(slot.queryByTestId("sc-strip-create-pr")).toBeNull());
});

test("draftOutcomeText uses describeProblem for structured forge failures", () => {
  const pr = {
    number: 10,
    title: "PR",
    url: "https://github.com/acme/api/pull/10",
    state: "open" as const,
    isDraft: true,
    headRefOid: "abc",
    baseRef: "main",
    commits: 1,
    changedFiles: 1,
    additions: 1,
    deletions: 0,
    checks: { passed: 0, failed: 0, pending: 0 },
    reviewDecision: null,
    approvals: 0,
    mergeable: "mergeable" as const,
  };
  expect(
    draftOutcomeText(
      {
        head: "abc",
        result: {
          status: "failed",
          problem: { kind: "rate-limited", site: "github.com", detail: "exceeded" },
        },
      },
      pr,
    ),
  ).toContain("rate-limiting github.com");
});

test("pruning a merged PR upstream only shows Unpushed after a new commit", () => {
  const summary = summarize(rowFor("pruned"))!;
  if (!summary.branch) throw new Error("fixture");
  summary.branch = { ...summary.branch, remote: null, status: "unpushed" };
  summary.pullRequest = makePullRequest({
    state: "merged",
    isDraft: false,
    headRefOid: summary.branch.head!,
  });
  expect(stripParts(summary, true)).toEqual(["Merged #482"]);
  summary.branch.head = "b".repeat(40);
  expect(stripParts(summary, true)).toEqual(["Merged #482", "Unpushed"]);
});

/** The checkout is placed, but its host has not answered yet: the first row of a thread nobody opened. */
const UNREAD: ThreadChange = {
  ...makeCheckoutChange({ branch: null }),
  local: { read: null, problem: null },
  forge: { read: null, problem: null },
};

test("the strip holds its row for any known branch until its own answer arrives", () => {
  for (const unanswered of [undefined, { state: "pending" }, UNREAD] as const) {
    expect(stripVisible(unanswered, "scott/new")).toBe(true);
    // The strip speaks for a checkout on its default branch too.
    expect(stripVisible(unanswered, "main")).toBe(true);
    expect(stripVisible(unanswered, null)).toBe(false);
    // No answer will speak for a leftover GitButler branch, so nothing is held for one.
    expect(stripVisible(unanswered, "gitbutler/workspace")).toBe(false);
  }
  expect(stripVisible(rowFor("new"), null)).toBe(true);
  expect(stripVisible({ state: "none", reason: "No checkout" }, "scott/new")).toBe(false);
  const problem = { kind: "host-offline", host: "dev-pc" } as const;
  expect(stripVisible({ ...UNREAD, local: { read: null, problem } }, "scott/new")).toBe(false);
});

type Known = {
  id: string;
  path: string | null;
  branchName: string | null;
  providerId: string | null;
};
type EnvironmentState = NonNullable<RenderSlotOptions["environments"]>[string];
type RenderSlotOptions = NonNullable<Parameters<typeof renderSlot>[2]>;

const LOADING: EnvironmentState = { status: "loading", environment: null };
const ready = (overrides: Partial<ExperimentalEnvironment> = {}): EnvironmentState => ({
  status: "ready",
  environment: {
    id: "env",
    status: "ready",
    path: "/w",
    isGitRepo: true,
    branchName: "scott/new",
    defaultBranch: "main",
    managed: true,
    environmentProviderId: "git-worktree",
    ...overrides,
  } as ExperimentalEnvironment,
});

/** What the sidebar holds for a thread, which bb has before it reads the environment. */
const listed = (id: string, known: Partial<Known> = {}) =>
  ({
    id,
    environment: {
      id: "env",
      path: "/w",
      branchName: "scott/new",
      providerId: "git-worktree",
      ...known,
    },
  }) as PluginSidebarThread;

type Host = Pick<RenderSlotOptions, "environments" | "sidebarThreads">;
type PaneProps = { threadId: string; environmentId?: string };

/** bb's row: one observer and one card per thread, and no card while the strip is hidden. */
function renderPane(
  read: Handlers["changeForThread"],
  host: Host = { environments: { env: ready() } },
  first: PaneProps = { threadId: "new" },
) {
  /** Each render's thread and answer, in order. */
  const seen: [threadId: string, visible: boolean][] = [];
  function Observer({ threadId, environmentId = "env" }: PaneProps) {
    const input = { threadId, projectId: "p", environment: { id: environmentId } };
    const visible = useVisible(input);
    seen.push([threadId, visible]);
    if (!visible) return null;
    return (
      <Summary
        {...input}
        segments={[]}
        isExpanded={false}
        onToggle={() => {}}
        toggleRef={() => {}}
        collapseRef={() => {}}
      />
    );
  }
  const Pane = (props: PaneProps) => <Observer key={props.threadId} {...props} />;
  const slot = renderSlot({ component: Pane }, first, {
    pluginId: "source-control",
    ...host,
    experimental_rpcContract: sourceControlContract,
    rpc: { changeForThread: read } as Partial<Handlers> as Handlers,
  });
  return {
    ...slot,
    /** The answers given while `threadId` was open. */
    answers: (threadId: string) => [
      ...new Set(seen.filter(([id]) => id === threadId).map(([, visible]) => visible)),
    ],
    open: (threadId: string) =>
      act(async () => slot.lifecycle.rerender(<Pane threadId={threadId} />)),
  };
}

for (const branch of ["scott/new", "main"])
  test(`opening a thread on ${branch} never drops the strip's row between its reads`, async () => {
    const steps: ThreadChange[] = [{ state: "pending" }, UNREAD];
    let step = 0;
    const read = vi.fn(async () => ({ new: steps[step] ?? rowFor("new", branch) }));
    // No environment yet: only the sidebar knows the thread's branch.
    const slot = renderPane(read, {
      environments: { env: LOADING },
      sidebarThreads: { threads: [listed("new", { branchName: branch })] },
    });
    expect(slot.getByTestId("sc-strip-loading")).toBeTruthy();
    for (; step < steps.length;) {
      await waitFor(() => expect(read).toHaveBeenCalledTimes(step + 1));
      await act(async () => {});
      expect(slot.getByTestId("sc-strip-loading")).toBeTruthy();
      step += 1;
      await act(async () => slot.experimental_invalidateRpc(null));
    }
    await slot.findByTestId("sc-strip");
    expect(slot.answers("new")).toEqual([true]);
  });

const PULL_REQUEST = makePullRequest({ url: "https://github.com/acme/api/pull/482" });
function withPullRequest(threadId: string): ThreadChange {
  const row = rowFor(threadId);
  if (row.state !== "checkout") throw new Error("expected a checkout");
  return { ...row, forge: { read: { value: PULL_REQUEST, at: 1000 }, problem: null } };
}

for (const [name, from, to] of [
  ["no PR to a PR", rowFor("a"), withPullRequest("b")],
  ["a PR to no PR", withPullRequest("a"), rowFor("b")],
] as const)
  test(`switching from a loaded thread to a cold one, ${name}, keeps the row in every render`, async () => {
    const answer = deferred<Record<string, ThreadChange>>();
    const slot = renderPane(
      ({ keys }) => (keys.includes("b") ? answer.promise : { a: from }),
      {
        environments: { env: LOADING },
        sidebarThreads: { threads: [listed("a"), listed("b")] },
      },
      { threadId: "a" },
    );
    await slot.findByTestId("sc-strip");
    await slot.open("b");
    // Held empty: nothing of the thread before.
    expect(slot.queryByTestId("sc-strip")).toBeNull();
    expect(slot.getByTestId("sc-strip-loading").textContent).toBe("");
    await act(async () => answer.resolve({ a: from, b: to }));
    await slot.findByTestId("sc-strip");
    expect(slot.answers("b")).toEqual([true]);
  });

test("switching from a git thread to one without a repository drops the row at once and for good", async () => {
  const none: ThreadChange = { state: "none", reason: "Not a git repository" };
  const slot = renderPane(
    ({ keys }) => Object.fromEntries(keys.map((key) => [key, key === "b" ? none : rowFor(key)])),
    {
      environments: { env: LOADING },
      sidebarThreads: { threads: [listed("a"), listed("b", { branchName: null })] },
    },
    { threadId: "a" },
  );
  await slot.findByTestId("sc-strip");
  await slot.open("b");
  expect(slot.queryByTestId("sc-strip-loading")).toBeNull();
  await slot.open("a");
  await slot.findByTestId("sc-strip");
  await slot.open("b");
  expect(slot.answers("b")).toEqual([false]);
});

test("a thread whose checkout has no branch never shows an empty strip, before or after its read", async () => {
  const answer = deferred<Record<string, ThreadChange>>();
  const slot = renderPane(() => answer.promise, {
    environments: { env: LOADING },
    sidebarThreads: { threads: [listed("new", { branchName: null })] },
  });
  const rendered = sidebarReads.length;
  await act(async () => answer.resolve({ new: { state: "none", reason: "Not a git repository" } }));
  // The answer reached the strip: it rendered again, and stopped reading the sidebar.
  await waitFor(() => expect(sidebarReads.length).toBeGreaterThan(rendered));
  expect(sidebarReads.at(-1)?.experimental_enabled).toBe(false);
  expect(slot.answers("new")).toEqual([false]);
});

for (const [name, environment, held] of [
  ["a ready checkout", ready(), true],
  ["no repository, whatever branch it names", ready({ isGitRepo: false }), false],
  ["an environment being set up", ready({ status: "provisioning" }), false],
  ["no path", ready({ path: null }), false],
  ["an empty branch name", ready({ branchName: "" }), false],
  ["another environment", ready({ id: "env-old" }), false],
  ["a folder other threads use", ready({ managed: false }), false],
  [
    "a folder other threads use, whose path bb owns",
    ready({ managed: true, environmentProviderId: "project-checkout" }),
    false,
  ],
  ["no such environment", { status: "notFound", environment: null } as const, false],
  [
    "a failed environment read, which leaves the sidebar's copy",
    { status: "error", environment: null } as const,
    true,
  ],
] as const)
  test(`the environment decides over the sidebar's branch: ${name}`, () => {
    const slot = renderPane(() => new Promise(() => {}), {
      environments: { env: environment },
      sidebarThreads: { threads: [listed("new")] },
    });
    expect(slot.answers("new")).toEqual([held]);
  });

for (const [name, thread, held] of [
  ["its own ready checkout", listed("new"), true],
  ["another environment", listed("new", { id: "env-old" }), false],
  ["no path", listed("new", { path: null }), false],
  ["an empty branch name", listed("new", { branchName: "" }), false],
  ["a folder other threads use", listed("new", { providerId: null }), false],
  ["a project folder bb cloned", listed("new", { providerId: "project-checkout" }), false],
  ["another thread", listed("other"), false],
] as const)
  test(`the sidebar's branch holds the row only for the thread's own checkout: ${name}`, () => {
    const slot = renderPane(() => new Promise(() => {}), {
      environments: { env: LOADING },
      sidebarThreads: { threads: [thread] },
    });
    expect(slot.answers("new")).toEqual([held]);
  });

test("the sidebar is read only while the thread has neither an answer nor an environment", async () => {
  const enabled = () => sidebarReads.map((options) => options.experimental_enabled);
  // An environment bb already has answers alone.
  renderPane(() => new Promise(() => {}));
  expect(new Set(enabled())).toEqual(new Set([false]));
  cleanup();
  sidebarReads.length = 0;

  const slot = renderPane(async () => ({ new: rowFor("new") }), {
    environments: { env: LOADING },
    sidebarThreads: { threads: [listed("new")] },
  });
  // Active threads only: an archived thread's page never mounts the strip.
  expect(sidebarReads[0]).toEqual({ experimental_enabled: true });
  await slot.findByTestId("sc-strip");
  expect(enabled().at(-1)).toBe(false);
});

test("a failed first read releases the strip reservation, then a retry survives a refresh error", async () => {
  const first = deferred<Record<string, ThreadChange>>();
  const read = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ new: rowFor("new") })
    .mockRejectedValueOnce(new Error("refresh failed"));
  const slot = renderPane(read);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  expect(slot.getByTestId("sc-strip-loading").getAttribute("aria-busy")).toBe("true");
  first.reject(new Error("read failed"));
  await waitFor(() => expect(slot.queryByTestId("sc-strip-loading")).toBeNull());
  await act(async () => slot.experimental_invalidateRpc(null));
  await slot.findByRole("button", { name: /scott\/new/ });
  await act(async () => slot.experimental_invalidateRpc(null));
  expect(read).toHaveBeenCalledTimes(3);
  expect(slot.getByRole("button", { name: /scott\/new/ })).toBeTruthy();
});

test("a thread's strip holds its row while its own read runs, whatever another thread's did", async () => {
  let answer: () => Promise<Record<string, ThreadChange>> = () =>
    Promise.reject(new Error("read failed"));
  const slot = renderPane(
    ({ keys }) => (keys.includes("b") ? answer() : Promise.reject(new Error("read failed"))),
    undefined,
    { threadId: "a" },
  );
  await waitFor(() => expect(slot.answers("a")).toEqual([true, false]));
  const read = deferred<Record<string, ThreadChange>>();
  answer = () => read.promise;
  await slot.open("b");
  expect(slot.getByTestId("sc-strip-loading")).toBeTruthy();
  expect(slot.answers("b")).toEqual([true]);
  // Its own failure releases the row, and a retry does not bring it back empty.
  await act(async () => read.reject(new Error("read failed")));
  await waitFor(() => expect(slot.queryByTestId("sc-strip-loading")).toBeNull());
  const again = deferred<Record<string, ThreadChange>>();
  const retry = vi.fn(() => again.promise);
  answer = retry;
  const retried = slot.experimental_invalidateRpc(null);
  await waitFor(() => expect(retry).toHaveBeenCalled());
  expect(slot.queryByTestId("sc-strip-loading")).toBeNull();
  again.resolve({ b: rowFor("b") });
  await retried;
  await slot.findByTestId("sc-strip");
  expect(slot.answers("b")).toEqual([true, false]);
});

test("a pending then error response clears the busy strip until a successful retry", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce({ new: { state: "pending" } })
    .mockRejectedValueOnce(new Error("placement failed"))
    .mockResolvedValueOnce({ new: rowFor("new") });
  const slot = renderPane(read);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  expect(slot.getByTestId("sc-strip-loading").getAttribute("aria-busy")).toBe("true");
  await act(async () => slot.experimental_invalidateRpc(null));
  await waitFor(() => expect(slot.queryByTestId("sc-strip-loading")).toBeNull());
  expect(slot.queryByTestId("sc-strip")).toBeNull();
  await act(async () => slot.experimental_invalidateRpc(null));
  await slot.findByRole("button", { name: /scott\/new/ });
  expect(read).toHaveBeenCalledTimes(3);
});

test("steps preserve independent local, base, checks and review evidence on a narrow track", () => {
  const summary = summarize(rowFor("feature"))!;
  summary.branch = makeBranch({ status: "ahead" });
  summary.pullRequest = makePullRequest({
    isDraft: false,
    mergeable: "conflicting",
    reviewDecision: "changes-requested",
  });
  const track = stripTrack(summary, true);
  expect(track.steps.map((s) => s.label)).toEqual([
    "Unpushed",
    "#482 conflicts",
    "Checks",
    "Changes requested",
  ]);
  expect(track.steps[2]?.icon).toBe("Check");
  expect(track.current).toBe(track.steps[1]);
  expect(stripParts(summary, true)).toContain("Conflicts with main");
  summary.pullRequest.mergeable = "mergeable";
  expect(stripTrack(summary, true).current.label).toBe("Changes requested");
  summary.pullRequest.reviewDecision = "approved";
  expect(stripTrack(summary, true).current.label).toBe("Unpushed");
  expect(stripParts(summary, true)).not.toContain("Ready to merge");
});

test("only reported checks receive a tick and a review gate never looks ready", () => {
  const summary = summarize(rowFor("feature"))!;
  summary.pullRequest = makePullRequest({
    isDraft: false,
    reviewDecision: "review-required",
    checks: { passed: 0, pending: 0, failed: 0 },
  });
  expect(stripTrack(summary, true).steps[2]?.icon).toBe("Circle");
  expect(stripTrack(summary, true).current.label).toBe("Review required");
  summary.pullRequest.checks = { passed: 5, pending: 2, failed: 0 };
  expect(stripTrack(summary, true).current.label).toBe("2 checks running");
  summary.pullRequest.checks = { passed: 5, pending: 2, failed: 1 };
  expect(stripTrack(summary, true).current.label).toBe("1 check failed");
  summary.pullRequest.checks = { passed: 8, pending: 0, failed: 0 };
  summary.pullRequest.reviewDecision = "approved";
  expect(stripTrack(summary, true).current.label).toBe("Ready");
  expect(stripTrack(summary, true, "merged").current.label).toBe("Merged");
});

test("local-only work does not promise GitHub steps", () => {
  const summary = summarize(rowFor("offline"))!;
  summary.onGitHub = false;
  expect(stripTrack(summary, true).steps).toHaveLength(1);
});
