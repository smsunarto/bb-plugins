// @vitest-environment jsdom
import { act, cleanup, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { renderSlot, type PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import { makeBranch, makePullRequest } from "../../test/builders.ts";
import type { Branch, FileChange, PullRequest, Stack, VcsResult } from "../core/change.ts";
import { changeKeySchema } from "../core/ids.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import {
  BranchActions,
  PullStatus,
  UNCOMMITTED,
  WORKSPACE,
  useVcsActions,
} from "./branch-actions.tsx";
import { CommitControl } from "./commit.tsx";
import { HostGate } from "./host-gate.ts";
import { StackLane, UncommittedCard } from "./workspace-lane.tsx";

afterEach(cleanup);

type Handlers = PluginRpcTestHandlers<typeof sourceControlContract>;

const branch = (overrides: Partial<Branch> = {}): Branch =>
  makeBranch({
    name: "scott/work",
    head: "a".repeat(40),
    commits: [
      {
        id: "a".repeat(40),
        subject: "feat: first",
        createdAt: "2026-12-01T00:00:00Z",
        conflicted: false,
      },
    ],
    ...overrides,
  });

const file = (i: number): FileChange => ({ path: `src/file-${i}.ts`, kind: "modified" });

test("CommitControl stays open with message intact and shows error inline on failure, closes only on done", async () => {
  let resolveCommit!: (result: VcsResult) => void;
  let calls = 0;
  let revision = "1".repeat(64);
  const submitted: (string | undefined)[] = [];
  function Harness() {
    const vcs = useVcsActions("thr_1", null);
    return (
      <HostGate value={null}>
        <UncommittedCard
          threadId="thr_1"
          changes={[file(1)]}
          more={0}
          conflicted={0}
          commit={
            <CommitControl
              changes={[file(1)]}
              commitRevision={revision}
              more={0}
              branch={branch()}
              targetHead={"b".repeat(40)}
              outcome={vcs.outcomes.get(UNCOMMITTED)}
              running={vcs.running}
              busy={vcs.busy}
              dispatch={vcs.dispatch}
            />
          }
        />
      </HostGate>
    );
  }
  const slot = renderSlot(
    { component: Harness },
    {},
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: {
        vcsAction: ({ expected }) => {
          submitted.push(expected.commitRevision);
          calls += 1;
          return new Promise<VcsResult>((resolve) => {
            resolveCommit = resolve;
          });
        },
      } as Partial<Handlers> as Handlers,
    },
  );

  fireEvent.click(slot.getByTestId("sc-commit-open"));
  // The host refreshes the same path while the reader writes the message.
  revision = "2".repeat(64);
  slot.rerender(<Harness />);
  const textarea = slot.getByTestId("sc-commit-message") as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: "fix: keep draft on failure" } });

  // Mod+Enter submits; IME composition does not.
  fireEvent.keyDown(textarea, { key: "Enter", metaKey: true, isComposing: true });
  expect(calls).toBe(0);
  fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
  await waitFor(() => expect(calls).toBe(1));
  expect(submitted).toEqual(["1".repeat(64)]);

  // Form stays open in pending state while commit runs.
  expect(slot.getByTestId("sc-commit-message")).toBeTruthy();
  expect((slot.getByTestId("sc-commit-confirm") as HTMLButtonElement).disabled).toBe(true);

  // Conflict keeps form open, preserves message, and renders error inline on UncommittedCard.
  await act(async () => resolveCommit({ status: "conflict", detail: "moved" }));
  const card = slot.getByTestId("sc-uncommitted");
  expect((within(card).getByTestId("sc-commit-message") as HTMLTextAreaElement).value).toBe(
    "fix: keep draft on failure",
  );
  expect(within(card).getByRole("alert").textContent).toContain("checkout changed");

  // Retry via Mod+Enter -> done closes form and clears message.
  fireEvent.keyDown(within(card).getByTestId("sc-commit-message"), { key: "Enter", ctrlKey: true });
  await waitFor(() => expect(calls).toBe(2));
  expect(submitted).toEqual(["1".repeat(64), revision]);
  await act(async () => resolveCommit({ status: "done" }));
  await waitFor(() => expect(slot.queryByTestId("sc-commit-message")).toBeNull());
});

test("BranchActions refreshes Delete confirmation when head moves and keeps Confirm mounted while pending", async () => {
  let resolveAction!: (result: VcsResult) => void;
  const vcsAction = vi.fn(
    () =>
      new Promise<VcsResult>((resolve) => {
        resolveAction = resolve;
      }),
  );
  function Harness({ head }: { head: string }) {
    const vcs = useVcsActions("thr_1", null);
    return (
      <HostGate value={null}>
        <BranchActions
          branch={branch({ head })}
          targetHead={"b".repeat(40)}
          landable
          pushBlocked={false}
          behind={0}
          outcome={vcs.outcomes.get("scott/work")}
          running={vcs.running.get("scott/work") ?? null}
          busy={vcs.busy}
          dispatch={vcs.dispatch}
        />
      </HostGate>
    );
  }
  const slot = renderSlot(
    { component: Harness },
    { head: "a".repeat(40) },
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: { vcsAction } as Partial<Handlers> as Handlers,
    },
  );

  fireEvent.keyDown(slot.getByRole("button", { name: "More actions for scott/work" }), {
    key: "Enter",
  });
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
  expect(slot.getByText(/Delete /)).toBeTruthy();

  // Branch head moves while Delete confirm is open -> prompts to review updated branch.
  slot.lifecycle.rerender(<Harness head={"c".repeat(40)} />);
  const reviewBtn = slot.getByRole("button", { name: "Review updated branch" });
  fireEvent.click(reviewBtn);

  // Clicking Review updated branch refreshes `seen` and returns to the Delete confirmation!
  const confirmDelete = slot.getByRole("button", { name: "Delete" }) as HTMLButtonElement;
  fireEvent.click(confirmDelete);
  fireEvent.click(confirmDelete);
  await waitFor(() => expect(vcsAction).toHaveBeenCalledTimes(1));

  // Confirm stays mounted in pending state (no bounce back to ActionRow) until vcsAction settles.
  await waitFor(() => expect(confirmDelete.disabled).toBe(true));
  expect(slot.queryByRole("button", { name: "Push scott/work" })).toBeNull();

  await act(async () => resolveAction({ status: "done" }));
  await waitFor(() => expect(slot.getByRole("button", { name: "Push scott/work" })).toBeTruthy());
});

test("UncommittedCard stays folded when transitioning from 0 files to 12 files, opens for 3 files", () => {
  const slot = renderSlot(
    { component: UncommittedCard },
    { threadId: "thr_1", changes: [], more: 0, conflicted: 0 },
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: {} as never,
    },
  );
  // 0 files -> folded.
  const trigger = slot.getByRole("button", { name: /No uncommitted changes/ });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");

  // Transition to 12 files -> stays folded (doesn't auto-pop open).
  const twelve = Array.from({ length: 12 }, (_, i) => file(i));
  slot.lifecycle.rerender(
    <UncommittedCard threadId="thr_1" changes={twelve} more={0} conflicted={0} />,
  );
  expect(
    slot.getByRole("button", { name: /Uncommitted changes/ }).getAttribute("aria-expanded"),
  ).toBe("false");

  // Transition to 3 files -> opens automatically since user hasn't explicitly toggled.
  slot.lifecycle.rerender(
    <UncommittedCard
      threadId="thr_1"
      changes={[file(1), file(2), file(3)]}
      more={0}
      conflicted={0}
    />,
  );
  expect(
    slot.getByRole("button", { name: /Uncommitted changes/ }).getAttribute("aria-expanded"),
  ).toBe("true");
});

const cachedPr = (number: number, isDraft: boolean): PullRequest =>
  makePullRequest({
    number,
    url: `https://github.com/smsunarto/world-engine/pull/${number}`,
    title: `PR #${number}`,
    isDraft,
    headRefOid: "a".repeat(40),
    additions: 10,
    deletions: 2,
    changedFiles: 1,
    commits: 1,
    checks: { passed: 1, failed: 0, pending: 0 },
  });

test("StackLane gates lower branches in a plain-git stack to Push/Force push only and shows cached PR chips", async () => {
  const vcsAction = vi.fn(async (): Promise<VcsResult> => ({ status: "done" }));
  const top = branch({
    name: "scott/review",
    head: "2".repeat(40),
    status: "empty",
    push: "none",
    ahead: 0,
    commits: [],
  });
  const mid = branch({
    name: "scott/mid",
    head: "2".repeat(40),
    remote: { ref: "origin/scott/mid", name: "scott/mid" },
    status: "ahead",
    push: "push",
    ahead: 1,
    commits: [
      {
        id: "2".repeat(40),
        subject: "feat: mid",
        createdAt: "2026-12-01T00:00:00Z",
        conflicted: false,
      },
    ],
  });
  const bot = branch({
    name: "scott/bot",
    head: "1".repeat(40),
    remote: { ref: "origin/scott/bot", name: "scott/bot" },
    status: "pushed",
    push: "none",
    ahead: 0,
    commits: [
      {
        id: "1".repeat(40),
        subject: "feat: bot",
        createdAt: "2026-12-01T00:00:00Z",
        conflicted: false,
      },
    ],
  });
  const stack: Stack = { key: "scott/bot", branches: [top, mid, bot] };
  const stackForges: Record<string, PullRequest> = {
    "scott/mid": cachedPr(1243, true),
    "scott/bot": cachedPr(1242, false),
  };
  const keyOf = (entry: Branch) =>
    changeKeySchema.parse(`gh:smsunarto/world-engine:smsunarto:${entry.name}`);

  function Harness() {
    const vcs = useVcsActions("thr_stack", null);
    return (
      <HostGate value={null}>
        <StackLane
          threadId="thr_stack"
          keyOf={keyOf}
          stack={stack}
          threadBranch="scott/review"
          checkedOut="scott/review"
          forge={null}
          stackForges={stackForges}
          behind={0}
          targetHead={"0".repeat(40)}
          outcomes={vcs.outcomes}
          running={vcs.running}
          busy={vcs.busy}
          dispatch={vcs.dispatch}
          readOnly={false}
          expanded={null}
          onToggleCommit={() => {}}
        />
      </HostGate>
    );
  }

  const slot = renderSlot(
    { component: Harness },
    {},
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: { vcsAction } as Partial<Handlers> as Handlers,
    },
  );

  expect(slot.getByText("Stack · 3 branches")).toBeTruthy();
  const cards = slot.getAllByTestId("sc-branch");
  expect(cards).toHaveLength(3);

  // Top checked-out branch keeps Rename/Delete, hides Land.
  expect(
    within(cards[0]!).getByRole("button", { name: "More actions for scott/review" }),
  ).toBeTruthy();

  expect(within(cards[0]!).queryByRole("button", { name: "Land scott/review" })).toBeNull();

  // Lower ahead branch shows cached Draft PR chip + Push only (no Land/Rename/Delete/Create PR/Merge).
  expect(within(cards[1]!).getByText("#1243 Draft")).toBeTruthy();
  const pushMid = within(cards[1]!).getByRole("button", { name: "Push scott/mid" });
  expect(
    within(cards[1]!).queryByRole("button", { name: "More actions for scott/mid" }),
  ).toBeNull();
  expect(within(cards[1]!).queryByRole("button", { name: "Land scott/mid" })).toBeNull();
  expect(within(cards[1]!).queryByRole("button", { name: /Create PR/ })).toBeNull();
  expect(within(cards[1]!).queryByRole("button", { name: /Merge/ })).toBeNull();

  // Lower pushed branch shows cached Open PR chip, hides Merge/Rename/Delete/Land/Push (no action buttons at all).
  expect(within(cards[2]!).getByText("#1242 Open")).toBeTruthy();
  expect(within(cards[2]!).queryByRole("button", { name: /Push/ })).toBeNull();
  expect(within(cards[2]!).queryByRole("button", { name: /More actions/ })).toBeNull();
  expect(within(cards[2]!).queryByRole("button", { name: /Land/ })).toBeNull();
  expect(within(cards[2]!).queryByRole("button", { name: /Merge/ })).toBeNull();

  // Clicking Push on the lower branch sends a ref-targeted push with that branch's own head.
  fireEvent.click(pushMid);
  await waitFor(() => expect(vcsAction).toHaveBeenCalledTimes(1));
  expect(vcsAction).toHaveBeenCalledWith({
    threadId: "thr_stack",
    action: { kind: "push", branch: "scott/mid", force: false, acceptedLoss: [] },
    expected: { head: "2".repeat(40), target: "0".repeat(40) },
  });
});

test("PullStatus surfaces host failure detail directly for stacked-worktree Pull refusal", async () => {
  const refusal =
    "Pulling a stacked worktree with plain git would orphan its lower branches. Rebase the stack in order instead.";
  function Harness() {
    const vcs = useVcsActions("thr_pull", null);
    return (
      <HostGate value={null}>
        <button
          type="button"
          onClick={() =>
            void vcs.dispatch.send(
              { kind: "pull", accepted: null },
              { head: null, target: "0".repeat(40) },
            )
          }
        >
          Trigger pull
        </button>
        <PullStatus
          outcome={vcs.outcomes.get(WORKSPACE)}
          targetHead={"0".repeat(40)}
          running={vcs.running.has(WORKSPACE)}
          busy={vcs.busy}
          dispatch={vcs.dispatch}
        />
      </HostGate>
    );
  }
  const slot = renderSlot(
    { component: Harness },
    {},
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: {
        vcsAction: async (): Promise<VcsResult> => ({
          status: "failed",
          problem: { kind: "failed", site: "Dev PC", detail: refusal },
        }),
      } as Partial<Handlers> as Handlers,
    },
  );
  fireEvent.click(slot.getByRole("button", { name: "Trigger pull" }));
  await waitFor(() => expect(slot.getByRole("alert").textContent).toContain(refusal));
});
