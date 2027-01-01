// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect, type ComponentType } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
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
  makeChangeReview,
  makeCheckoutChange,
  makeKey,
  makePullRequest,
  makeWorkspace,
  mapKeys,
} from "../../test/builders.ts";
import { installJsdomShims } from "../../test/jsdom.ts";
import type { Branch, ForgeResult, ThreadChange, WorkspaceValue } from "../core/change.ts";
import { changeKeySchema } from "../core/ids.ts";
import { reviewPath } from "../core/review.ts";
import { sourceControlContract } from "../contract/rpc.ts";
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
      rpc: {
        changeForThread: () => ({ "thread-a": row }),
        reviewForChange: ({ keys }: { keys: readonly string[] }) =>
          mapKeys(keys, makeChangeReview()),
        ...recorded,
      } as Rpc,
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

test("a leftover GitButler branch saved from an earlier visit is not painted while the read is on its way", async () => {
  const saved = checkout("gitbutler/workspace", null);
  if (saved.state !== "checkout" || !saved.local.read) throw new Error("fixture");
  saved.readOnly = true;
  saved.local.read.value = local("gitbutler/workspace");
  // As stored: the tab read it back in a new window.
  localStorage.setItem(
    "source-control:snapshot:v2",
    JSON.stringify({ "thread-a": { row: saved, savedAt: Date.now() } }),
  );
  const reason = "This checkout is on an old GitButler branch.";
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
