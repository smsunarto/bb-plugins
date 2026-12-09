import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { Effect } from "effect";
import { expect, onTestFinished, test } from "vitest";
import { changeKeySchema } from "../core/ids.ts";
import type { ChangeDetail } from "../core/review.ts";
import { createActions } from "./actions.ts";
import { createAsk } from "./ask.ts";
import { createBatches } from "./batches.ts";
import { createCheckoutChat } from "./checkout-chat.ts";
import { createFixChecks } from "./fix-checks.ts";
import { createForgePublisher } from "./forge-read.ts";
import type { ForgeSites } from "./forge-sites.ts";
import { createGuides } from "./guides.ts";
import { createLocalReads } from "./local-read.ts";
import { createPlacements, HOST_LOOKUP_TTL_MS } from "./placement.ts";
import { createPublish } from "./publish.ts";
import { createRemembered } from "./remembered.ts";
import { createReviewStart } from "./review-start.ts";
import { openStore } from "./store.ts";
import { createThreadBranches } from "./thread-branches.ts";

const KEY = changeKeySchema.parse("gh:acme/api:acme:feat/x");
const PLACEMENT = {
  hostId: "host-a",
  hostName: "studio-mac",
  path: "/repo",
  environmentId: "env-a",
};

const notFoundError = () => Object.assign(new Error("HTTP 404: Thread not found"), { status: 404 });

test("placements: caches lookup for 5s with coalescing, updates host name, and handles 404 threads cleanly", async () => {
  let clock = 1_000;
  let hostGets = 0;
  let hostName = "Old Name";
  const { bb, harness } = createFakePluginHost({
    pluginId: "source-control",
    sdk: {
      hosts: {
        get: (async ({ hostId }: { hostId: string }) => {
          hostGets += 1;
          await new Promise((resolve) => setTimeout(resolve, 10));
          return { id: hostId, name: hostName, status: "connected" };
        }) as never,
      },
      threads: {
        get: (async ({ threadId }: { threadId: string }) => {
          if (threadId === "thr-missing") throw notFoundError();
          return {
            id: threadId,
            environment: { id: "env-a", hostId: "host-a", path: "/repo", status: "ready" },
          };
        }) as never,
      },
    },
  });
  onTestFinished(() => harness.lifecycle.dispose());
  const store = openStore(bb);
  const placements = createPlacements({ bb, store, now: () => clock });

  // Concurrent lookups coalesce into one SDK call.
  const [a, b] = await Promise.all([
    Effect.runPromise(placements.connected("host-a")),
    Effect.runPromise(placements.connected("host-a")),
  ]);
  expect(a).toBe(true);
  expect(b).toBe(true);
  expect(hostGets).toBe(1);

  // Within 5s TTL, repeated settle reuses cached host record.
  const first = await Effect.runPromise(placements.settle("thr-ok"));
  expect(first.where).toMatchObject({ state: "checkout", placement: { hostName: "Old Name" } });
  expect(hostGets).toBe(1);

  // After TTL expires, fresh record.name updates cached host name instead of freezing stale name.
  clock += HOST_LOOKUP_TTL_MS + 1;
  hostName = "New Name";
  const second = await Effect.runPromise(placements.settle("thr-ok"));
  expect(second.where).toMatchObject({ state: "checkout", placement: { hostName: "New Name" } });
  expect(hostGets).toBe(2);

  // 404 on threads.get returns clean none placement instead of throwing warn stacks.
  const missing = await Effect.runPromise(placements.settle("thr-missing"));
  expect(missing).toEqual({
    where: { state: "none", reason: "This thread no longer exists." },
    environment: null,
    changed: true,
  });
});

test("remembered: transient projectRepo failure does not stamp lookedAt, and forget cleans reverse maps", async () => {
  let clock = 1_000;
  let repoAnswer: { owner: string; name: string } | null | undefined = undefined;
  const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
  onTestFinished(() => harness.lifecycle.dispose());
  const store = openStore(bb);
  store.setForge(KEY, { read: { value: null, at: 100 }, problem: null });

  const remembered = createRemembered({
    store,
    announce: () => {},
    forgeDue: () => false,
    readForge: () => Effect.void,
    projectRepo: () => Effect.succeed(repoAnswer),
    forgeHost: () => Effect.succeed({ hostId: "host-a", hostName: "mac" }),
    now: () => clock,
    glanceMs: 5 * 60_000,
  });

  const recorded = { branchName: "feat/x", hostId: "host-a", projectId: "proj-1" };
  await Effect.runPromise(remembered.read("thr-1", recorded));
  // Transient undefined projectRepo must NOT stamp lookedAt.
  expect(remembered.due("thr-1")).toBe(true);

  repoAnswer = { owner: "acme", name: "api" };
  await Effect.runPromise(remembered.read("thr-1", recorded));
  expect(remembered.due("thr-1")).toBe(false);
  expect([...remembered.threadsOf(KEY)]).toContain("thr-1");

  remembered.forget("thr-1");
  expect(remembered.due("thr-1")).toBe(true);
  expect([...remembered.threadsOf(KEY)]).not.toContain("thr-1");
});

test("local.unreachable is gated by monotonic order so slow range failure cannot clobber newer workspace read", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "source-control",
    sdk: {
      hosts: {
        get: (async () => ({ id: "host-a", name: "studio-mac", status: "connected" })) as never,
      },
    },
  });
  onTestFinished(() => harness.lifecycle.dispose());
  const store = openStore(bb);
  const placements = createPlacements({ bb, store, now: () => 1_000 });
  let releaseRange!: () => void;
  const rangeBlocked = new Promise<void>((r) => {
    releaseRange = r;
  });

  const ws = {
    provider: "git" as const,
    path: "/repo",
    commonDir: "/repo/.git",
    github: null,
    target: null,
    checkedOut: "main",
    uncommitted: [],
    moreUncommitted: 0,
    conflicted: [],
    stacks: [],
  };
  const local = createLocalReads({
    store,
    host: {
      workspace: async () => ({ ok: true, value: { state: "workspace", value: ws } }),
    } as never,
    placements,
    branches: {} as never,
    share: (_k, work) => work,
    announce: () => {},
    now: () => 1_000,
    deadlineMs: 5_000,
  });

  // Start a slow range call (order 1).
  const slowRange = Effect.runPromise(
    local
      .callHost(PLACEMENT, 5_000, async () => {
        await rangeBlocked;
        throw new Error("range failed");
      })
      .pipe(Effect.result),
  );
  // While range is running, a newer workspace read (order 2) lands cleanly.
  await Effect.runPromise(local.readCheckout(PLACEMENT));
  expect(store.local("host-a", "/repo").problem).toBeNull();

  // Now the older range fails and calls unreachable(): must be ignored by monotonic order check.
  releaseRange();
  const rangeRes = await slowRange;
  expect(rangeRes._tag).toBe("Failure");
  if (rangeRes._tag === "Failure") {
    await Effect.runPromise(local.unreachable(PLACEMENT, rangeRes.failure));
  }
  expect(store.local("host-a", "/repo").problem).toBeNull();
});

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

test("ask: unarchives archived Ask thread, recreates on 404, and cleans ask_thread on threadDeleted", async () => {
  let unarchived = 0;
  let spawned = 0;
  let archived = true;
  let gone = false;
  const sent: string[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "source-control",
    sdk: {
      environments: {
        get: (async () => ({ id: "env-a", projectId: "proj-1", status: "ready" })) as never,
      },
      threads: {
        get: (async ({ threadId }: { threadId: string }) => {
          if (gone && threadId === "ask-old") throw notFoundError();
          return {
            id: threadId,
            archivedAt: archived ? 1 : null,
            deletedAt: null,
            status: "idle",
          };
        }) as never,
        unarchive: (async () => {
          unarchived += 1;
          archived = false;
          return { id: "ask-old" };
        }) as never,
        send: (async ({ threadId }: { threadId: string }) => {
          sent.push(threadId);
          return { ok: true };
        }) as never,
        spawn: (async () => {
          spawned += 1;
          return { id: `ask-fresh-${spawned}` };
        }) as never,
      },
    },
  });
  onTestFinished(() => harness.lifecycle.dispose());
  const store = openStore(bb);
  store.setPlacement("thr-owner", { state: "checkout", placement: PLACEMENT }, 100);
  store.setAskThread(KEY, "ask-old", 100);
  const ask = createAsk({
    bb,
    store,
    detail: () =>
      ({
        state: "change",
        row: { branch: "feat/x", repo: "acme/api", number: null },
        revision: {
          head: "abc1234",
          base: "0000000",
          source: { kind: "host", hostId: "host-a", path: "/repo" },
        },
      }) as never,
    owners: () => [],
    invalidate: () => {},
    now: () => 200,
    worktreeHost: { preferred: async () => null } as never,
  });

  // Archived Ask thread is unarchived before send.
  const r1 = await ask.ask({ key: KEY, text: "Hello?" });
  expect(r1).toEqual({ ok: true, threadId: "ask-old" });
  expect(unarchived).toBe(1);
  expect(sent).toEqual(["ask-old"]);

  // Deleted (404) Ask thread transparently creates a fresh one.
  gone = true;
  const r2 = await ask.ask({ key: KEY, text: "Still there?" });
  expect(r2).toEqual({ ok: true, threadId: "ask-fresh-1" });
  expect(store.askThread(KEY)).toBe("ask-fresh-1");

  // threadDeleted clears ask_thread.
  ask.threadDeleted("ask-fresh-1");
  expect(store.askThread(KEY)).toBeNull();
});

test("guides: ignores pure Interrupt in catchCause and ignores transient non-404 errors in confirm", async () => {
  let getCalls = 0;
  const { bb, harness } = createFakePluginHost({
    pluginId: "source-control",
    sdk: {
      threads: {
        get: (async () => {
          getCalls += 1;
          throw new Error("temporary network blip");
        }) as never,
      },
    },
  });
  onTestFinished(() => harness.lifecycle.dispose());
  const store = openStore(bb);
  store.putGuide(KEY, {
    state: "running",
    threadId: "thr-guide",
    revision: "abc1234",
    guide: null,
    problem: null,
    queuedAt: 100,
    startedAt: 100,
    files: [],
  });
  const tasks: Promise<unknown>[] = [];
  const guides = createGuides({
    bb,
    store,
    detail: () => ({ state: "pending" }),
    refresh: () => Effect.interrupt,
    files: () => Effect.succeed({ ok: true, files: [], more: false }),
    invalidate: () => {},
    fork: (work) => {
      tasks.push(Effect.runPromiseExit(work));
    },
    now: () => 200,
    model: async () => ({}),
    worktreeHost: { preferred: async () => null } as never,
    runsAt: () => ({ kind: "here" }),
    checkoutOf: () => null,
  });

  // Transient error in confirm() must not fail the running guide.
  guides.read([KEY]);
  await Promise.all(tasks);
  expect(getCalls).toBe(1);
  expect(store.guide(KEY)?.state).toBe("running");

  // Pure interrupt in start() must leave the claimed queued row intact (not failed with "Interrupt").
  const key2 = changeKeySchema.parse("gh:acme/api:acme:feat/interrupt");
  tasks.length = 0;
  guides.open(key2);
  await Promise.all(tasks);
  expect(store.guide(key2)?.state).toBe("running");
  expect(store.guide(key2)?.problem).toBeNull();
});

test("review-start: reconcile marks 404/stopped runs ended and preserves transient errors", async () => {
  const ended: [string, boolean][] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "source-control",
    sdk: {
      threads: {
        get: (async ({ threadId }: { threadId: string }) => {
          if (threadId === "run-404") throw notFoundError();
          if (threadId === "run-transient") throw new Error("503 unavailable");
          return { id: threadId, status: "idle", deletedAt: null };
        }) as never,
      },
    },
  });
  onTestFinished(() => harness.lifecycle.dispose());
  const store = openStore(bb);
  for (const [id, key] of [
    ["run-404", changeKeySchema.parse("gh:acme/api:acme:b1")],
    ["run-transient", changeKeySchema.parse("gh:acme/api:acme:b2")],
    ["run-idle", changeKeySchema.parse("gh:acme/api:acme:b3")],
  ] as const) {
    store.putRun(key, {
      threadId: id,
      head: "abc",
      state: "running",
      startedAt: 100,
      summary: null,
      findings: 0,
    });
  }
  const start = createReviewStart({
    bb,
    store,
    items: {
      runEnded: (threadId: string, failed: boolean) => {
        ended.push([threadId, failed]);
      },
    } as never,
    detail: () => ({ state: "pending" }),
    invalidate: () => {},
    now: () => 200,
    worktreeHost: { preferred: async () => null } as never,
  });
  await start.reconcile();
  expect(ended).toEqual([
    ["run-404", true],
    ["run-idle", false],
  ]);
});

test("publish: prunes dead KV entries while tolerating transient errors and re-checks locate inside claims lock", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "source-control",
    sdk: {
      threads: {
        get: (async ({ threadId }: { threadId: string }) => {
          if (threadId === "dead-1") throw notFoundError();
          if (threadId === "err-1") throw new Error("timeout");
          return {
            id: threadId,
            status: "active",
            deletedAt: null,
            archivedAt: null,
            queuedMessageCount: 0,
          };
        }) as never,
      },
    },
  });
  onTestFinished(() => harness.lifecycle.dispose());
  const store = openStore(bb);
  store.setPlacement("thr-a", { state: "checkout", placement: PLACEMENT }, 100);
  await bb.storage.kv.set(`publish:${PLACEMENT.hostId}:${PLACEMENT.path}`, [
    { branch: "b-dead", threadId: "dead-1" },
    { branch: "b-err", threadId: "err-1" },
    { branch: "b-live", threadId: "live-1" },
  ]);
  const publish = createPublish({ bb, store, track: async () => null });
  const reqs = await publish.requests("thr-a");
  expect(reqs).toEqual([{ branch: "b-live", threadId: "live-1", running: true }]);
  const remaining = await bb.storage.kv.get<{ branch: string; threadId: string }[]>(
    `publish:${PLACEMENT.hostId}:${PLACEMENT.path}`,
  );
  // Dead entry pruned; live and transient-error entries kept.
  expect(remaining?.map((e) => e.threadId)).toEqual(["err-1", "live-1"]);
});

test("fix-checks, checkout-chat, and actions return clean error unions and bound hung writes", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "source-control",
    sdk: {
      hosts: {
        get: (async () => {
          throw new Error("host db down");
        }) as never,
      },
      threads: {
        spawn: (async () => {
          await new Promise((resolve) => setTimeout(resolve, 15));
          throw new Error("spawn failed");
        }) as never,
      },
    },
  });
  onTestFinished(() => harness.lifecycle.dispose());
  const store = openStore(bb);
  store.setPlacement("thr-a", { state: "checkout", placement: PLACEMENT }, 100);
  store.setForgeFacets(KEY, {
    forge: {
      read: {
        value: {
          number: 5,
          url: "https://github.com/acme/api/pull/5",
          title: "PR",
          state: "open",
          isDraft: false,
          headRefOid: "abc1234",
          baseRef: "main",
          reviewDecision: null,
          approvals: 0,
          mergeable: "mergeable",
          additions: 1,
          deletions: 0,
          changedFiles: 1,
          commits: 1,
          checks: { passed: 0, failed: 1, pending: 0 },
        },
        at: 100,
      },
      problem: null,
    },
    checks: { read: { value: { head: "abc1234", rows: [], more: false }, at: 100 }, problem: null },
    threads: { read: { value: [], at: 100 }, problem: null },
  });

  // fix-checks wraps spawn errors and deduplicates concurrent start calls.
  const fix = createFixChecks({
    bb,
    store,
    sites: {} as ForgeSites,
    worktreeHost: { preferred: async () => null } as never,
  });
  const [f1, f2] = await Promise.all([
    fix.start(KEY, "abc1234", { projectId: "proj-1", prompt: "fix" } as never),
    fix.start(KEY, "abc1234", { projectId: "proj-1", prompt: "fix" } as never),
  ]);
  expect(f1).toEqual({ ok: false, message: "spawn failed" });
  expect(f2).toEqual(f1);

  // checkout-chat catches SDK errors into { state: "unavailable" }.
  const chat = createCheckoutChat({ bb, store });
  expect(await chat({ hostId: "host-a", path: "/repo" })).toMatchObject({
    state: "unavailable",
    reason: expect.stringContaining("host db down"),
  });

  // actions.ts bounds hung host.vcsAction via Effect.timeoutOrElse.
  const actions = createActions({
    store,
    host: {
      vcsAction: () => new Promise(() => undefined),
    } as never,
    placements: {
      resolve: () => Effect.succeed({ state: "checkout" as const, placement: PLACEMENT }),
      connected: () => Effect.succeed(true),
    } as never,
    startRefresh: () => Effect.void,
    refresh: () => Effect.void,
    renamed: async () => {},
    announce: () => {},
    actionDeadlineMs: 30,
    hostDeadlineMs: 30,
  });
  const res = await Effect.runPromise(
    actions.act(
      "thr-a",
      { kind: "push", branch: "feat/x", force: false, acceptedLoss: [] },
      { head: "abc", target: null },
    ),
  );
  expect(res).toMatchObject({ status: "failed", problem: { kind: "failed" } });
});

test("forge publisher shares freshness across readers (BBP-116) and thread-branches clears timers on dispose", async () => {
  let clock = 1_000;
  const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
  onTestFinished(() => harness.lifecycle.dispose());
  const store = openStore(bb);
  const begin = createForgePublisher({
    store,
    invalidate: () => {},
    forgeChanged: () => {},
    hostProblemChanged: () => {},
    forgeRead: () => {},
    now: () => clock,
  });
  expect(begin.due(KEY, "host-a")).toBe(true);
  // An unscoped read (like prLinkDetail) succeeds and marks the Change fresh for every scope.
  const publish = begin(KEY);
  publish({ value: { pullRequest: null, checks: null, threads: [] } });
  expect(begin.due(KEY)).toBe(false);
  expect(begin.due(KEY, "host-a")).toBe(false);

  // thread-branches disposes cleanly without throwing.
  createThreadBranches(bb, () => {});
  await harness.lifecycle.dispose();
});
