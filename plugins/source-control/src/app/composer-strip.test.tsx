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
import type { ExperimentalEnvironment } from "@get-bb/plugin-sdk/app";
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

afterEach(() => {
  cleanup();
  toasts.length = 0;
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

test("a cold switch reserves the strip for a known feature checkout until its own answer arrives", () => {
  const env = { isGitRepo: true, branchName: "scott/new", defaultBranch: "main" };
  for (const pending of [undefined, { state: "pending" }] as const) {
    expect(stripVisible(pending, env)).toBe(true);
    expect(stripVisible(pending, null)).toBe(false);
    expect(stripVisible(pending, { ...env, isGitRepo: false })).toBe(false);
    expect(stripVisible(pending, { ...env, branchName: "main" })).toBe(false);
  }
  expect(stripVisible(rowFor("new"), env)).toBe(true);
  expect(stripVisible({ state: "none", reason: "No checkout" }, env)).toBe(false);
});

function renderFeatureStrip(read: Handlers["changeForThread"]) {
  const input = { threadId: "new", projectId: "p", environment: { id: "env" } };
  function Probe() {
    const visible = useVisible(input);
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
  return renderSlot(
    { component: Probe },
    {},
    {
      pluginId: "source-control",
      environments: {
        env: {
          status: "ready",
          environment: {
            id: "env",
            isGitRepo: true,
            branchName: "scott/new",
            defaultBranch: "main",
          } as ExperimentalEnvironment,
        },
      },
      experimental_rpcContract: sourceControlContract,
      rpc: { changeForThread: read } as Partial<Handlers> as Handlers,
    },
  );
}

test("a failed first read releases the strip reservation, then a retry survives a refresh error", async () => {
  const first = deferred<Record<string, ThreadChange>>();
  const read = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ new: rowFor("new") })
    .mockRejectedValueOnce(new Error("refresh failed"));
  const slot = renderFeatureStrip(read);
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

test("a pending then error response clears the busy strip until a successful retry", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce({ new: { state: "pending" } })
    .mockRejectedValueOnce(new Error("placement failed"))
    .mockResolvedValueOnce({ new: rowFor("new") });
  const slot = renderFeatureStrip(read);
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
