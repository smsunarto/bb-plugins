// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect, type ComponentType } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ExperimentalPanelController } from "@get-bb/plugin-sdk/app";
import {
  loadPluginApp,
  mountPluginContentScripts,
  renderSlot,
} from "@get-bb/plugin-sdk/testing/app";
import {
  deferred,
  makeBranch,
  makeChangeDetail,
  makeChangeRow,
  makeCheckoutChange,
  makeKey,
  makePullRequest,
  makeWorkspace,
  mapKeys,
} from "../../test/builders.ts";
import { installJsdomShims } from "../../test/jsdom.ts";
import type { Branch, ForgeResult, ThreadChange, WorkspaceValue } from "../core/change.ts";
import { changeKeySchema, type ChangeKey } from "../core/ids.ts";
import { reviewPath } from "../core/review.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { offlineReason } from "./host-gate.ts";
import { writeSnapshot } from "./snapshot.ts";
import { MERGE_DEADLINE_MS, MERGED_KEPT, resetMergeRuns, startMerge } from "./merge.tsx";

type Toast = {
  kind: "loading" | "success" | "error" | "warning";
  message: string;
  options: {
    id?: string;
    description?: string;
    action?: { label: string; onClick: (event: { preventDefault: () => void }) => void };
  };
};
// bb shims sonner to its own toaster; here every toast is recorded instead.
const toasts = vi.hoisted(() => [] as Toast[]);
vi.mock("sonner", () => {
  const record = (kind: Toast["kind"]) => (message: string, options: Toast["options"]) => {
    toasts.push({ kind, message, options });
    return options.id;
  };
  return {
    toast: {
      loading: record("loading"),
      success: record("success"),
      error: record("error"),
      warning: record("warning"),
    },
  };
});

const app = await loadPluginApp(() => import("./app.tsx"));
type ThreadTab = {
  component: ComponentType<{ threadId: string; environment: { id: string } | null }>;
};
const tab = app.tabs.find((registration) => registration.id === "changes") as unknown as ThreadTab;

const NOW = Date.now();
const iso = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();

const branchOf = (name: string, overrides: Partial<Branch> = {}): Branch =>
  makeBranch({
    name,
    remote: { ref: `origin/${name}`, name },
    status: "ahead",
    commits: [
      {
        id: "c0ffee1",
        subject: "Move the gh client to the host entry",
        createdAt: iso(60),
        conflicted: false,
      },
    ],
    ...overrides,
  });

const local = (branch: string, overrides: Partial<WorkspaceValue> = {}): WorkspaceValue =>
  makeWorkspace({
    path: `/work/${branch}`,
    uncommitted: [{ path: "src/host/host.ts", kind: "modified" }],
    branch: branchOf(branch),
    target: {
      ref: "origin/main",
      head: "a41c9e2ffff",
      behind: 2,
      base: { id: "a41c9e2aaaa", subject: "Base" },
      lastFetched: null,
    },
    ...overrides,
  });

const checkout = (
  branch: string,
  title: string | null,
  overrides: Partial<Extract<ThreadChange, { state: "checkout" }>> = {},
): ThreadChange =>
  makeCheckoutChange({
    branch,
    key: makeKey(branch),
    workspace: local(branch),
    localAt: Date.now() - 12 * 60_000,
    pullRequest: title ? makePullRequest({ title }) : null,
    ...overrides,
  });

beforeEach(() => {
  localStorage.clear();
  toasts.length = 0;
  resetMergeRuns();
});
afterEach(cleanup);

test("the last snapshot paints while the read is still pending", async () => {
  writeSnapshot("thread-a", checkout("scott/route-gh", "Route gh through the checkout host"));
  const slot = renderSlot(
    tab,
    { threadId: "thread-a", environment: { id: "env" } },
    {
      experimental_rpcContract: sourceControlContract,
      rpc: {
        changeForThread: () => new Promise(() => {}),
        refreshThread: () => ({ ok: true as const }),
      },
    },
  );
  expect(await slot.findByText("Route gh through the checkout host")).toBeTruthy();
  expect(slot.getByTestId("sc-read-state").textContent).toBe("Read 12 min ago");
});

test("with neither data nor snapshot, the loading skeleton reserves the layout", async () => {
  const slot = renderSlot(
    tab,
    { threadId: "thread-a", environment: { id: "env" } },
    {
      experimental_rpcContract: sourceControlContract,
      rpc: {
        changeForThread: () => new Promise(() => {}),
        refreshThread: () => ({ ok: true as const }),
      },
    },
  );
  expect(slot.getByTestId("sc-loading")).toBeTruthy();
  expect(slot.getByTestId("sc-read-state").textContent).toBe("Reading…");
});

test("a late answer for thread A is never drawn in thread B's pane", async () => {
  const answers = { "thread-a": deferred<ThreadChange>(), "thread-b": deferred<ThreadChange>() };
  const rpc = {
    changeForThread: async (input: unknown) => {
      const { keys } = input as { keys: (keyof typeof answers)[] };
      return Object.fromEntries(
        await Promise.all(keys.map(async (key) => [key, await answers[key].promise] as const)),
      );
    },
    refreshThread: () => ({ ok: true as const }),
  };
  const slot = renderSlot(
    tab,
    { threadId: "thread-a", environment: { id: "env" } },
    { experimental_rpcContract: sourceControlContract, rpc },
  );
  const Tab = tab.component;
  slot.lifecycle.rerender(<Tab threadId="thread-b" environment={{ id: "env" }} />);
  // A answers after the pane moved to B, while B is still reading.
  await act(async () => answers["thread-a"].resolve(checkout("scott/a", "Change A")));
  await new Promise((settle) => setTimeout(settle, 20));
  expect(slot.queryByText("Change A")).toBeNull();
  expect(slot.getByTestId("sc-loading")).toBeTruthy();
  await act(async () => answers["thread-b"].resolve(checkout("scott/b", "Change B")));
  expect(await slot.findByText("Change B")).toBeTruthy();
  expect(slot.queryByText("Change A")).toBeNull();
});

test("switching from A to B shows B reading, never A's Change", async () => {
  const b = deferred<ThreadChange>();
  const rpc = {
    changeForThread: async (input: unknown) => {
      const { keys } = input as { keys: string[] };
      return Object.fromEntries(
        await Promise.all(
          keys.map(
            async (key) =>
              [
                key,
                key === "thread-a" ? checkout("scott/a", "Change A") : await b.promise,
              ] as const,
          ),
        ),
      );
    },
    refreshThread: () => ({ ok: true as const }),
  };
  const slot = renderSlot(
    tab,
    { threadId: "thread-a", environment: { id: "env" } },
    { experimental_rpcContract: sourceControlContract, rpc },
  );
  expect(await slot.findByText("Change A")).toBeTruthy();
  const Tab = tab.component;
  slot.lifecycle.rerender(<Tab threadId="thread-b" environment={{ id: "env" }} />);
  await new Promise((settle) => setTimeout(settle, 20));
  expect(slot.queryByText("Change A")).toBeNull();
  expect(slot.getByTestId("sc-loading")).toBeTruthy();
  await act(async () => b.resolve(checkout("scott/b", "Change B")));
  expect(await slot.findByText("Change B")).toBeTruthy();
});

function renderTab(row: ThreadChange, refreshThread = () => ({ ok: true as const })) {
  return renderSlot(
    tab,
    { threadId: "thread-a", environment: { id: "env" } },
    {
      experimental_rpcContract: sourceControlContract,
      rpc: { changeForThread: () => ({ "thread-a": row }), refreshThread },
    },
  );
}

test("offline keeps the last read and says which host is not answering", async () => {
  const row = checkout("scott/route-gh", "Route gh through the checkout host", {});
  if (row.state !== "checkout") throw new Error("fixture");
  row.local.problem = { kind: "host-offline", host: "studio-mac" };
  const slot = renderTab(row);
  expect((await slot.findByTestId("sc-stale")).textContent).toContain(
    "studio-mac is not answering",
  );
  expect(slot.getByText("Route gh through the checkout host")).toBeTruthy();
  const metadata = slot.getByTestId("sc-local-line");
  expect(metadata.querySelector("[title='scott/route-gh']")).toBeTruthy();
  expect(metadata.contains(slot.getByTestId("sc-read-state"))).toBe(false);
  expect(slot.getByTestId("sc-read-state").textContent).toBe("Read 12 min ago");
});

test("a failed first read says what broke and retries only when asked", async () => {
  let refreshes = 0;
  const row = makeCheckoutChange({
    placement: { hostId: "host-b", hostName: "build-linux", path: "/w", environmentId: "env" },
    branch: null,
    key: null,
    local: {
      read: null,
      problem: {
        kind: "tool-missing",
        tool: "git",
        host: "build-linux",
        detail: "git: command not found",
      },
    },
    forge: { read: null, problem: null },
  });
  const slot = renderTab(row, () => (refreshes++, { ok: true as const }));
  expect((await slot.findByTestId("sc-failed")).textContent).toContain("build-linux has no git");
  expect(refreshes).toBe(0);
  await act(async () => slot.getByRole("button", { name: "Try again" }).click());
  await waitFor(() => expect(refreshes).toBe(1));
});

test("a first read that finds the host asleep does not claim a last read", async () => {
  const row = makeCheckoutChange({
    placement: { hostId: "host-a", hostName: "dev-pc", path: "/w", environmentId: "env" },
    branch: null,
    key: null,
    local: { read: null, problem: { kind: "host-offline", host: "dev-pc" } },
    forge: { read: null, problem: null },
  });
  const slot = renderTab(row);
  const failed = await slot.findByTestId("sc-failed");
  expect(failed.textContent).toContain("dev-pc is not answering.");
  expect(failed.textContent).not.toContain("last read");
});

test("a first read that runs past its deadline is still reading, not an error", async () => {
  const row = makeCheckoutChange({
    placement: {
      hostId: "host-a",
      hostName: "dev-pc",
      path: "/w/rampage-client",
      environmentId: "env",
    },
    branch: null,
    key: null,
    local: {
      read: null,
      problem: { kind: "host-slow", host: "dev-pc", path: "/w/rampage-client", seconds: 30 },
    },
    forge: { read: null, problem: null },
  });
  const slot = renderTab(row);
  const failed = await slot.findByTestId("sc-failed");
  expect(failed.textContent).toContain("Still reading this checkout");
  expect(failed.textContent).toContain("dev-pc took longer than 30 s to read rampage-client.");
  expect(failed.getAttribute("role")).toBe("status");
});

type Rpc = Parameters<typeof renderSlot<typeof sourceControlContract>>[2] extends infer O
  ? O extends { rpc?: infer R }
    ? NonNullable<R>
    : never
  : never;

/** What each recorded method answers unless a test says otherwise. */
const ROW_ANSWERS = {
  refreshThread: () => ({ ok: true as const }),
  vcsAction: () => ({ status: "done" as const }),
  patches: () => ({ ok: true as const, value: { files: [] } }),
  forgeAction: () => ({ status: "done" as const }),
  changeForgeAction: () => ({ status: "done" as const }),
  createPullRequest: () => ({ ok: true as const, threadId: "pr-child" }),
  publishRequests: () => ({ requests: [] }),
  mergePolicy: () => ({ ok: true as const, policy: POLICY }),
};

/** Renders the tab over `row`, with every write and read recorded. */
function renderRow(
  row: ThreadChange,
  rpc: Partial<Rpc> = {},
  panel?: Partial<ExperimentalPanelController>,
) {
  const calls: { method: string; input: unknown }[] = [];
  const given = rpc as Record<string, ((input: never) => unknown) | undefined>;
  const recorded = Object.fromEntries(
    Object.entries(ROW_ANSWERS).map(([method, fallback]) => {
      const answer = given[method] ?? fallback;
      return [
        method,
        (input: unknown) => {
          calls.push({ method, input });
          return answer(input as never);
        },
      ];
    }),
  );
  const slot = renderSlot(
    tab,
    { threadId: "thread-a", environment: { id: "env" } },
    {
      experimental_rpcContract: sourceControlContract,
      experimental_panel: panel,
      openUrl: (url) => {
        calls.push({ method: "openUrl", input: url });
        return true;
      },
      rpc: { changeForThread: () => ({ "thread-a": row }), ...recorded } as Rpc,
    },
  );
  const of = (method: string) => calls.filter((call) => call.method === method);
  return { slot, calls, of };
}

const POLICY = {
  state: "OPEN" as const,
  isDraft: false,
  headRefOid: "c0ffee",
  baseRefName: "main",
  mergeStateStatus: "CLEAN",
  canMerge: true,
  methods: ["merge" as const, "squash" as const],
};

/** `stacked()` with its pull request open and ready. */
function readyToMerge(): ThreadChange {
  const row = stacked();
  if (row.state !== "checkout" || !row.forge.read?.value) throw new Error("fixture");
  row.forge.read.value = { ...row.forge.read.value, isDraft: false };
  return row;
}

// jsdom lacks what Radix Select calls as it opens and scrolls to the chosen option.
installJsdomShims({ resizeObserver: false });
Element.prototype.hasPointerCapture ??= () => false;

function stacked(): ThreadChange {
  const row = checkout("scott/forge-host", "Route gh through the checkout host");
  if (row.state !== "checkout" || !row.local.read) throw new Error("fixture");
  row.local.read.value = local("scott/forge-host", {
    stacks: [
      {
        key: "scott/core-schema",
        branches: [
          branchOf("scott/forge-host", {
            head: "f00d001",
            commits: [
              {
                id: "f00d001",
                subject: "Route server reads to the owning host",
                createdAt: iso(38),
                conflicted: false,
              },
              {
                id: "f00d002",
                subject: "Share one pull request schema",
                createdAt: iso(180),
                conflicted: false,
              },
            ],
          }),
          branchOf("scott/core-schema", {
            head: "beef001",
            status: "pushed",
            push: "none",
            ahead: 0,
            reviewId: "#481",
            commits: [
              {
                id: "beef001",
                subject: "Add the core schema",
                createdAt: iso(300),
                conflicted: false,
              },
            ],
          }),
        ],
      },
    ],
  });
  return row;
}

test("the repository's default branch reads as local, never Unknown or still reading its pull request (BBP-198)", async () => {
  const row = checkout("main", null, {
    key: changeKeySchema.parse("local:host-a:/work/main/.git:main"),
    forge: { read: null, problem: null },
  });
  const { slot } = renderRow(row);
  await slot.findByTestId("sc-ready");
  expect(slot.getByTestId("sc-pr-chip").textContent).toBe("No GitHub");
  expect(slot.queryByText("Reading the pull request…")).toBeNull();
});

test("the tab omits the Workspace header and This thread heading, moves Pull beside the branch, and omits redundant local/unpushed clutter", async () => {
  const row = checkout("scott/local-only", null);
  if (row.state !== "checkout" || !row.local.read) throw new Error("fixture");
  row.local.read.value = local("scott/local-only", {
    stacks: [
      {
        key: "scott/local-only",
        branches: [
          branchOf("scott/local-only", {
            remote: null,
            status: "unpushed",
            push: "push",
            ahead: 1,
          }),
        ],
      },
    ],
  });
  const { slot, of } = renderRow(row);
  const ready = await slot.findByTestId("sc-ready");
  // No top Workspace header bar or "This thread" heading.
  expect(slot.queryByText("Workspace")).toBeNull();
  expect(slot.queryByText("This thread")).toBeNull();
  // Redundant forge line and PR chip (and its empty sc-chips row) are absent.
  expect(slot.queryByTestId("sc-forge-line")).toBeNull();
  expect(slot.queryByTestId("sc-chips")).toBeNull();
  expect(slot.getByText("Unpushed")).toBeTruthy();
  // Pull button lives inside sc-ready beside the branch and dispatches pull with target head.
  const pull = slot.getByRole("button", { name: "Pull 2 new commits" });
  expect(ready.contains(pull)).toBe(true);
  await act(async () => pull.click());
  await waitFor(() => expect(of("vcsAction")).toHaveLength(1));
  expect(of("vcsAction")[0]!.input).toEqual({
    threadId: "thread-a",
    action: { kind: "pull", accepted: null },
    expected: { head: null, target: "a41c9e2ffff" },
  });
});

test("non-redundant forge diagnostics still render on sc-forge-line", async () => {
  const row = checkout("scott/local-only", null);
  if (row.state !== "checkout") throw new Error("fixture");
  row.forge = {
    read: null,
    problem: { kind: "rate-limited", site: "GitHub", detail: "API rate limit exceeded" },
  };
  const { slot } = renderRow(row);
  expect((await slot.findByTestId("sc-forge-line")).textContent).toContain("rate-limiting");
});

test("ThisThread omits the trailing container when there is nothing to review and no target action", async () => {
  const row = checkout("scott/local-only", null);
  if (row.state !== "checkout" || !row.local.read) throw new Error("fixture");
  const empty = branchOf("scott/local-only", { commits: [], ahead: 0 });
  row.local.read.value = local("scott/local-only", {
    target: null,
    stacks: [{ key: empty.name, branches: [empty] }],
  });
  const { slot } = renderRow(row);
  await slot.findByTestId("sc-title");
  // No commits and no pull request: nothing to review, so no Open review either.
  expect(slot.queryByTestId("sc-open-review")).toBeNull();
});

test("the tab's Open review opens the thread's local branch beside the thread", async () => {
  const row = checkout("scott/local-only", null);
  if (row.state !== "checkout" || !row.local.read) throw new Error("fixture");
  row.local.read.value = local("scott/local-only", { target: null });
  const { slot } = renderRow(row, {}, { openTab: () => true });
  const ready = await slot.findByTestId("sc-ready");
  const open = await slot.findByTestId("sc-open-review");
  expect(ready.contains(open)).toBe(true);
  expect(open.textContent).toBe("Open review");
  fireEvent.click(open);
  expect(slot.inspection.experimental_panelCalls).toEqual([
    {
      method: "openTab",
      options: {
        tab: { id: "review", context: { kind: "thread" }, availability: "action" },
        params: { key: row.key },
        title: "Review · scott/local-only",
      },
    },
  ]);
});

test("the tab's Open review opens the thread's Change when it has a pull request", async () => {
  const { slot } = renderRow(
    checkout("scott/forge-host", "Route server reads"),
    {},
    {
      openTab: () => true,
    },
  );
  fireEvent.click(await slot.findByTestId("sc-open-review"));
  expect(slot.inspection.experimental_panelCalls).toMatchObject([
    {
      method: "openTab",
      options: {
        params: { key: "gh:smsunarto/bb-plugins:smsunarto:scott/forge-host" },
      },
    },
  ]);
});

test("the tab shows checks and conflicts once, with branch actions still available", async () => {
  const row = stacked();
  if (row.state !== "checkout" || !row.forge.read?.value) throw new Error("fixture");
  row.forge.read.value = {
    ...row.forge.read.value,
    isDraft: false,
    mergeable: "conflicting",
    checks: { passed: 4, failed: 0, pending: 0 },
  };
  const { slot, of } = renderRow(row);
  expect((await slot.findByTestId("sc-chips")).textContent).toBe("Conflicts with mainPassed");
  expect(slot.getAllByText("Passed")).toHaveLength(1);
  expect(slot.getAllByText("#482")).toHaveLength(1);
  expect(slot.getByRole("button", { name: "Merge #482" })).toBeTruthy();
  const menu = slot.getByRole("button", { name: "More actions for scott/forge-host" });
  fireEvent.keyDown(menu, { key: "Enter" });
  expect(screen.getByRole("menuitem", { name: "Rename" })).toBeTruthy();
  const remove = screen.getByRole("menuitem", { name: "Delete" });
  fireEvent.keyDown(remove, { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(of("vcsAction")).toHaveLength(0);
});

test("stack cards draw each branch and its commits", async () => {
  const { slot } = renderRow(stacked());
  const branches = await slot.findAllByTestId("sc-branch");
  expect(branches.map((card) => card.getAttribute("aria-label"))).toEqual([
    "Branch scott/forge-host",
    "Branch scott/core-schema",
  ]);
  expect(slot.getByText("Stack · 2 branches")).toBeTruthy();
  expect(branches[0]!.textContent).toContain("Route server reads to the owning host");
  expect(branches[0]!.textContent).toContain("Share one pull request schema");
  expect(branches[0]!.textContent).not.toMatch(/#482|Draft|Running/);
  expect(branches[1]!.textContent).toContain("Add the core schema");
  expect(branches[1]!.textContent).toContain("#481");
  expect(slot.getByTestId("sc-behind").title).toBe("main has 2 new commits");
  expect(slot.queryByText(/Stack is based on/)).toBeNull();
});

test("the header’s pull request number opens its review beside the thread, not GitHub", async () => {
  const { slot } = renderRow(stacked(), {}, { openTab: () => true });
  fireEvent.click(await slot.findByRole("link", { name: "#482" }));
  expect(slot.inspection.experimental_panelCalls).toMatchObject([
    { method: "openTab", options: { params: { pr: "smsunarto/bb-plugins#482" } } },
  ]);
});

test.each([0, 1])("open PR reserves the status row with %i checks pending", async (pending) => {
  const row = stacked();
  if (row.state !== "checkout" || !row.forge.read?.value) throw new Error("fixture");
  row.forge.read.value = {
    ...row.forge.read.value,
    isDraft: false,
    mergeable: "mergeable",
    reviewDecision: null,
    checks: { failed: 0, passed: 0, pending },
  };
  const { slot } = renderRow(row);
  const status = await slot.findByTestId("sc-status-row");
  expect(status.textContent).toBe(pending ? "1 check running" : "");
});

test("Push exposes progress until the write settles", async () => {
  const answer = deferred<{ status: "done" }>();
  const { slot } = renderRow(stacked(), { vcsAction: () => answer.promise });
  const push = await slot.findByRole("button", { name: "Push scott/forge-host" });
  fireEvent.click(push);
  await waitFor(() => expect(push.getAttribute("aria-busy")).toBe("true"));
  expect(push.hasAttribute("disabled")).toBe(true);
  await act(async () => answer.resolve({ status: "done" }));
  await waitFor(() => expect(push.getAttribute("aria-busy")).toBe("false"));
});

test("Push names the head and target the reader saw", async () => {
  const { slot, of } = renderRow(stacked());
  await act(async () =>
    (await slot.findByRole("button", { name: "Push scott/forge-host" })).click(),
  );
  await waitFor(() => expect(of("vcsAction")).toHaveLength(1));
  expect(of("vcsAction")[0]!.input).toEqual({
    threadId: "thread-a",
    action: { kind: "push", branch: "scott/forge-host", force: false, acceptedLoss: [] },
    expected: { head: "f00d001", target: "a41c9e2ffff" },
  });
});

test("a conflict says the checkout moved and is never retried", async () => {
  const { slot, of } = renderRow(stacked(), {
    vcsAction: () => ({ status: "conflict" as const, detail: "head moved" }),
  });
  await act(async () =>
    (await slot.findByRole("button", { name: "Push scott/forge-host" })).click(),
  );
  expect(await slot.findByText("The checkout changed since you looked.")).toBeTruthy();
  await new Promise((settle) => setTimeout(settle, 30));
  expect(of("vcsAction")).toHaveLength(1);
});

test("a force-push question waits for the reader, then sends the loss they accepted", async () => {
  let answers = 0;
  const { slot, of } = renderRow(stacked(), {
    vcsAction: () =>
      answers++ === 0
        ? { status: "confirm" as const, risk: null, loss: ["dead001", "dead002"] }
        : { status: "done" as const },
  });
  await act(async () =>
    (await slot.findByRole("button", { name: "Push scott/forge-host" })).click(),
  );
  expect(await slot.findByText(/the 2 upstream commits/)).toBeTruthy();
  await new Promise((settle) => setTimeout(settle, 30));
  expect(of("vcsAction")).toHaveLength(1);
  await act(async () => slot.getByRole("button", { name: "Push" }).click());
  await waitFor(() => expect(of("vcsAction")).toHaveLength(2));
  expect(of("vcsAction")[1]!.input).toMatchObject({
    action: { kind: "push", branch: "scott/forge-host", acceptedLoss: ["dead001", "dead002"] },
    expected: { head: "f00d001", target: "a41c9e2ffff" },
  });
});

test("Delete asks first, sends nothing until confirmed, then asks again about uncommitted overlap", async () => {
  let answers = 0;
  const risk = { conflicted: [], overlapsUncommitted: true };
  const { slot, of } = renderRow(stacked(), {
    vcsAction: () =>
      answers++ === 0
        ? { status: "confirm" as const, risk, loss: null }
        : { status: "done" as const },
  });
  fireEvent.keyDown(
    await slot.findByRole("button", { name: "More actions for scott/forge-host" }),
    { key: "Enter" },
  );
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
  expect(await slot.findByText(/The remote branch and any PR stay/)).toBeTruthy();
  expect(of("vcsAction")).toHaveLength(0);
  await act(async () => slot.getByRole("button", { name: "Delete" }).click());
  await waitFor(() => expect(of("vcsAction")).toHaveLength(1));
  expect(of("vcsAction")[0]!.input).toEqual({
    threadId: "thread-a",
    action: { kind: "delete", branch: "scott/forge-host", accepted: null },
    expected: { head: "f00d001", target: "a41c9e2ffff" },
  });
  expect(await slot.findByText(/writes conflict markers into them/)).toBeTruthy();
  await act(async () => slot.getByRole("button", { name: "Delete anyway" }).click());
  await waitFor(() => expect(of("vcsAction")).toHaveLength(2));
  expect(of("vcsAction")[1]!.input).toMatchObject({
    action: { kind: "delete", branch: "scott/forge-host", accepted: risk },
  });
});

test("Rename asks for a valid new name, then renames pinned to the head the reader saw, once", async () => {
  const { slot, of } = renderRow(stacked(), {
    vcsAction: () => ({ status: "conflict" as const, detail: "scott/forge-host moved." }),
  });
  fireEvent.keyDown(
    await slot.findByRole("button", { name: "More actions for scott/forge-host" }),
    { key: "Enter" },
  );
  fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
  const field = (await slot.findByRole("textbox", {
    name: "New name for scott/forge-host",
  })) as HTMLInputElement;
  const confirm = slot.getByRole("button", { name: "Rename" }) as HTMLButtonElement;
  // The name takes focus, not Cancel, so the reader types straight away.
  expect(document.activeElement).toBe(field);
  // The unchanged name, or one git would refuse, cannot be sent.
  expect(confirm.disabled).toBe(true);
  fireEvent.change(field, { target: { value: "has space" } });
  expect(confirm.disabled).toBe(true);
  fireEvent.change(field, { target: { value: "scott/forge-host-2" } });
  expect(confirm.disabled).toBe(false);
  await act(async () => confirm.click());
  await waitFor(() => expect(of("vcsAction")).toHaveLength(1));
  expect(of("vcsAction")[0]!.input).toEqual({
    threadId: "thread-a",
    action: { kind: "rename", branch: "scott/forge-host", name: "scott/forge-host-2" },
    expected: { head: "f00d001", target: "a41c9e2ffff" },
  });
  // A refusal is shown, not retried.
  await waitFor(() => expect(slot.getByRole("alert").textContent).toBeTruthy());
  expect(of("vcsAction")).toHaveLength(1);
});

test("Rename of a pushed plain-git branch says its remote branch and pull request keep the old name (BBP-198)", async () => {
  const { slot } = renderRow(plainGit());
  fireEvent.keyDown(
    await slot.findByRole("button", { name: "More actions for scott/forge-host" }),
    { key: "Enter" },
  );
  fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
  expect(
    await slot.findByText(
      /The remote branch and its pull request keep the old name: the next push publishes the new name as a branch of its own\./,
    ),
  ).toBeTruthy();
});

type Answer = { status: "done" } | Extract<ForgeResult, { status: "failed" | "conflict" }>;

async function confirmMerge(slot: ReturnType<typeof renderRow>["slot"]) {
  await act(async () => (await slot.findByRole("button", { name: "Merge #482" })).click());
  await act(async () =>
    ((await slot.findByTestId("sc-merge-confirm")) as HTMLButtonElement).click(),
  );
}

const last = () => toasts.at(-1)!;

/** Clicks a toast's action as sonner does: it closes the toast unless the handler prevents it. */
function clickAction(toast: Toast) {
  const event = { defaultPrevented: false, preventDefault: vi.fn() };
  event.preventDefault.mockImplementation(() => (event.defaultPrevented = true));
  toast.options.action!.onClick(event);
  return event;
}

const TAB_KEY = "gh:smsunarto/bb-plugins:smsunarto:scott/forge-host";

test("Merge squashes on confirm without reading first, closes at once, and toasts the merge", async () => {
  const answer = deferred<Answer>();
  const { slot, of } = renderRow(readyToMerge(), { changeForgeAction: () => answer.promise });
  await act(async () => (await slot.findByRole("button", { name: "Merge #482" })).click());
  const confirm = (await slot.findByTestId("sc-merge-confirm")) as HTMLButtonElement;
  expect(confirm.textContent).toBe("Squash and merge");
  expect(slot.queryByTestId("sc-merge-method")).toBeNull();
  await act(async () => confirm.click());
  // The dialog is gone before the server answers; the toast and the button carry the merge.
  expect(slot.queryByTestId("sc-merge-dialog")).toBeNull();
  // Pinned to the Change the reader confirmed, not to whatever the thread holds later.
  expect(of("changeForgeAction")[0]!.input).toEqual({
    key: TAB_KEY,
    action: { kind: "merge", method: "squash", base: "main" },
    expected: { number: 482, head: "c0ffee" },
  });
  expect(of("forgeAction")).toHaveLength(0);
  expect(toasts).toEqual([
    {
      kind: "loading",
      message: "Merging smsunarto/bb-plugins#482…",
      options: { id: expect.any(String) },
    },
  ]);
  // The trigger's name carries the merge's progress, after the toast has gone.
  const button = slot.getByRole("button", { name: "Merging #482…" });
  expect(button.textContent).toBe("Merging…");
  expect(button.getAttribute("aria-busy")).toBe("true");
  // A second click while it runs opens nothing and starts nothing.
  await act(async () => button.click());
  expect(slot.queryByTestId("sc-merge-dialog")).toBeNull();
  expect(of("changeForgeAction")).toHaveLength(1);

  await act(async () => answer.resolve({ status: "done" }));
  expect(last()).toMatchObject({
    kind: "success",
    message: "Merged #482",
    options: { id: toasts[0]!.options.id },
  });
  // Merged stays off until the pull request's read says so.
  expect(button.textContent).toBe("Merged");
  expect(button.getAttribute("aria-label")).toBe("Merged #482");
  expect(button.getAttribute("aria-disabled")).toBe("true");
  expect(of("mergePolicy")).toHaveLength(0);
});

test("a merge GitHub refuses says why in plain words, offers GitHub, and frees Merge", async () => {
  const { slot, of } = renderRow(readyToMerge(), {
    changeForgeAction: () => ({
      status: "failed" as const,
      problem: {
        kind: "failed" as const,
        site: "GitHub",
        detail: 'Required status check "ci" is expected. (HTTP 405)',
      },
    }),
  });
  await confirmMerge(slot);
  await waitFor(() => expect(last().kind).toBe("error"));
  expect(last()).toMatchObject({
    message: "Couldn't merge #482",
    options: {
      id: toasts[0]!.options.id,
      description: 'Required status check "ci" is expected.',
      action: { label: "Open on GitHub" },
    },
  });
  const button = slot.getByRole("button", { name: "Merge #482" });
  expect(button.textContent).toBe("Merge");
  expect(button.getAttribute("aria-disabled")).toBeNull();
  act(() => void clickAction(last()));
  expect(of("openUrl").map((call) => call.input)).toEqual([
    "https://github.com/smsunarto/bb-plugins/pull/482",
  ]);
  // Not retried by itself.
  expect(of("changeForgeAction")).toHaveLength(1);
});

test("a head that moved since the reader looked is a refusal, not a retry", async () => {
  const { slot } = renderRow(readyToMerge(), {
    changeForgeAction: () => ({
      status: "conflict" as const,
      detail: "#482 moved to f00dfee since you looked.",
    }),
  });
  await confirmMerge(slot);
  await waitFor(() => expect(last().kind).toBe("error"));
  expect(last().options).toMatchObject({
    description: "#482 moved to f00dfee since you looked.",
    action: { label: "Open on GitHub" },
  });
});

test("Retry merges the same Change again, in the same toast, which stays open", async () => {
  let attempts = 0;
  const { slot, of } = renderRow(readyToMerge(), {
    changeForgeAction: () => {
      attempts += 1;
      if (attempts === 1) throw new Error("socket hang up");
      return { status: "done" as const };
    },
  });
  await confirmMerge(slot);
  await waitFor(() => expect(last().kind).toBe("error"));
  expect(last().options.description).toMatch(/could not run the merge/);
  expect(last().options.action!.label).toBe("Retry");
  const click = await act(async () => clickAction(last()));
  // sonner closes a toast after its action unless the handler prevents it.
  expect(click.defaultPrevented).toBe(true);
  await waitFor(() => expect(last()).toMatchObject({ kind: "success", message: "Merged #482" }));
  const [first, second] = of("changeForgeAction");
  expect(second!.input).toEqual(first!.input);
  expect(second!.input).toMatchObject({ key: TAB_KEY });
  // One toast followed both attempts.
  expect(new Set(toasts.map((entry) => entry.options.id)).size).toBe(1);
});

test("a rate-limited merge asks the reader to retry later, not that bb will", async () => {
  const { slot } = renderRow(readyToMerge(), {
    changeForgeAction: () => ({
      status: "failed" as const,
      problem: { kind: "rate-limited" as const, site: "the bb server", detail: "API rate limit" },
    }),
  });
  await confirmMerge(slot);
  await waitFor(() => expect(last().kind).toBe("error"));
  expect(last().options).toMatchObject({
    description: "GitHub is rate-limiting the bb server. Try again in a few minutes.",
    action: { label: "Retry" },
  });
});

test("a merge keeps going after the tab unmounts, and its toast still lands", async () => {
  const answer = deferred<Answer>();
  const { slot } = renderRow(readyToMerge(), { changeForgeAction: () => answer.promise });
  await confirmMerge(slot);
  slot.unmount();
  // Unresolved, it still blocks another start from a surface mounted meanwhile.
  const during = renderRow(readyToMerge());
  expect((await during.slot.findByRole("button", { name: "Merging #482…" })).textContent).toBe(
    "Merging…",
  );
  during.slot.unmount();
  await act(async () => answer.resolve({ status: "done" }));
  expect(last()).toMatchObject({ kind: "success", message: "Merged #482" });
});

test("Retry still merges after the surface that started it is gone", async () => {
  let attempts = 0;
  const answer = deferred<Answer>();
  const { slot, of } = renderRow(readyToMerge(), {
    changeForgeAction: () => {
      attempts += 1;
      return attempts === 1 ? answer.promise : { status: "done" as const };
    },
  });
  await confirmMerge(slot);
  slot.unmount();
  await act(async () =>
    answer.resolve({
      status: "failed",
      problem: { kind: "host-offline", host: "studio-mac" },
    }),
  );
  expect(last()).toMatchObject({ kind: "error", options: { action: { label: "Retry" } } });
  await act(async () => void clickAction(last()));
  await waitFor(() => expect(last()).toMatchObject({ kind: "success", message: "Merged #482" }));
  expect(of("changeForgeAction")).toHaveLength(2);
});

test("Merged outlives every surface and outranks a stale open read", async () => {
  const { slot, of } = renderRow(readyToMerge());
  await confirmMerge(slot);
  await waitFor(() => expect(last()).toMatchObject({ kind: "success" }));
  const merged = readyToMerge();
  if (merged.state !== "checkout" || !merged.forge.read?.value) throw new Error("fixture");
  merged.forge.read.value = { ...merged.forge.read.value, state: "merged" };
  // One surface has the fresh merged read; the tab's read is still the stale open one.
  const strip = renderStrip(merged, [{ key: "bb--git/changed-files", pluginId: "bb--git" }]);
  await strip.summary.findByTestId("sc-strip");
  expect(slot.getByTestId("sc-merge").textContent).toBe("Merged");
  strip.summary.unmount();
  strip.action.unmount();
  slot.unmount();
  // A surface mounted later, still reading it open, cannot merge it again.
  const again = renderRow(readyToMerge());
  const button = await again.slot.findByTestId("sc-merge");
  expect(button.textContent).toBe("Merged");
  await act(async () => button.click());
  expect(again.slot.queryByTestId("sc-merge-dialog")).toBeNull();
  expect([...of("changeForgeAction"), ...again.of("changeForgeAction")]).toHaveLength(1);
});

test("a merge that lands after every surface has gone is still Merged", async () => {
  const answer = deferred<Answer>();
  const { slot } = renderRow(readyToMerge(), { changeForgeAction: () => answer.promise });
  await confirmMerge(slot);
  slot.unmount();
  await act(async () => answer.resolve({ status: "done" }));
  expect(last()).toMatchObject({ kind: "success", message: "Merged #482" });
  const again = renderRow(readyToMerge());
  expect((await again.slot.findByTestId("sc-merge")).textContent).toBe("Merged");
});

test("a window remembers the last MERGED_KEPT merges, forgetting the oldest", async () => {
  const { slot } = renderRow(readyToMerge());
  await confirmMerge(slot);
  await waitFor(() => expect(slot.getByTestId("sc-merge").textContent).toBe("Merged"));
  const merged = (number: number) => ({
    target: {
      changeKey: changeKeySchema.parse(TAB_KEY),
      repo: "smsunarto/other",
      number,
      title: `#${number}`,
      head: "c0ffee",
      base: "main",
    },
    submit: async () => ({ status: "done" as const }),
    openUrl: () => undefined,
  });
  // MERGED_KEPT - 1 more keeps #482; one past the cap forgets it, the oldest.
  await act(async () => {
    for (let number = 1; number < MERGED_KEPT; number++) startMerge(merged(number));
  });
  expect(slot.getByTestId("sc-merge").textContent).toBe("Merged");
  await act(async () => void startMerge(merged(MERGED_KEPT)));
  expect(slot.getByTestId("sc-merge").textContent).toBe("Merge");
});

test("the composer strip shows a merge started from the tab, until it lands", async () => {
  const answer = deferred<Answer>();
  const { slot } = renderRow(readyToMerge(), { changeForgeAction: () => answer.promise });
  const strip = renderStrip(readyToMerge(), [
    { key: "bb--git/changed-files", pluginId: "bb--git" },
  ]);
  const line = await strip.summary.findByTestId("sc-strip");
  expect(line.textContent).not.toMatch(/Merging|Merged/);
  await confirmMerge(slot);
  expect(line.textContent).toContain("Merging…");
  expect(line.textContent).not.toContain("Open");
  await act(async () => answer.resolve({ status: "done" }));
  expect(line.textContent).toContain("Merged");
  expect(line.textContent).not.toContain("Open");
  expect(line.textContent).not.toContain("Merging…");
});

test("a chat card without Merge it still shows a merge of its pull request started elsewhere", async () => {
  const { ChangeDirective } = await import("./chat-card.tsx");
  const answer = deferred<Answer>();
  const { slot } = renderRow(readyToMerge(), { changeForgeAction: () => answer.promise });
  await confirmMerge(slot);
  const card = renderCard(ChangeDirective, TAB_KEY, {
    // Checks still running: the card offers no Merge it of its own.
    ship: [{ id: "checks", label: "Checks", state: "running", detail: [] }],
  });
  expect(card.queryByTestId("sc-card-merge")).toBeNull();
  const progress = await card.findByTestId("sc-card-merge-progress");
  expect(progress.textContent).toBe("Merging #482…");
  await act(async () => answer.resolve({ status: "done" }));
  expect(progress.textContent).toBe("Merged #482");
});

test("a merge the server never answers stops spinning at the deadline, and keeps Merge off until it does", async () => {
  // Real time still passes, so the queries poll as usual.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  try {
    const answer = deferred<Answer>();
    const { slot, of } = renderRow(readyToMerge(), { changeForgeAction: () => answer.promise });
    await confirmMerge(slot);
    await act(async () => void vi.advanceTimersByTime(MERGE_DEADLINE_MS));
    expect(last()).toMatchObject({
      kind: "warning",
      message: "Still merging #482",
      options: { id: toasts[0]!.options.id, action: { label: "Open on GitHub" } },
    });
    // The outcome is unknown, so no second merge may start.
    const button = slot.getByRole("button", { name: "Merging #482…" });
    await act(async () => button.click());
    expect(slot.queryByTestId("sc-merge-dialog")).toBeNull();
    expect(of("changeForgeAction")).toHaveLength(1);
    // A late refusal still reaches the toast and frees Merge.
    await act(async () =>
      answer.resolve({ status: "conflict", detail: "#482 moved to f00dfee since you looked." }),
    );
    expect(last()).toMatchObject({
      kind: "error",
      options: { description: "#482 moved to f00dfee since you looked." },
    });
    expect(slot.getByRole("button", { name: "Merge #482" }).textContent).toBe("Merge");
  } finally {
    vi.useRealTimers();
  }
});

/** Merge writes from chat cards that renderCard drew. */
let reviewCardWrites = 0;

/**
 * A chat card for `key`, whose open pull request #482 is otherwise as
 * `overrides` say; a later change to `overrides.ship` shows on the next read.
 */
function renderCard(
  component: ComponentType<never>,
  key: string,
  overrides: Record<string, unknown>,
) {
  const detail = {
    ...makeChangeDetail({
      row: makeChangeRow({
        key: key as ChangeKey,
        title: "Route gh through the checkout host",
        branch: "scott/forge-host",
        number: 482,
        author: null,
        hostId: "host-a",
        sort: 0,
        updatedAt: null,
      }),
      head: "c0ffee",
      files: null,
      additions: null,
      deletions: null,
      status: { label: "Open", tone: "open", number: 482, noPullRequest: false },
    }),
    ...overrides,
  };
  return renderSlot(
    { component },
    {
      attributes: { key: encodeURIComponent(key), revision: "c0ffee" },
      source: "",
      message: { id: "m1", threadId: "thread-a", turnId: null, projectId: null },
      openWorkspaceFile: null,
    } as never,
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: {
        changeDetail: ({ keys }: { keys: string[] }) =>
          Object.fromEntries(
            keys.map((k) => [k, { ...detail, ship: overrides.ship ?? detail.ship }]),
          ),
        changeForgeAction: () => {
          reviewCardWrites++;
          return { status: "done" };
        },
        checksForChange: ({ keys }: { keys: string[] }) =>
          Object.fromEntries(keys.map((k) => [k, { read: null, problem: null }])),
        reviewForChange: () => ({}),
      } as never,
    },
  );
}

test("a chat card whose checks turn ready after a merge still offers no second merge", async () => {
  const { ChangeDirective } = await import("./chat-card.tsx");
  reviewCardWrites = 0;
  const answer = deferred<Answer>();
  const { slot } = renderRow(readyToMerge(), { changeForgeAction: () => answer.promise });
  await confirmMerge(slot);
  const data = { ship: [{ id: "checks", label: "Checks", state: "running", detail: [] }] };
  const card = renderCard(ChangeDirective, TAB_KEY, data);
  await card.findByTestId("sc-card-merge-progress");
  slot.unmount();
  await act(async () => answer.resolve({ status: "done" }));
  expect(card.getByTestId("sc-card-merge-progress").textContent).toBe("Merged #482");
  // Checks pass: the card swaps its progress line for Merge it.
  data.ship = [];
  await card.experimental_invalidateRpc(null, "source-control");
  const button = await card.findByTestId("sc-card-merge");
  await act(async () => button.click());
  const confirm = card.queryByTestId("sc-merge-confirm");
  if (confirm) await act(async () => confirm.click());
  expect(reviewCardWrites).toBe(0);
});

test("Escape closes the merge dialog and returns focus to Merge, never leaving the page", async () => {
  const left: string[] = [];
  // bb leaves the page on an Escape no overlay handled: one not marked defaultPrevented.
  const leave = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !event.defaultPrevented) left.push(event.key);
  };
  document.addEventListener("keydown", leave);
  const { slot } = renderRow(readyToMerge());
  const opener = await slot.findByRole("button", { name: "Merge #482" });
  await act(async () => opener.click());
  expect(screen.getByRole("dialog", { name: "Merge pull request" })).toBeTruthy();
  act(() => void fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }));
  await waitFor(() => expect(slot.queryByTestId("sc-merge-dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(opener));
  expect(left).toEqual([]);
  document.removeEventListener("keydown", leave);
});

test("Create PR on the thread's branch with no pull request names the head seen, then shows its child", async () => {
  const row = stacked();
  if (row.state !== "checkout") throw new Error("fixture");
  row.forge = { read: { value: null, at: Date.now() }, problem: null };
  let started = false;
  const { slot, of } = renderRow(row, {
    createPullRequest: () => {
      started = true;
      return { ok: true as const, threadId: "pr-child" };
    },
    publishRequests: () => ({
      requests: started
        ? [{ branch: "scott/forge-host", threadId: "pr-child", running: true }]
        : [],
    }),
  });
  await act(async () =>
    (await slot.findByRole("button", { name: "Create PR for scott/forge-host" })).click(),
  );
  await waitFor(() => expect(of("createPullRequest")).toHaveLength(1));
  expect(of("createPullRequest")[0]!.input).toEqual({
    threadId: "thread-a",
    branch: "scott/forge-host",
    head: "f00d001",
  });
  expect((await slot.findByTestId("sc-create-pr-status")).textContent).toContain(
    "A subthread is writing and opening the PR.",
  );
  // Only the thread's own branch gets it; the branch below has no pull request read.
  expect(slot.queryByRole("button", { name: "Create PR for scott/core-schema" })).toBeNull();
});

test("Commit sends the files the reader sees, onto the checked-out branch at the head seen", async () => {
  const { slot, of } = renderRow(stacked());
  await act(async () => (await slot.findByTestId("sc-commit-open")).click());
  const field = slot.getByTestId("sc-commit-message") as HTMLTextAreaElement;
  expect(document.activeElement).toBe(field);
  const confirm = slot.getByTestId("sc-commit-confirm") as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(field, "fix: route reads");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(slot.queryByTestId("sc-commit-branch")).toBeNull();
  await act(async () => confirm.click());
  await waitFor(() => expect(of("vcsAction")).toHaveLength(1));
  expect(of("vcsAction")[0]!.input).toEqual({
    threadId: "thread-a",
    action: {
      kind: "commit",
      branch: "scott/forge-host",
      message: "fix: route reads",
      paths: ["src/host/host.ts"],
    },
    expected: { head: "f00d001", target: "a41c9e2ffff" },
  });
});

test("a draft pull request has no Merge", async () => {
  const { slot } = renderRow(stacked());
  await slot.findByRole("button", { name: "Push scott/forge-host" });
  expect(slot.queryByRole("button", { name: "Merge #482" })).toBeNull();
});

test("opening a commit reads that commit's files, and only then", async () => {
  const { slot, of } = renderRow(stacked(), {
    patches: () => ({
      ok: true as const,
      value: {
        files: [
          {
            path: "src/server/router.ts",
            kind: "modified" as const,
            previousPath: null,
            patch: "",
            truncated: false,
          },
        ],
      },
    }),
  });
  const commit = await slot.findByRole("button", { name: /Route server reads to the owning host/ });
  expect(of("patches")).toHaveLength(0);
  await act(async () => commit.click());
  expect(await slot.findByText("router.ts")).toBeTruthy();
  expect(of("patches").map((call) => call.input)).toEqual([
    { threadId: "thread-a", source: { kind: "commit", commitId: "f00d001" } },
  ]);
});

/** Opens the stacked row's first commit's file, then presses Open in Review. */
async function jumpFromCommit(panel?: Partial<ExperimentalPanelController>) {
  const { slot } = renderRow(
    stacked(),
    {
      patches: () => ({
        ok: true as const,
        value: {
          files: [
            {
              path: "src/server/router.ts",
              kind: "modified" as const,
              previousPath: null,
              patch: "",
              truncated: false,
            },
          ],
        },
      }),
    },
    panel,
  );
  await act(async () =>
    (await slot.findByRole("button", { name: /Route server reads to the owning host/ })).click(),
  );
  await act(async () => (await slot.findByText("router.ts")).click());
  await act(async () => (await slot.findByTestId("sc-review-jump")).click());
  return slot;
}

test("a commit's open file opens the review beside the thread at that commit and file", async () => {
  const slot = await jumpFromCommit({ openTab: () => true });
  const key = changeKeySchema.parse("gh:smsunarto/bb-plugins:smsunarto:scott/forge-host");
  expect(slot.experimental_panelCalls).toEqual([
    {
      method: "openTab",
      options: {
        tab: { id: "review", context: { kind: "thread" }, availability: "action" },
        params: { key },
        title: "Review · scott/forge-host",
      },
    },
  ]);
  expect(slot.navigateCalls.filter((call) => call.method === "toPluginPanel")).toEqual([]);
});

test("with no side panel, a commit's open file jumps to the review page instead", async () => {
  const slot = await jumpFromCommit();
  // The commit is on the thread's own branch, so the jump takes the row's key.
  expect(slot.navigateCalls.at(-1)).toMatchObject({
    method: "toPluginPanel",
    path: "source-control",
    options: {
      subPath: reviewPath({
        key: changeKeySchema.parse("gh:smsunarto/bb-plugins:smsunarto:scott/forge-host"),
        tab: "commits",
        commit: "f00d001",
        path: "src/server/router.ts",
      }),
    },
  });
});

test("opening an uncommitted file reads the uncommitted patches, and only then", async () => {
  const { slot, of } = renderRow(stacked());
  const file = await slot.findByRole("button", { name: /host\.ts/ });
  expect(of("patches")).toHaveLength(0);
  await act(async () => file.click());
  await waitFor(() => expect(of("patches")).toHaveLength(1));
  expect(of("patches")[0]!.input).toEqual({
    threadId: "thread-a",
    source: { kind: "uncommitted" },
  });
  expect(await slot.findByText(/no uncommitted change now/)).toBeTruthy();
});

// ── Status everywhere ──────────────────────────────────────────────────

const segment = app.threadContextSegments.find((registration) => registration.id === "change")!;

/** Board B's change: a draft #482 with 2 checks running, 9 passed, and 3 files uncommitted. */
function boardB(): ThreadChange {
  const row = checkout("scott/forge-host", "Route gh through the checkout host");
  if (row.state !== "checkout" || !row.local.read || !row.forge.read?.value)
    throw new Error("fixture");
  row.local.read.value = local("scott/forge-host", {
    uncommitted: [
      { path: "a.ts", kind: "modified" },
      { path: "b.ts", kind: "modified" },
      { path: "c.ts", kind: "added" },
    ],
    stacks: [
      {
        key: "scott/forge-host",
        branches: [branchOf("scott/forge-host", { status: "pushed", push: "none", ahead: 0 })],
      },
    ],
  });
  row.forge.read.value = { ...row.forge.read.value, checks: { passed: 9, failed: 0, pending: 2 } };
  return row;
}

function renderStrip(
  row: ThreadChange,
  segments: { key: string; pluginId: string }[] = [],
  forgeResults: (ForgeResult | Promise<ForgeResult>)[] = [],
) {
  const forgeCalls: unknown[] = [];
  const shipCalls: unknown[] = [];
  const props = {
    threadId: "thread-a",
    projectId: "proj",
    environment: { id: "env" },
    segments: [{ key: "source-control/change", pluginId: "source-control" }, ...segments],
    isExpanded: false,
    onToggle: () => undefined,
    toggleRef: () => undefined,
    collapseRef: () => undefined,
  };
  const options = {
    experimental_rpcContract: sourceControlContract,
    rpc: {
      // A fresh copy per read, so a test can change the row and invalidate.
      changeForThread: () => ({ "thread-a": structuredClone(row) }),
      forgeAction: (input: unknown) => {
        forgeCalls.push(input);
        return forgeResults[forgeCalls.length - 1] ?? { status: "done" as const };
      },
      shipThread: (input: unknown) => {
        shipCalls.push(input);
        return { ok: true as const };
      },
    } as Rpc,
  };
  return {
    summary: renderSlot({ component: segment.summary }, props, options),
    action: renderSlot({ component: segment.action! }, props, options),
    forgeCalls,
    shipCalls,
  };
}

test("strip, tab header and the sidebar's row say the same for one Change", async () => {
  const { threadStatus } = await import("../core/status.ts");
  const row = boardB();
  const { slot } = renderRow(row);
  const strip = renderStrip(row);

  // The tab header, as board B heads it: state and title, then branch, number, commits and size.
  // The ship path is the review page's; the forge line would repeat the chip.
  const line = await slot.findByTestId("sc-local-line");
  expect(line.textContent).toContain("· #482 · 3 commits");
  expect(line.textContent).toContain("+412−96");
  expect(slot.queryByTestId("sc-ship-path")).toBeNull();
  expect(slot.queryByTestId("sc-forge-line")?.textContent ?? "").not.toMatch(/#482|checks/);
  expect(slot.getByRole("link", { name: "Open #482 on GitHub" })).toBeTruthy();
  expect(slot.getByTestId("sc-chips").textContent).toBe("2 checks running");

  // The strip: board B's words.
  expect((await strip.summary.findByTestId("sc-strip")).textContent).toBe(
    "3 uncommittedDraft #4822 checks runningMerge",
  );
  expect(await strip.action.findByTestId("sc-strip-mark-ready")).toBeTruthy();

  // The sidebar's row is the same derivation, served by statusForThread.
  const status = threadStatus(row);
  expect(status).toMatchObject({
    state: "change",
    pullRequest: { number: 482, state: "draft" },
    line: "Draft · 2 checks running",
    chips: [{ label: "2 checks running", tone: "warning" }],
  });
  expect(slot.getByTestId("sc-pr-chip").textContent).toBe("Draft");
});

test("the pull request chip's menu marks a draft ready, and Escape closes the menu, not the page", async () => {
  const left: string[] = [];
  // bb leaves the page on an Escape no overlay handled: one not marked defaultPrevented.
  const leave = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !event.defaultPrevented) left.push(event.key);
  };
  document.addEventListener("keydown", leave);
  const { slot, of } = renderRow(boardB());
  const chip = await slot.findByTestId("sc-pr-chip");
  act(() => {
    chip.focus();
    fireEvent.keyDown(chip, { key: "Enter" });
  });
  expect(screen.getByRole("menuitem", { name: "Mark ready for review" })).toBeTruthy();
  act(() => void fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(left).toEqual([]);
  document.removeEventListener("keydown", leave);

  act(() => {
    chip.focus();
    fireEvent.keyDown(chip, { key: "Enter" });
  });
  const item = screen.getByTestId("sc-draft-toggle");
  act(() => {
    item.focus();
    fireEvent.keyDown(item, { key: "Enter" });
  });
  await waitFor(() => expect(of("forgeAction")).toHaveLength(1));
  expect(of("forgeAction")[0]!.input).toMatchObject({ action: { kind: "setDraft", draft: false } });
  expect(screen.queryByRole("menu")).toBeNull();
});

test("the pull request chip's menu confirms before closing the pull request", async () => {
  const { slot, of } = renderRow(boardB());
  const chip = await slot.findByTestId("sc-pr-chip");
  act(() => {
    chip.focus();
    fireEvent.keyDown(chip, { key: "Enter" });
  });
  const item = screen.getByTestId("sc-close-pr");
  expect(item.textContent).toBe("Close pull request");
  act(() => {
    item.focus();
    fireEvent.keyDown(item, { key: "Enter" });
  });
  // Choosing Close opens a confirmation dialog without calling forgeAction yet.
  const dialog = await screen.findByTestId("sc-close-pr-dialog");
  expect(of("forgeAction")).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByTestId("sc-close-pr-dialog")).toBeNull());
  expect(of("forgeAction")).toHaveLength(0);

  // Opening again and confirming sends the close action.
  act(() => {
    chip.focus();
    fireEvent.keyDown(chip, { key: "Enter" });
  });
  act(() => {
    const closeItem = screen.getByTestId("sc-close-pr");
    closeItem.focus();
    fireEvent.keyDown(closeItem, { key: "Enter" });
  });
  await screen.findByTestId("sc-close-pr-dialog");
  expect(dialog).toBeTruthy();
  fireEvent.click(screen.getByTestId("sc-close-pr-confirm"));
  await waitFor(() => expect(of("forgeAction")).toHaveLength(1));
  expect(of("forgeAction")[0]!.input).toMatchObject({
    action: { kind: "close" },
    expected: { number: 482, head: "c0ffee" },
  });
});

test("a pull request that conflicts with its base says so before its failed checks, everywhere", async () => {
  const { threadStatus } = await import("../core/status.ts");
  const row = boardB();
  if (row.state !== "checkout" || !row.forge.read?.value) throw new Error("fixture");
  row.forge.read.value = {
    ...row.forge.read.value,
    number: 156,
    isDraft: false,
    mergeable: "conflicting",
    checks: { passed: 5, failed: 4, pending: 0 },
  };
  const { slot } = renderRow(row);
  const strip = renderStrip(row, [{ key: "bb--git/changed-files", pluginId: "bb--git" }]);
  expect((await strip.summary.findByTestId("sc-strip")).textContent).toBe(
    "Local#156 conflicts4 checks failedMerge",
  );
  expect((await slot.findByTestId("sc-chips")).textContent).toBe(
    "Conflicts with main4 checks failed",
  );
  expect(threadStatus(row)).toMatchObject({ line: "Conflicts with main", sort: 0 });
});

test("the strip leaves the uncommitted count to bb's own changed-files segment when it shows", async () => {
  const strip = renderStrip(boardB(), [{ key: "bb--git/changed-files", pluginId: "bb--git" }]);
  expect((await strip.summary.findByTestId("sc-strip")).textContent).toBe(
    "LocalDraft #4822 checks runningMerge",
  );
});

test("the strip exposes truncated checks on activation and dismisses on Escape", async () => {
  const row = boardB();
  if (row.state !== "checkout" || !row.forge.read?.value) throw new Error("fixture");
  Object.assign(row.forge.read.value, {
    isDraft: false,
    baseRef: "base/".repeat(24),
    mergeable: "conflicting",
    checks: { passed: 0, failed: 2, pending: 4 },
  });
  const strip = renderStrip(row);
  const button = await strip.summary.findByRole("button", {
    name: /Open #482.*2 checks failed.*4 checks running/,
  });
  expect(button.tabIndex).toBe(0);
  fireEvent.click(button);
  expect((await screen.findByRole("tooltip")).textContent).toContain(
    "2 checks failed · 4 checks running",
  );
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
});

test.each(["closed", "merged"] as const)(
  "the %s strip exposes local conflicts and every check result on activation",
  async (state) => {
    const row = boardB();
    if (row.state !== "checkout" || !row.forge.read?.value || !row.local.read)
      throw new Error("fixture");
    row.local.read.value.conflicted = ["a.ts"];
    Object.assign(row.forge.read.value, {
      state,
      isDraft: false,
      checks: { passed: 3, failed: 2, pending: 4 },
    });
    const strip = renderStrip(row);
    const button = await strip.summary.findByTestId("sc-strip");
    expect(button.textContent).toContain("Local conflicts");
    expect(button.textContent).toContain("2 checks failed");
    const label = button.getAttribute("aria-label");
    expect(label).toContain("Conflicted · 2 checks failed · 4 checks running");
    expect(label).toContain("3 checks passed");
    fireEvent.click(button);
    expect((await screen.findByRole("tooltip")).textContent).toBe(label);
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  },
);

test("the strip gives readiness precedence over passing checks and respects terminal states", async () => {
  for (const [state, label] of [
    ["open", "Open #482"],
    ["merged", "Merged #482"],
    ["closed", "Closed #482"],
  ] as const) {
    const row = boardB();
    if (row.state !== "checkout" || !row.forge.read?.value) throw new Error("fixture");
    Object.assign(row.forge.read.value, {
      state,
      isDraft: false,
      mergeable: "mergeable",
      reviewDecision: "approved",
      checks: { passed: 3, failed: 0, pending: 0 },
    });
    const strip = renderStrip(row, [{ key: "bb--git/changed-files", pluginId: "bb--git" }]);
    const line = await strip.summary.findByTestId("sc-strip");
    expect(line.getAttribute("aria-label")).toContain(label);
    expect(line.textContent).not.toContain("Passed");
    expect(line.textContent?.includes("Ready")).toBe(state === "open");
    cleanup();
  }
});

test("the strip leaves Mark ready to bb's own pull request segment when it shows", async () => {
  const strip = renderStrip(boardB(), [
    { key: "bb--github-pr-status/pull-request", pluginId: "bb--github-pr-status" },
  ]);
  const summary = await strip.summary.findByTestId("sc-strip");
  expect(await strip.action.findByRole("link", { name: "Open #482 on GitHub" })).toBeTruthy();
  expect(summary.textContent).toContain("Draft #482");
  expect(strip.action.queryByTestId("sc-strip-mark-ready")).toBeNull();
});

test("Mark ready names the pull request and head the reader saw", async () => {
  const strip = renderStrip(boardB());
  const button = await strip.action.findByTestId("sc-strip-mark-ready");
  act(() => (button as HTMLButtonElement).click());
  await waitFor(() => expect(strip.forgeCalls).toHaveLength(1));
  expect(strip.forgeCalls[0]).toEqual({
    threadId: "thread-a",
    action: { kind: "setDraft", draft: false },
    expected: { number: 482, head: "c0ffee" },
  });
});

test("a successful Mark ready retry replaces the earlier failure's toast", async () => {
  const strip = renderStrip(
    boardB(),
    [],
    [{ status: "conflict", detail: "The pull request moved; look again." }],
  );
  const button = await strip.action.findByTestId("sc-strip-mark-ready");
  act(() => (button as HTMLButtonElement).click());
  // A short title; the pull request and the reason go in the description, which wraps.
  await waitFor(() =>
    expect(toasts.at(-1)).toMatchObject({
      kind: "error",
      message: "Couldn't mark ready",
      options: {
        id: "sc-strip-ready:thread-a",
        description: "#482: The pull request moved; look again.",
      },
    }),
  );
  act(() => (button as HTMLButtonElement).click());
  await waitFor(() => expect(strip.forgeCalls).toHaveLength(2));
  // Same id, so bb's toaster swaps the failure for the success.
  await waitFor(() =>
    expect(toasts.at(-1)).toMatchObject({
      kind: "success",
      message: "Marked ready",
      options: { id: "sc-strip-ready:thread-a", description: "#482" },
    }),
  );
});

test("Mark ready reports its retry even when GitHub's ready state unmounts the button first", async () => {
  const row = boardB();
  if (row.state !== "checkout" || !row.forge.read?.value) throw new Error("fixture");
  const write = deferred<ForgeResult>();
  const strip = renderStrip(
    row,
    [],
    [{ status: "conflict", detail: "Earlier refusal" }, write.promise],
  );
  const button = await strip.action.findByTestId("sc-strip-mark-ready");
  act(() => (button as HTMLButtonElement).click());
  await waitFor(() => expect(toasts.at(-1)?.message).toBe("Couldn't mark ready"));
  act(() => (button as HTMLButtonElement).click());
  await waitFor(() => expect(strip.forgeCalls).toHaveLength(2));
  // The server refreshes the pull request before it answers the write.
  row.forge.read.value = { ...row.forge.read.value, isDraft: false };
  await act(async () => strip.action.experimental_invalidateRpc(null));
  await waitFor(() => expect(strip.action.queryByTestId("sc-strip-mark-ready")).toBeNull());
  await act(async () => write.resolve({ status: "done" }));
  await waitFor(() =>
    expect(toasts.at(-1)).toMatchObject({
      kind: "success",
      message: "Marked ready",
      options: { id: "sc-strip-ready:thread-a", description: "#482" },
    }),
  );
});

test("the strip offers both actions for a fork's main targeting upstream/main", async () => {
  const branch = branchOf("main", { status: "pushed", push: "none", ahead: 0 });
  const strip = renderStrip(
    makeCheckoutChange({
      branch: "main",
      key: makeKey("main", "upstream/repo", "contributor"),
      workspace: makeWorkspace({
        branch,
        github: { repo: { owner: "upstream", name: "repo" }, headOwner: "contributor" },
        target: { ref: "upstream/main", head: "aaa111", behind: 0, base: null, lastFetched: null },
      }),
      pullRequest: null,
    }),
  );
  expect(await strip.action.findByTestId("sc-strip-create-pr")).toBeTruthy();
  expect(strip.action.getByTestId("sc-strip-ship-to-main")).toBeTruthy();
});

test("Create PR and Ship to main on a pushed branch with no pull request ask the thread's agent", async () => {
  const row = boardB();
  if (row.state !== "checkout") throw new Error("fixture");
  row.forge = { read: { value: null, at: Date.now() }, problem: null };
  const strip = renderStrip(row);
  // With no pull request number to name it, the strip names the branch.
  expect((await strip.summary.findByTestId("sc-strip")).getAttribute("aria-label")).toBe(
    "Pushed, no pull request · scott/forge-host · 3 uncommitted",
  );
  const createPr = await strip.action.findByTestId("sc-strip-create-pr");
  const shipToMain = await strip.action.findByTestId("sc-strip-ship-to-main");
  expect(strip.action.queryByTestId("sc-strip-mark-ready")).toBeNull();
  act(() => (createPr as HTMLButtonElement).click());
  await waitFor(() =>
    expect(strip.shipCalls).toEqual([
      {
        threadId: "thread-a",
        expected: {
          hostId: "host-a",
          path: "/work/scott/forge-host",
          branch: "scott/forge-host",
          head: "c0ffee1",
        },
        mode: "create-pr",
      },
    ]),
  );
  // What it came to is bb's toast, naming the branch, not text beside the button.
  await waitFor(() =>
    expect(toasts.at(-1)).toMatchObject({
      kind: "success",
      message: "Asked the agent to create a PR.",
      options: { id: "sc-strip-ship:thread-a", description: "scott/forge-host" },
    }),
  );
  expect(strip.action.queryByText("Asked the agent to create a PR.")).toBeNull();
  act(() => (shipToMain as HTMLButtonElement).click());
  await waitFor(() =>
    expect(strip.shipCalls).toEqual([
      {
        threadId: "thread-a",
        expected: {
          hostId: "host-a",
          path: "/work/scott/forge-host",
          branch: "scott/forge-host",
          head: "c0ffee1",
        },
        mode: "create-pr",
      },
      {
        threadId: "thread-a",
        expected: {
          hostId: "host-a",
          path: "/work/scott/forge-host",
          branch: "scott/forge-host",
          head: "c0ffee1",
        },
        mode: "ship-to-main",
      },
    ]),
  );
  await waitFor(() =>
    expect(toasts.at(-1)).toMatchObject({
      kind: "success",
      message: "Asked the agent to ship to main.",
      options: { id: "sc-strip-ship:thread-a", description: "scott/forge-host" },
    }),
  );
});

/** A press the browser may not turn into a focus change, so a phone keeps the composer's keyboard up. */
function expectPressKeepsFocus(control: HTMLElement) {
  expect(fireEvent.pointerDown(control)).toBe(false);
  expect(fireEvent.mouseDown(control)).toBe(false);
}

test("pressing the strip's Create PR, Ship to main, and Mark ready leaves focus in the composer", async () => {
  const row = boardB();
  if (row.state !== "checkout") throw new Error("fixture");
  row.forge = { read: { value: null, at: Date.now() }, problem: null };
  const pushed = renderStrip(row);
  const createPr = await pushed.action.findByTestId("sc-strip-create-pr");
  const shipToMain = await pushed.action.findByTestId("sc-strip-ship-to-main");
  expectPressKeepsFocus(createPr);
  expectPressKeepsFocus(shipToMain);
  act(() => (shipToMain as HTMLButtonElement).click());
  await waitFor(() => expect(pushed.shipCalls).toHaveLength(1));
  cleanup();
  const draft = renderStrip(boardB());
  const ready = await draft.action.findByTestId("sc-strip-mark-ready");
  expectPressKeepsFocus(ready);
  act(() => (ready as HTMLButtonElement).click());
  await waitFor(() => expect(draft.forgeCalls).toHaveLength(1));
});

test("the strip offers no Create PR or Ship to main before GitHub answers or once a pull request exists", async () => {
  const row = boardB();
  if (row.state !== "checkout") throw new Error("fixture");
  row.forge = { read: null, problem: null };
  const unread = renderStrip(row);
  await unread.summary.findByTestId("sc-strip");
  expect(unread.action.queryByTestId("sc-strip-create-pr")).toBeNull();
  expect(unread.action.queryByTestId("sc-strip-ship-to-main")).toBeNull();
  const drafted = renderStrip(boardB());
  await drafted.action.findByTestId("sc-strip-mark-ready");
  expect(drafted.action.queryByTestId("sc-strip-create-pr")).toBeNull();
  expect(drafted.action.queryByTestId("sc-strip-ship-to-main")).toBeNull();
});

test("the strip hides for a thread with no Change of its own", async () => {
  const { useStripVisible } = await import("./composer-strip.tsx");
  const visible: boolean[] = [];
  function Probe({ row }: { row: ThreadChange }) {
    visible.push(
      useStripVisible({ threadId: "thread-a", projectId: "proj", environment: { id: "env" } }),
    );
    void row;
    return null;
  }
  const none: ThreadChange = { state: "none", reason: "This thread has no project environment." };
  renderSlot(
    { component: Probe },
    { row: none },
    {
      experimental_rpcContract: sourceControlContract,
      rpc: { changeForThread: () => ({ "thread-a": none }) } as Rpc,
    },
  );
  await waitFor(() => expect(visible.length).toBeGreaterThan(1));
  expect(visible.at(-1)).toBe(false);
  expect(segment.useVisible).toBe(useStripVisible);
});

test("the chat card's chip and the composer strip say the same thing from one summary", async () => {
  const { changeState, summarize } = await import("../core/status.ts");
  const { ChangeDirective } = await import("./chat-card.tsx");
  const pushedNoPr = checkout("scott/pushed", null);
  if (pushedNoPr.state !== "checkout" || !pushedNoPr.local.read) throw new Error("fixture");
  pushedNoPr.local.read.value = local("scott/pushed", {
    stacks: [
      {
        key: "scott/pushed",
        branches: [branchOf("scott/pushed", { status: "pushed", push: "none", ahead: 0 })],
      },
    ],
  });
  // One commit ahead of its remote: the strip used to say "Pushed" here.
  const ahead = checkout("scott/ahead", null);
  if (ahead.state !== "checkout" || !ahead.local.read) throw new Error("fixture");
  ahead.local.read.value = local("scott/ahead", {
    stacks: [
      {
        key: "scott/ahead",
        branches: [branchOf("scott/ahead", { status: "ahead", push: "push", ahead: 2 })],
      },
    ],
  });
  const cases: [ThreadChange, string, string][] = [
    [pushedNoPr, "Pushed", "Pushed, no pull request"],
    [ahead, "Unpushed", "Unpushed"],
    [boardB(), "Draft", "Draft #482"],
  ];
  for (const [row, chip, lead] of cases) {
    if (row.state !== "checkout") throw new Error("fixture");
    const summary = summarize(row)!;
    const strip = renderStrip(row);
    expect(
      (await strip.summary.findByTestId("sc-strip")).getAttribute("aria-label")?.startsWith(lead),
    ).toBe(true);
    const detail = makeChangeDetail({
      row: makeChangeRow({
        key: row.key!,
        title: "A change",
        branch: row.branch!,
        number: summary.pullRequest?.number ?? null,
        author: null,
        state: summary.pullRequest ? "draft" : "local",
        hostId: "host-a",
        sort: 0,
        updatedAt: null,
      }),
      head: "c0ffee",
      files: null,
      additions: null,
      deletions: null,
      status: changeState(summary),
    });
    const card = renderSlot(
      { component: ChangeDirective },
      {
        attributes: { key: encodeURIComponent(row.key!), revision: "c0ffee" },
        source: "",
        message: { id: "m1", threadId: "thread-a", turnId: null, projectId: null },
        openWorkspaceFile: null,
      },
      {
        experimental_rpcContract: sourceControlContract,
        pluginId: "source-control",
        rpc: {
          changeDetail: ({ keys }: { keys: string[] }) => mapKeys(keys, detail),
          checksForChange: ({ keys }: { keys: string[] }) =>
            mapKeys(keys, { read: null, problem: null }),
          reviewForChange: () => ({}),
        } as never,
      },
    );
    const header = await card.findByTestId("sc-card");
    expect(header.textContent!.startsWith(chip)).toBe(true);
    cleanup();
  }
});

function plainGit(): ThreadChange {
  const row = stacked();
  if (row.state !== "checkout" || !row.local.read) throw new Error("fixture");
  row.local.read.value = { ...row.local.read.value, provider: "git" };
  return row;
}

async function headerItems(rows: Record<string, ThreadChange>) {
  const { headerActionItem, useHeaderActionData } = await import("./thread-info.tsx");
  const ids = Object.keys(rows);
  const shown: { current: ReturnType<typeof useHeaderActionData> | null } = { current: null };
  function Probe() {
    const data = useHeaderActionData({ threadIds: ids, experimental_threads: [] });
    useLayoutEffect(() => {
      shown.current = data;
    });
    return null;
  }
  const opened: unknown[] = [];
  const slot = renderSlot({ component: Probe }, {} as never, {
    experimental_rpcContract: sourceControlContract,
    rpc: {
      changeForThread: ({ keys }: { keys: string[] }) =>
        Object.fromEntries(keys.map((key) => [key, rows[key]])),
    } as Rpc,
  });
  await waitFor(() => expect(Object.keys(shown.current ?? {})).toHaveLength(ids.length));
  slot.unmount();
  const item = (id: string) =>
    headerActionItem({
      thread: { id },
      data: shown.current,
      panel: { toggleTab: (options: unknown) => opened.push(options) },
    } as never);
  return { item, opened };
}

test("the header button shows only for a thread with a checkout, says where its Change stands, and toggles the tab", async () => {
  const { SOURCE_CONTROL_TAB } = await import("./thread-info.tsx");
  const registration = app.threadActions.find((each) => each.id === "open")!;
  expect(registration).toMatchObject({ placement: "header", title: "Source Control" });
  const unread = checkout("scott/unread", null);
  if (unread.state !== "checkout") throw new Error("fixture");
  unread.local = { read: null, problem: null };
  const { item, opened } = await headerItems({
    "thread-draft": stacked(),
    "thread-local": checkout("scott/local", null),
    "thread-unread": unread,
    "thread-none": { state: "none", reason: "No checkout" },
  });
  expect(item("thread-none")).toBeNull();
  // A pull request: its number, then what it waits on. The menu row keeps the verb.
  expect(item("thread-draft")).toMatchObject({
    label: "#482 · Draft",
    detail: "View in Source Control",
  });
  expect(item("thread-local")?.label).toBe("Unpushed");
  // Nothing read to describe: the button says only what it does.
  expect(item("thread-unread")).toMatchObject({ label: "View in Source Control" });
  expect(item("thread-unread")?.detail).toBeUndefined();
  item("thread-draft")!.run({ requestRename: () => {} });
  expect(opened).toEqual([{ tab: SOURCE_CONTROL_TAB }]);
});

/** `checkout()` on a branch with commits, its push status set and its pull request, if any, changed. */
function headerState(
  status: Branch["status"],
  pr: { state: "open" | "merged" | "closed"; isDraft: boolean } | null,
): ThreadChange {
  const name = `scott/${status}`;
  const row = checkout(name, pr ? "A change" : null);
  if (row.state !== "checkout" || !row.local.read) throw new Error("fixture");
  row.local.read.value = local(name, {
    stacks: [{ key: name, branches: [branchOf(name, { status, push: "none" })] }],
  });
  if (pr && row.forge.read?.value) row.forge.read.value = { ...row.forge.read.value, ...pr };
  return row;
}

test("the header button draws one icon in every state", async () => {
  const unread = checkout("scott/unread", null);
  if (unread.state !== "checkout") throw new Error("fixture");
  unread.local = { read: null, problem: null };
  // Each state's thread id, and the label its header button reads.
  const states: Record<string, [ThreadChange, string]> = {
    unpushed: [headerState("ahead", null), "Unpushed"],
    pushed: [headerState("pushed", null), "Pushed, no pull request"],
    draft: [headerState("pushed", { state: "open", isDraft: true }), "#482 · Draft"],
    open: [headerState("pushed", { state: "open", isDraft: false }), "#482 · Review requested"],
    merged: [headerState("integrated", { state: "merged", isDraft: false }), "#482 · Merged"],
    closed: [headerState("pushed", { state: "closed", isDraft: false }), "#482 · Closed"],
    unread: [unread, "View in Source Control"],
  };
  const { item } = await headerItems(
    Object.fromEntries(Object.entries(states).map(([id, [row]]) => [id, row])),
  );
  // bb 0.51 draws a header action as its icon, then its label, in this row.
  const actions = document.createElement("div");
  actions.setAttribute("data-thread-header-workflow-actions", "");
  document.body.append(actions);
  const scripts = await mountPluginContentScripts(app, { pluginId: "source-control" });
  for (const [id, [, label]] of Object.entries(states)) {
    const action = item(id)!;
    expect(action).toMatchObject({ label, icon: "GitBranch" });
    const button = document.createElement("button");
    button.innerHTML = `<svg data-icon-root aria-hidden="true"></svg>`;
    button.append(label);
    actions.replaceChildren(button);
    // Let any content script's observer see the new button.
    await new Promise((settle) => setTimeout(settle, 0));
    expect([id, button.querySelectorAll("svg").length]).toEqual([id, 1]);
  }
  await scripts.lifecycle.dispose();
  actions.remove();
});

test("a long header label is cut to fit, keeps its state word, and gives the whole status in its tooltip", async () => {
  const { HEADER_LABEL, HEADER_LABEL_MAX } = await import("./thread-info.tsx");
  const base = `release/${"resize-checkout-header-".repeat(9)}verification`;
  const conflicting = headerState("pushed", { state: "open", isDraft: false });
  if (conflicting.state !== "checkout" || !conflicting.forge.read?.value)
    throw new Error("fixture");
  conflicting.forge.read.value = {
    ...conflicting.forge.read.value,
    mergeable: "conflicting",
    baseRef: base,
  };
  const busy = headerState("pushed", { state: "open", isDraft: true });
  if (busy.state !== "checkout" || !busy.forge.read?.value) throw new Error("fixture");
  busy.forge.read.value = {
    ...busy.forge.read.value,
    number: 48213,
    checks: { passed: 0, failed: 0, pending: 12 },
  };
  const { item } = await headerItems({ conflicting, busy });
  const cases: [string, string, string][] = [
    ["conflicting", "#482 · Conflicts with ", `#482 · Conflicts with ${base}`],
    ["busy", "#48213 · Draft · ", "#48213 · Draft · 12 checks running"],
  ];
  for (const [id, kept, whole] of cases) {
    const action = item(id)!;
    expect(Array.from(action.label).length).toBeLessThanOrEqual(HEADER_LABEL_MAX);
    expect(action.label.startsWith(kept)).toBe(true);
    expect(action.label.endsWith("…")).toBe(true);
    expect(action.detail).toBe(`${HEADER_LABEL}: ${whole}`);
  }
});

test("a header switched to a thread it has shown keeps its action before bb publishes the id", async () => {
  const { headerActionItem, useHeaderActionData } = await import("./thread-info.tsx");
  const reads: string[][] = [];
  const shown: { current: ReturnType<typeof useHeaderActionData> | null } = { current: null };
  function Probe({ ids }: { ids: string[] }) {
    const data = useHeaderActionData({ threadIds: ids, experimental_threads: [] });
    useLayoutEffect(() => {
      shown.current = data;
    });
    return null;
  }
  const rows: Record<string, ThreadChange> = {
    "thread-shown": stacked(),
    "thread-plain": { state: "none", reason: "No checkout" },
  };
  const slot = renderSlot(
    { component: Probe },
    { ids: ["thread-shown", "thread-plain"] } as never,
    {
      experimental_rpcContract: sourceControlContract,
      rpc: {
        changeForThread: ({ keys }: { keys: string[] }) => {
          reads.push(keys);
          return Object.fromEntries(keys.map((key) => [key, rows[key]]));
        },
      } as Rpc,
    },
  );
  await waitFor(() => expect(shown.current?.["thread-shown"]).toBeTruthy());
  slot.unmount();
  // The header now shows another thread; bb has not published its id yet, so data lacks it.
  const input = (id: string) => ({ thread: { id }, data: {}, panel: {} }) as never;
  expect(headerActionItem(input("thread-shown"))?.label).toBe("#482 · Draft");
  expect(headerActionItem(input("thread-plain"))).toBeNull();
  expect(headerActionItem(input("thread-never-shown"))).toBeNull();
  // Fresh data still wins over the last answer.
  expect(
    headerActionItem({
      thread: { id: "thread-shown" },
      data: { "thread-shown": null },
      panel: {},
    } as never),
  ).toBeNull();
  expect(reads.flat().toSorted()).toEqual(["thread-plain", "thread-shown"]);
});

test("a plain git checkout has no operation history", async () => {
  const { slot } = renderRow(plainGit());
  await slot.findByRole("button", { name: "Push scott/forge-host" });
  expect(slot.queryByTestId("sc-history")).toBeNull();
});

const WATCH = {
  ref: { owner: "smsunarto", repo: "bb-plugins", number: 482 },
  account: "smsunarto",
  url: "https://github.com/smsunarto/bb-plugins/pull/482",
  title: "Route gh through the checkout host",
  state: "open" as const,
  mergeState: "BEHIND",
  checks: {
    headRefOid: "c0ffee1",
    checks: [
      { id: "run:1", name: "lint", state: "failure" as const, detailsUrl: null },
      { id: "run:2", name: "test", state: "success" as const, detailsUrl: null },
    ],
  },
  polledAt: iso(1),
  error: null,
  ended: false,
};

function renderBanner(watches: unknown[], stops: unknown[]) {
  const banner = app.composerCustomizations.find((each) => each.id === "pr-watch")!.banners![0]!;
  return renderSlot(banner as never, {} as never, {
    experimental_rpcContract: sourceControlContract,
    composer: { scope: { kind: "thread", threadId: "thread-a" } as never },
    rpc: {
      prWatches: ({ keys }: { keys: string[] }) =>
        Object.fromEntries(keys.map((key) => [key, { watches }])),
      stopPrWatch: (input: unknown) => {
        stops.push(input);
        return { stopped: true };
      },
    } as Rpc,
  });
}

test("the composer banner shows each watched pull request's checks, and Unwatch stops it", async () => {
  const stops: unknown[] = [];
  const slot = renderBanner([WATCH], stops);
  const row = await slot.findByRole("button", { name: /Show checks$/ });
  expect(row.textContent).toContain("lint failing · Behind base");
  await act(async () => row.click());
  expect(slot.getByRole("list", { name: "2 checks on smsunarto/bb-plugins#482" })).toBeTruthy();
  await act(async () =>
    slot.getByRole("button", { name: "Unwatch smsunarto/bb-plugins#482" }).click(),
  );
  await waitFor(() => expect(stops).toEqual([{ threadId: "thread-a", ref: WATCH.ref }]));
});

test("pressing the banner's checks toggle or Unwatch leaves focus in the composer", async () => {
  const stops: unknown[] = [];
  const slot = renderBanner([WATCH], stops);
  const toggle = await slot.findByRole("button", { name: /Show checks$/ });
  expectPressKeepsFocus(toggle);
  await act(async () => toggle.click());
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  const unwatch = slot.getByRole("button", { name: "Unwatch smsunarto/bb-plugins#482" });
  expectPressKeepsFocus(unwatch);
  await act(async () => unwatch.click());
  await waitFor(() => expect(stops).toHaveLength(1));
  // Opening GitHub leaves bb, so its link takes the press as usual.
  expect(fireEvent.mouseDown(slot.getByRole("link", { name: /^Open .* on GitHub$/ }))).toBe(true);
});

test("a thread that watches nothing draws no banner", async () => {
  const slot = renderBanner([], []);
  await new Promise((settle) => setTimeout(settle, 30));
  expect(slot.queryByTestId("sc-pr-watch")).toBeNull();
});

test("with the host offline, every host-bound control is off and says why", async () => {
  const kinds = (root: ParentNode) =>
    [...root.querySelectorAll("[data-host-bound]")]
      .map((node) => node.getAttribute("data-host-bound"))
      .toSorted();
  const online = renderRow(stacked());
  await online.slot.findAllByTestId("sc-branch");
  const drawn = kinds(document);
  // Every host-bound control but Create PR, which the fixture's branches do not offer.
  expect(new Set(drawn)).toEqual(new Set(["pull", "commit", "push", "branch-menu"]));
  cleanup();
  const row = stacked();
  if (row.state !== "checkout") throw new Error("fixture");
  row.local.problem = { kind: "host-offline", host: row.placement.hostName };
  const { slot, of } = renderRow(row);
  await slot.findAllByTestId("sc-branch");
  expect(kinds(document)).toEqual(drawn);
  for (const control of document.querySelectorAll<HTMLButtonElement>("[data-host-bound]"))
    expect(control.disabled).toBe(true);
  expect(slot.getAllByText(offlineReason(row.placement.hostName)).length).toBeGreaterThan(0);
  expect(of("vcsAction")).toHaveLength(0);
  // Create PR, on a branch GitHub has no pull request for.
  cleanup();
  row.forge = { read: { value: null, at: Date.now() }, problem: null };
  renderRow(row);
  const create = await waitFor(() => {
    const node = document.querySelector<HTMLButtonElement>("[data-host-bound=createPullRequest]");
    if (!node) throw new Error("no Create PR");
    return node;
  });
  expect(create.disabled).toBe(true);
  // Its reason, as a keyboard reader gets it: the tooltip on the span around it.
  fireEvent.keyDown(document, { key: "Tab" });
  act(() => create.parentElement!.focus());
  await waitFor(() => {
    const tip = create.parentElement!.getAttribute("aria-describedby");
    expect(document.getElementById(tip ?? "")?.textContent).toBe(
      offlineReason(row.placement.hostName),
    );
  });
});

test("a leftover GitButler branch saved from an earlier visit is not painted while the read is on its way", async () => {
  const saved = checkout("gitbutler/workspace", null);
  if (saved.state !== "checkout" || !saved.local.read) throw new Error("fixture");
  saved.readOnly = true;
  saved.local.read.value = local("gitbutler/workspace");
  // As stored: the tab read it back in a new window.
  localStorage.setItem(
    "source-control:snapshot:v1",
    JSON.stringify({ "thread-a": { row: saved, savedAt: Date.now() } }),
  );
  const reason = "This thread's checkout is still on an old GitButler branch.";
  const read = deferred<ThreadChange>();
  const slot = renderSlot(
    tab,
    { threadId: "thread-a", environment: { id: "env" } },
    {
      experimental_rpcContract: sourceControlContract,
      rpc: { changeForThread: async () => ({ "thread-a": await read.promise }) },
    },
  );
  expect(slot.getByTestId("sc-loading")).toBeTruthy();
  expect(slot.container.textContent).not.toContain("gitbutler");
  await act(async () => read.resolve({ state: "none", reason }));
  expect(await slot.findByText(reason)).toBeTruthy();
  for (const id of ["sc-ready", "sc-branch", "sc-pr-chip", "sc-local-line"])
    expect(slot.queryByTestId(id)).toBeNull();
  expect(slot.queryByRole("button")).toBeNull();
});

test("the line under the branch name never wraps: the repository name is what gets cut", async () => {
  const row = checkout("scott/route-gh", null);
  if (row.state !== "checkout" || !row.local.read) throw new Error("fixture");
  const { slot } = renderRow(row);
  const line = await slot.findByTestId("sc-local-line");
  expect(line.classList).not.toContain("flex-wrap");
  expect(line.classList).toContain("whitespace-nowrap");
  const [repository, ...counts] = [...line.children];
  expect(repository!.classList).toContain("min-w-0");
  expect(repository!.lastElementChild!.classList).toContain("truncate");
  expect(counts.length).toBeGreaterThan(0);
  for (const each of counts) expect(each.classList).toContain("shrink-0");
});

test("the strip links to the PR with or without the host segment", async () => {
  const row = readyToMerge();
  if (row.state !== "checkout" || !row.forge.read?.value) throw new Error("fixture");
  const own = renderStrip(row);
  const link = await own.action.findByRole("link", { name: "Open #482 on GitHub" });
  expect(link.getAttribute("href")).toBe(row.forge.read.value.url);
  cleanup();
  const host = renderStrip(row, [
    { key: "bb--github-pr-status/pull-request", pluginId: "bb--github-pr-status" },
  ]);
  await host.summary.findByTestId("sc-strip");
  expect(
    (await host.action.findByRole("link", { name: "Open #482 on GitHub" })).getAttribute("href"),
  ).toBe(row.forge.read.value.url);
});
