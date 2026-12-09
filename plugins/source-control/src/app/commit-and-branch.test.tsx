// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { renderSlot, type PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import type { Branch, FileChange, VcsResult } from "../core/change.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { BranchActions, UNCOMMITTED, useVcsActions } from "./branch-actions.tsx";
import { CommitControl } from "./commit.tsx";
import { HostGate } from "./host-gate.ts";
import { UncommittedCard } from "./workspace-lane.tsx";

afterEach(cleanup);

type Handlers = PluginRpcTestHandlers<typeof sourceControlContract>;

const branch = (overrides: Partial<Branch> = {}): Branch => ({
  name: "scott/work",
  head: "a".repeat(40),
  remote: null,
  status: "unpushed",
  push: "push",
  ahead: 1,
  behind: 0,
  newUpstream: 0,
  reviewId: null,
  commits: [
    {
      id: "a".repeat(40),
      subject: "feat: first",
      createdAt: "2026-12-01T00:00:00Z",
      conflicted: false,
    },
  ],
  moreCommits: 0,
  upstreamCommits: [],
  ...overrides,
});

const file = (i: number): FileChange => ({ path: `src/file-${i}.ts`, kind: "modified" });

test("CommitControl stays open with message intact and shows error inline on failure, closes only on done", async () => {
  let resolveCommit!: (result: VcsResult) => void;
  let calls = 0;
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
              more={0}
              branches={[branch()]}
              preferred="scott/work"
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
        vcsAction: () => {
          calls += 1;
          return new Promise<VcsResult>((resolve) => {
            resolveCommit = resolve;
          });
        },
      } as Partial<Handlers> as Handlers,
    },
  );

  fireEvent.click(slot.getByTestId("sc-commit-open"));
  const textarea = slot.getByTestId("sc-commit-message") as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: "fix: keep draft on failure" } });

  // Mod+Enter submits; IME composition does not.
  fireEvent.keyDown(textarea, { key: "Enter", metaKey: true, isComposing: true });
  expect(calls).toBe(0);
  fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
  await waitFor(() => expect(calls).toBe(1));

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
          above={0}
          pushBlocked={false}
          behind={0}
          native={false}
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

  fireEvent.click(slot.getByRole("button", { name: "Delete scott/work" }));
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
