// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { renderSlot, type PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import {
  makePullRequest,
  makeBranch,
  makeCheckoutChange,
  makeKey,
  makeWorkspace,
} from "../../test/builders.ts";
import type { Problem, ThreadChange } from "../core/change.ts";
import { summarize } from "../core/status.ts";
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

/** The checkout is placed, but its host has not answered yet: the first row of a thread nobody opened. */
const UNREAD: ThreadChange = {
  ...makeCheckoutChange({ branch: null }),
  local: { read: null, problem: null },
  forge: { read: null, problem: null },
};

const problemRow = (problem: Problem): ThreadChange => ({
  ...UNREAD,
  local: { read: null, problem },
});
const FAILED = problemRow({ kind: "tool-missing", tool: "git", host: "dev-pc", detail: "" });
const OFFLINE = problemRow({ kind: "host-offline", host: "dev-pc" });

test("the strip holds its row for any known branch until its own answer arrives", () => {
  for (const unanswered of [undefined, { state: "pending" }, UNREAD, FAILED] as const) {
    expect(stripVisible(unanswered, "scott/new")).toBe(true);
    // The strip speaks for a checkout on its default branch too.
    expect(stripVisible(unanswered, "main")).toBe(true);
    expect(stripVisible(unanswered, null)).toBe(false);
    // No answer will speak for a leftover GitButler branch, so nothing is held for one.
    expect(stripVisible(unanswered, "gitbutler/workspace")).toBe(false);
  }
  expect(stripVisible(rowFor("new"), null)).toBe(true);
  expect(stripVisible({ state: "none", reason: "No checkout" }, "scott/new")).toBe(false);
  // Every thread on a sleeping machine would say so, and no Retry wakes it.
  expect(stripVisible(OFFLINE, "scott/new")).toBe(false);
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
  handlers: Partial<Handlers> = {},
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
  const Pane = ({ beside, ...props }: PaneProps & { beside?: string }) => (
    <>
      <Observer key={props.threadId} {...props} />
      {beside && <Observer key={beside} threadId={beside} />}
    </>
  );
  const slot = renderSlot({ component: Pane }, first, {
    pluginId: "source-control",
    ...host,
    experimental_rpcContract: sourceControlContract,
    rpc: { ...handlers, changeForThread: read } as Partial<Handlers> as Handlers,
  });
  return {
    ...slot,
    /** The answers given while `threadId` was open. */
    answers: (threadId: string) => [
      ...new Set(seen.filter(([id]) => id === threadId).map(([, visible]) => visible)),
    ],
    open: (threadId: string, beside?: string) =>
      act(async () => slot.lifecycle.rerender(<Pane threadId={threadId} beside={beside} />)),
  };
}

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

test("a pending row whose next reads fail offers Retry, which brings the branch", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce({ new: { state: "pending" } })
    .mockRejectedValueOnce(new Error("placement failed"))
    // Its own read, which tells its failure from another thread's.
    .mockRejectedValueOnce(new Error("placement failed"))
    .mockResolvedValueOnce({ new: rowFor("new") });
  const slot = renderPane(read);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  expect(slot.getByTestId("sc-strip-loading").getAttribute("aria-busy")).toBe("true");
  await act(async () => slot.experimental_invalidateRpc(null));
  const failed = await slot.findByTestId("sc-strip-failed");
  expect(read).toHaveBeenCalledTimes(3);
  expect(slot.queryByTestId("sc-strip-loading")).toBeNull();
  expect(slot.queryByTestId("sc-strip")).toBeNull();
  fireEvent.click(within(failed).getByRole("button", { name: "Retry" }));
  await slot.findByRole("button", { name: /scott\/new/ });
  expect(read).toHaveBeenCalledTimes(4);
});

test("a checkout its machine could not read says why, and Retry reads the checkout itself again", async () => {
  let row = FAILED as ThreadChange;
  const refreshThread = vi.fn(async () => {
    row = rowFor("new");
    return { ok: true as const };
  });
  const slot = renderPane(async () => ({ new: row }), undefined, undefined, { refreshThread });
  const failed = await slot.findByTestId("sc-strip-failed");
  expect(failed.textContent).toContain("dev-pc has no git, so bb cannot read this checkout.");
  fireEvent.click(within(failed).getByRole("button", { name: "Retry" }));
  await slot.findByTestId("sc-strip");
  expect(refreshThread.mock.calls[0]).toMatchObject([{ threadId: "new", reprobe: true }]);
});

test("a Retry that can't reach bb says that, not the problem read before it", async () => {
  let answer = async (): Promise<Record<string, ThreadChange>> => ({ new: FAILED });
  const refreshThread = vi.fn(() => Promise.reject(new Error("offline")));
  const slot = renderPane(() => answer(), undefined, undefined, { refreshThread });
  const retry = async () =>
    fireEvent.click(
      within(await slot.findByTestId("sc-strip-failed")).getByRole("button", { name: "Retry" }),
    );
  await slot.findByText("dev-pc has no git, so bb cannot read this checkout.");
  answer = () => Promise.reject(new Error("offline"));
  await retry();
  await slot.findByText("Couldn't read this branch.");
  expect(slot.container.textContent).not.toContain("no git");
  // Reached again, the machine's own problem is the news.
  answer = async () => ({ new: FAILED });
  await retry();
  await slot.findByText("dev-pc has no git, so bb cannot read this checkout.");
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
