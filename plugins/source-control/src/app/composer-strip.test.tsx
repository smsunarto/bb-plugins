// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { renderSlot, type PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import { makeBranch, makeCheckoutChange, makeKey, makeWorkspace } from "../../test/builders.ts";
import type { ThreadChange } from "../core/change.ts";
import type { ChangeSummary } from "../core/status.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { StripAction, StripSummary, stripParts } from "./composer-strip.tsx";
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
          assigned: [],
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
  expect(stripParts(summary, true).map((p) => p.text)).toContain("1 finding");
});

test("Ship it's outcome is a toast naming the branch, never text in the strip", async () => {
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

  fireEvent.click(await slot.findByTestId("sc-strip-ship"));
  await waitFor(() =>
    expect(toasts).toEqual([
      {
        message: "Couldn't ship scott/thr_a",
        id: "sc-strip-ship:thr_a",
        description: "Thread A failed",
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
  await slot.findByTestId("sc-strip-ship");
  expect(slot.queryByText("Thread A failed")).toBeNull();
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

test("the strip's summary is one focusable button that shows a truncated branch in full", async () => {
  const branch = "scott/polish-hexforge-overlay-augment-tracker-and-tft-academy-comps-panel";
  const Summary = StripSummary as unknown as ComponentType<{
    threadId: string;
    environment: { id: string };
    segments: never[];
  }>;
  const slot = renderSlot(
    { component: Summary },
    { threadId: "thr_a", environment: { id: "env-1" }, segments: [] },
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: {
        changeForThread: ({ keys }) => Object.fromEntries(keys.map((k) => [k, rowFor(k, branch)])),
      } as Partial<Handlers> as Handlers,
    },
  );
  const summary = await slot.findByTestId("sc-strip");
  expect(summary.tagName).toBe("BUTTON");
  expect(summary.getAttribute("aria-label")).toBe(`Pushed, no pull request · ${branch}`);
  // Keyboard: focus reaches it, and Enter opens the whole text.
  act(() => summary.focus());
  expect(document.activeElement).toBe(summary);
  fireEvent.click(summary);
  const details = await waitFor(() => {
    const found = document.querySelector('[data-testid="sc-strip-details"]');
    if (!found) throw new Error("details not open");
    return found;
  });
  expect(details.textContent).toContain(branch);
});
