// @vitest-environment jsdom
import { afterEach, expect, test } from "vite-plus/test";
import { cleanup, waitFor } from "@testing-library/react";
import {
  makeBranch,
  makeChangeDetail,
  makeChangeRow,
  makeCheckoutChange,
  makeKey,
  makeWorkspace,
  mapKeys,
  type CheckoutChange as Checkout,
} from "../../test/builders.ts";
import { renderSourceControl } from "../../test/review-harness.ts";
import type { Branch, ThreadChange, WorkspaceValue } from "../core/change.ts";
import type { ChangeDetail } from "../core/review.ts";
import { canShip, changeState, summarize } from "../core/status.ts";
import { ChangeDirective } from "./chat-card.tsx";

afterEach(cleanup);

const BRANCH = "scott/forge-host";
const KEY = makeKey(BRANCH);

const branch = (overrides: Partial<Branch> = {}): Branch =>
  makeBranch({ name: BRANCH, ...overrides });

const workspace = (overrides: Partial<WorkspaceValue> = {}): WorkspaceValue =>
  makeWorkspace({ branch: branch(), ...overrides });

/** A thread's row: on its branch, or with no branch of its own when `own` is false. */
const row = (value: WorkspaceValue, own = true, pullRequest: unknown = null): Checkout =>
  makeCheckoutChange({
    branch: own ? BRANCH : null,
    key: own ? KEY : null,
    workspace: value,
    pullRequest: pullRequest as never,
  });

const files = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    path: `src/${index}.ts`,
    kind: "modified" as const,
  }));

const detailOf = (thread: Checkout): ChangeDetail =>
  makeChangeDetail({
    row: makeChangeRow({
      key: KEY,
      title: "Move gh to the host",
      branch: BRANCH,
      author: null,
      state: "local",
      hostId: "host-a",
      sort: 0,
      updatedAt: null,
    }),
    files: null,
    additions: null,
    deletions: null,
    status: changeState(summarize(thread)!),
  });

/** `::source-control` alone in a reply of `thread-a`, whose row is `thread`. */
function renderThread(thread: ThreadChange, attributes: Record<string, string> = {}) {
  const shipped: unknown[] = [];
  const slot = renderSourceControl(
    ChangeDirective,
    {
      attributes,
      source: "::source-control",
      message: { id: "m1", threadId: "thread-a", turnId: null, projectId: null },
      openWorkspaceFile: null,
    },
    {
      changeForThread: () => ({ "thread-a": thread }),
      changeDetail: ({ keys }: { keys: readonly string[] }) =>
        mapKeys(
          keys,
          thread.state === "checkout"
            ? detailOf(thread)
            : { state: "missing" as const, problem: null },
        ),
      checksForChange: ({ keys }: { keys: readonly string[] }) =>
        mapKeys(keys, { read: null, problem: null }),
      reviewForChange: () => ({}),
      legacyChange: ({ keys }: { keys: readonly string[] }) =>
        mapKeys(keys, (key) =>
          key === "pr:smsunarto/bb-plugins#482"
            ? { key: KEY, problem: null }
            : { key: null, problem: "GitHub has no such pull request." },
        ),
      shipThread: (input: unknown) => {
        shipped.push(input);
        return { ok: true as const };
      },
    } as never,
  );
  return { slot, shipped };
}

test("a hand-written directive shows the thread's own Change with Create PR and Ship to main", async () => {
  const { slot, shipped } = renderThread(row(workspace({ uncommitted: files(3) })));
  const card = await slot.findByTestId("sc-card");
  expect(card.getAttribute("data-key")).toBe(KEY);
  // The checkout's uncommitted files may be another thread's: a thread with commits is not shown them.
  expect(card.textContent).not.toContain("uncommitted");
  slot.getByTestId("sc-card-create-pr").click();
  await waitFor(() =>
    expect(shipped).toEqual([
      {
        threadId: "thread-a",
        expected: { hostId: "host-a", path: "/work/bb-plugins", branch: BRANCH, head: "c0ffee1" },
        mode: "create-pr",
      },
    ]),
  );
  expect(await slot.findByText("Asked the agent to create a PR.")).toBeTruthy();
  slot.getByTestId("sc-card-ship-to-main").click();
  await waitFor(() =>
    expect(shipped).toEqual([
      {
        threadId: "thread-a",
        expected: { hostId: "host-a", path: "/work/bb-plugins", branch: BRANCH, head: "c0ffee1" },
        mode: "create-pr",
      },
      {
        threadId: "thread-a",
        expected: { hostId: "host-a", path: "/work/bb-plugins", branch: BRANCH, head: "c0ffee1" },
        mode: "ship-to-main",
      },
    ]),
  );
  expect(await slot.findByText("Asked the agent to ship to main.")).toBeTruthy();
});

test("Create PR waits for GitHub to confirm there is no PR", async () => {
  const thread = row(workspace());
  thread.forge = { read: null, problem: null };
  const { slot } = renderThread(thread);
  expect(await slot.findByTestId("sc-card-ship-to-main")).toBeTruthy();
  expect(slot.queryByTestId("sc-card-create-pr")).toBeNull();
});

test("uncommitted work with no branch of the thread's own shows no card", async () => {
  const { slot } = renderThread(row(workspace({ uncommitted: files(1) }), false));
  const hidden = await slot.findByTestId("sc-card-hidden");
  expect(hidden.textContent).toBe("");
  expect(slot.queryByTestId("sc-card")).toBeNull();
  expect(slot.queryByTestId("sc-card-create-pr")).toBeNull();
  expect(slot.queryByTestId("sc-card-ship-to-main")).toBeNull();
});

test("a checked-out branch with no commits of its own, such as main, shows no card", async () => {
  const main = branch({ name: BRANCH, commits: [], status: "pushed", push: "none", ahead: 0 });
  const thread = row(
    workspace({
      provider: "git",
      checkedOut: BRANCH,
      uncommitted: files(2),
      stacks: [{ key: BRANCH, branches: [main] }],
    }),
  );
  const { slot } = renderThread(thread);
  expect((await slot.findByTestId("sc-card-hidden")).textContent).toBe("");
  expect(slot.queryByTestId("sc-card")).toBeNull();
});

test("work already pushed with an open pull request offers no Create PR or Ship to main, whatever else is uncommitted", async () => {
  const pushed = branch({
    remote: { ref: `origin/${BRANCH}`, name: BRANCH },
    status: "pushed",
    push: "none",
    ahead: 0,
  });
  const open = {
    number: 482,
    url: "https://github.com/smsunarto/bb-plugins/pull/482",
    title: "Move gh to the host",
    state: "open",
    isDraft: false,
    headRefOid: "c0ffee1",
    baseRef: "main",
    reviewDecision: null,
    mergeable: "mergeable",
    approvals: 0,
    additions: 4,
    deletions: 1,
    changedFiles: 1,
    commits: 1,
    checks: { passed: 1, failed: 0, pending: 0 },
  };
  // Uncommitted files in the checkout, as other threads leave in a shared one, change nothing.
  const thread = row(
    workspace({
      uncommitted: files(5),
      stacks: [{ key: BRANCH, branches: [pushed] }],
    }),
    true,
    open,
  );
  expect(canShip(summarize(thread)!)).toBe(false);
  const { slot } = renderThread(thread);
  const card = await slot.findByTestId("sc-card");
  expect(slot.queryByTestId("sc-card-create-pr")).toBeNull();
  expect(slot.queryByTestId("sc-card-ship-to-main")).toBeNull();
  expect(card.textContent).not.toContain("uncommitted");
});

test("an open pull request with unpushed commits offers Ship to main without Create PR", async () => {
  const ahead = branch({
    remote: { ref: `origin/${BRANCH}`, name: BRANCH },
    status: "ahead",
    push: "push",
    ahead: 1,
  });
  const open = {
    number: 482,
    url: "https://github.com/smsunarto/bb-plugins/pull/482",
    title: "Move gh to the host",
    state: "open",
    isDraft: false,
    headRefOid: "c0ffee1",
    baseRef: "main",
    reviewDecision: null,
    mergeable: "mergeable",
    approvals: 0,
    additions: 4,
    deletions: 1,
    changedFiles: 1,
    commits: 1,
    checks: { passed: 1, failed: 0, pending: 0 },
  };
  const thread = row(workspace({ stacks: [{ key: BRANCH, branches: [ahead] }] }), true, open);
  const { slot, shipped } = renderThread(thread);
  await slot.findByTestId("sc-card");
  expect(slot.queryByTestId("sc-card-create-pr")).toBeNull();
  slot.getByTestId("sc-card-ship-to-main").click();
  await waitFor(() =>
    expect(shipped).toEqual([
      {
        threadId: "thread-a",
        expected: { hostId: "host-a", path: "/work/bb-plugins", branch: BRANCH, head: "c0ffee1" },
        mode: "ship-to-main",
      },
    ]),
  );
});

test("a directive written where nothing changed is one quiet line, not a card", async () => {
  const clean = renderThread(row(workspace(), false));
  expect((await clean.slot.findByTestId("sc-card-clean")).textContent).toContain(
    "Nothing left to ship",
  );
  expect(clean.slot.queryByTestId("sc-card-create-pr")).toBeNull();
  expect(clean.slot.queryByTestId("sc-card-ship-to-main")).toBeNull();
  cleanup();
  const none = renderThread({ state: "none", reason: "No environment." });
  expect(await none.slot.findByTestId("sc-card-none")).toBeTruthy();
});

test("a pushed branch with no pull request, or commits the remote lacks, can still ship", () => {
  const remote = { ref: `origin/${BRANCH}`, name: BRANCH };
  const of = (overrides: Partial<Branch>) =>
    canShip(
      summarize(row(workspace({ stacks: [{ key: BRANCH, branches: [branch(overrides)] }] })))!,
    );
  expect(of({ remote, status: "pushed", push: "none", ahead: 0 })).toBe(true);
  expect(of({ remote, status: "ahead" })).toBe(true);
  expect(of({ commits: [], status: "unpushed" })).toBe(false);
});

test("a hand-written pull request, by reference or URL, shows that Change wherever it lives", async () => {
  const thread = row(workspace());
  for (const pr of [
    "smsunarto/bb-plugins#482",
    "https://github.com/smsunarto/bb-plugins/pull/482",
  ]) {
    const { slot } = renderThread(thread, { pr });
    expect((await slot.findByTestId("sc-card")).getAttribute("data-key")).toBe(KEY);
    // Another checkout's work: this thread's uncommitted files and ship actions are not its.
    expect(slot.queryByTestId("sc-card-create-pr")).toBeNull();
    expect(slot.queryByTestId("sc-card-ship-to-main")).toBeNull();
    cleanup();
  }
  const missing = renderThread(thread, { pr: "smsunarto/bb-plugins#9" });
  expect(await missing.slot.findByText(/GitHub has no such pull request/)).toBeTruthy();
  cleanup();
  const invalid = renderThread(thread, { pr: "the docs PR" });
  expect(invalid.slot.getByTestId("sc-card-invalid").textContent).toContain("owner/repo#123");
});

test("the share tool's keyed card ships the thread's own Change, and not another thread's", async () => {
  const thread = row(workspace({ uncommitted: files(2) }));
  const own = renderThread(thread, { key: encodeURIComponent(KEY), revision: "c0ffee1" });
  expect((await own.slot.findByTestId("sc-card")).getAttribute("data-key")).toBe(KEY);
  (await own.slot.findByTestId("sc-card-ship-to-main")).click();
  await waitFor(() =>
    expect(own.shipped).toEqual([
      {
        threadId: "thread-a",
        expected: { hostId: "host-a", path: "/work/bb-plugins", branch: BRANCH, head: "c0ffee1" },
        mode: "ship-to-main",
      },
    ]),
  );
  cleanup();
  // A Change this thread shares but whose branch is not its own: nothing of this checkout's to ship.
  const other = renderThread(row(workspace({ uncommitted: files(2) }), false), {
    key: encodeURIComponent(KEY),
    revision: "c0ffee1",
  });
  await other.slot.findByTestId("sc-card");
  expect(other.slot.queryByTestId("sc-card-create-pr")).toBeNull();
  expect(other.slot.queryByTestId("sc-card-ship-to-main")).toBeNull();
});
