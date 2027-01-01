import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { Effect } from "effect";
import { expect, onTestFinished, test } from "vite-plus/test";
import { changeKeySchema } from "../core/ids.ts";
import type { ChangeDetail } from "../core/review.ts";
import { createBatches } from "./batches.ts";
import type { ForgeSites } from "./forge-sites.ts";
import { openStore } from "./store.ts";

const KEY = changeKeySchema.parse("gh:acme/api:acme:feat/x");
const PLACEMENT = {
  hostId: "host-a",
  hostName: "studio-mac",
  path: "/repo",
  environmentId: "env-a",
};

test("batches: skips payload='null', reconciles stale sending rows, deduplicates spawn by batchId, and short-circuits unrelated threads", async () => {
  let spawned = 0;
  const { bb, harness } = createFakePluginHost({
    pluginId: "source-control",
    sdk: {
      environments: {
        get: (async () => ({ id: "env-a", projectId: "proj-1", status: "ready" })) as never,
      },
      threads: {
        list: (async () => [{ id: "thr-existing" }]) as never,
        experimental_listPluginMetadata: (async () => ({
          threads: [{ threadId: "thr-existing", metadata: { batchId: "batch-dup" } }],
        })) as never,
        spawn: (async () => {
          spawned += 1;
          return { id: `thr-new-${spawned}` };
        }) as never,
      },
    },
  });
  onTestFinished(() => harness.lifecycle.dispose());
  const store = openStore(bb);
  store.setPlacement("thr-owner", { state: "checkout", placement: PLACEMENT }, 100);
  const detail: ChangeDetail = {
    state: "change",
    row: {
      key: KEY,
      repo: "acme/api",
      title: "Test",
      branch: "feat/x",
      baseRef: "main",
      number: 1,
      url: null,
      author: null,
      state: "open",
      mine: true,
      asked: false,
      stack: null,
      hostId: "host-a",
      line: "",
      chips: [],
      sort: 1,
      updatedAt: null,
    },
    head: "abc1234",
    files: 1,
    additions: 1,
    deletions: 0,
    revision: {
      head: "abc1234",
      base: "0000000",
      source: { kind: "host", hostId: "host-a", path: "/repo" },
    },
    stack: null,
    canMarkReady: false,
    ship: [],
    status: { tone: "neutral", label: "Draft" } as never,
    forge: { state: "read", at: 1 },
    problem: null,
    at: 100,
  };
  const batches = createBatches({
    bb,
    store,
    sites: {} as ForgeSites,
    share: (_k, work) => work,
    detail: () => detail,
    items: () => [],
    placementsFor: () => [PLACEMENT],
    threadsOnChange: () => [],
    runsAt: () => ({ kind: "here" }),
    worktreeHost: { preferred: async () => null } as never,
    viewer: () => "scott",
    invalidate: () => {},
    fork: () => {},
    now: () => 2_000,
  });

  // Refused batch (payload="null") is stored failed and never crashes or re-attempts on resend.
  const input = {
    id: "batch-empty",
    destination: "agent" as const,
    target: { kind: "new-thread" as const },
    head: "abc1234",
    itemIds: [],
    draftIds: [],
  };
  const first = await Effect.runPromise(batches.send(KEY, input));
  expect(first.state).toBe("failed");
  const second = await Effect.runPromise(batches.send(KEY, input));
  expect(second.state).toBe("failed");

  // Stale "sending" batch reconciled on startup to "queued".
  store.acceptBatch(
    KEY,
    {
      id: "batch-dup",
      destination: "agent",
      target: { kind: "new-thread" },
      head: "abc1234",
      itemIds: ["item-1"],
      draftIds: [],
      state: "sending",
      problem: null,
      createdAt: 100,
      sentAt: null,
      threadId: null,
      url: null,
    },
    JSON.stringify({ destination: "agent", text: "Fix it" }),
  );
  batches.reconcile();
  expect(store.batch("batch-dup")?.batch.state).toBe("queued");

  // Retrying batch-dup finds existing thread by pluginMetadata.batchId instead of spawning a duplicate.
  const retried = await Effect.runPromise(
    batches.send(KEY, { ...input, id: "batch-dup", itemIds: ["item-1"] }),
  );
  expect(retried.state).toBe("sent");
  expect(retried.threadId).toBe("thr-existing");
  expect(spawned).toBe(0);

  // Unrelated thread short-circuits threadStatus in O(1).
  batches.threadStatus("thr-unrelated", "running");
  expect(store.hasBatchForThread("thr-unrelated")).toBe(false);
});
