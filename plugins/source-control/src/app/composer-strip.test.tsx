// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, expect, test } from "vitest";
import { renderSlot, type PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import type { ThreadChange } from "../core/change.ts";
import { changeKeySchema } from "../core/ids.ts";
import type { ChangeSummary } from "../core/status.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { StripAction, stripParts } from "./composer-strip.tsx";
import { draftOutcomeText } from "./status.tsx";

afterEach(cleanup);

type Handlers = PluginRpcTestHandlers<typeof sourceControlContract>;

test("stripParts uses singular '1 finding' rather than '1 findings'", () => {
  const summary: ChangeSummary = {
    key: changeKeySchema.parse("gh:acme/api:scott:scott/fix"),
    branch: {
      name: "scott/fix",
      head: "a".repeat(40),
      remote: { ref: "origin/scott/fix", name: "scott/fix" },
      status: "pushed",
      push: "none",
      ahead: 0,
      behind: 0,
      newUpstream: 0,
      reviewId: null,
      commits: [],
      moreCommits: 0,
      upstreamCommits: [],
    },
    pullRequest: null,
    onGitHub: true,
    uncommitted: 0,
    conflicted: false,
    findings: 1,
  };
  expect(stripParts(summary, true).map((p) => p.text)).toContain("1 finding");
});

test("StripShip resets status when switching from thread A to thread B", async () => {
  const rowFor = (threadId: string): ThreadChange => ({
    state: "checkout",
    placement: { hostId: "host-a", hostName: "dev-pc", path: "/w", environmentId: "env-1" },
    readAsGit: false,
    branch: `scott/${threadId}`,
    key: changeKeySchema.parse(`gh:acme/api:scott:scott/${threadId}`),
    local: {
      read: {
        at: 1000,
        value: {
          provider: "gitbutler",
          path: "/w",
          commonDir: "/w/.git",
          checkedOut: `scott/${threadId}`,
          github: { repo: { owner: "acme", name: "api" }, headOwner: "scott" },
          target: {
            ref: "origin/main",
            head: "b".repeat(40),
            behind: 0,
            base: null,
            lastFetched: null,
          },
          uncommitted: [],
          moreUncommitted: 0,
          conflicted: [],
          stacks: [
            {
              key: "s1",
              assigned: [],
              branches: [
                {
                  name: `scott/${threadId}`,
                  head: "a".repeat(40),
                  remote: { ref: `origin/scott/${threadId}`, name: `scott/${threadId}` },
                  status: "pushed",
                  push: "none",
                  ahead: 0,
                  behind: 0,
                  newUpstream: 0,
                  reviewId: null,
                  commits: [
                    { id: "a".repeat(40), subject: "work", createdAt: null, conflicted: false },
                  ],
                  moreCommits: 0,
                  upstreamCommits: [],
                },
              ],
            },
          ],
        },
      },
      problem: null,
    },
    forge: { read: { at: 1000, value: null }, problem: null },
  });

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
  await waitFor(() => expect(slot.getByText("Thread A failed")).toBeTruthy());

  // Switch to thread B: Thread A's failure must not leak onto Thread B.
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
