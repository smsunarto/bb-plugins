import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { Effect } from "effect";
import { makeBranch, makePullRequest, makeWorkspace } from "../../test/builders.ts";
import {
  changeKeyForBranch,
  type Branch,
  type PullRequest,
  type WorkspaceValue,
} from "../core/change.ts";
import { changeKeySchema } from "../core/ids.ts";
import type { ForgeSites } from "./forge-sites.ts";
import type { LocalReads } from "./local-read.ts";
import { localMatch } from "./review-change.ts";
import { createReviewSources } from "./review-sources.ts";
import { openStore } from "./store.ts";
import { createThreadChanges } from "./thread-changes.ts";
import type { HostCalls } from "./host-calls.ts";
import type { WorktreeHost } from "./worktree-host.ts";

const branch = (name: string, head = "aaa1111"): Branch =>
  makeBranch({
    name,
    head,
    push: "none",
    commits: [
      {
        id: head,
        subject: `work on ${name}`,
        createdAt: "2026-01-01T00:00:00Z",
        conflicted: false,
      },
    ],
  });

const workspace = (path: string, branchNames: string[]): WorkspaceValue =>
  makeWorkspace({
    provider: "git",
    path,
    target: { ref: "origin/main", head: "0000000", behind: 0, base: null, lastFetched: null },
    checkedOut: branchNames[0] ?? null,
    stacks: branchNames.map((name) => ({ key: name, branches: [branch(name)] })),
  });

const pr = (number: number): PullRequest =>
  makePullRequest({
    number,
    title: `PR #${number}`,
    isDraft: false,
    headRefOid: "aaa1111",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    commits: 1,
    checks: { passed: 1, failed: 0, pending: 0 },
  });

function openInstrumentedStore() {
  const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
  onTestFinished(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  const counts: Record<string, number> = {};
  const bump = (sql: string) => {
    const match = /\bFROM\s+(\w+)/i.exec(sql);
    const table = match?.[1] ?? "other";
    counts[table] = (counts[table] ?? 0) + 1;
  };
  const origPrepare = db.prepare.bind(db);
  (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
    const stmt = origPrepare(sql);
    const origGet = stmt.get.bind(stmt);
    const origAll = stmt.all.bind(stmt);
    return Object.assign(stmt, {
      get(...args: unknown[]) {
        bump(sql);
        return origGet(...args);
      },
      all(...args: unknown[]) {
        bump(sql);
        return origAll(...args);
      },
    });
  }) as typeof db.prepare;
  // Inherits instead of copying: a copy reads every getter, and one throws for outside plugins.
  const instrumentedBb: typeof bb = Object.create(bb, {
    storage: { value: { ...bb.storage, database: () => db } },
  });
  const store = openStore(instrumentedBb);
  const resetCounts = () => {
    for (const k of Object.keys(counts)) delete counts[k];
  };
  return { store, counts, resetCounts };
}

test("store caches placement, local, forge, checks and checkouts and invalidates on writes and forgetHost", () => {
  const { store, counts, resetCounts } = openInstrumentedStore();
  const placement = {
    state: "checkout" as const,
    placement: { hostId: "host-a", hostName: "mac", path: "/repo", environmentId: "env-a" },
  };
  const ws = workspace("/repo", ["feat/a"]);
  const key = changeKeyForBranch("host-a", ws, ws.stacks[0]!.branches[0]!);

  store.setPlacement("thr-1", placement, 100);
  store.setLocal("host-a", "/repo", { read: { value: ws, at: 100 }, problem: null });
  store.setForgeFacets(key, {
    forge: { read: { value: pr(10), at: 100 }, problem: null },
    checks: { read: { value: { head: "aaa1111", rows: [], more: false }, at: 100 }, problem: null },
    threads: { read: { value: [], at: 100 }, problem: null },
  });

  // Prime caches.
  expect(store.placement("thr-1")).toEqual(placement);
  expect(store.local("host-a", "/repo").read?.value.path).toBe("/repo");
  expect(store.forge(key).read?.value?.number).toBe(10);
  expect(store.checks(key).read?.value?.head).toBe("aaa1111");
  expect(store.checkouts()).toHaveLength(1);
  resetCounts();

  // Warm reads hit memory with zero SQLite queries.
  for (let i = 0; i < 5; i += 1) {
    expect(store.placement("thr-1")).toEqual(placement);
    expect(store.local("host-a", "/repo").read?.value.path).toBe("/repo");
    expect(store.forge(key).read?.value?.number).toBe(10);
    expect(store.checks(key).read?.value?.head).toBe("aaa1111");
    expect(store.checkouts()).toHaveLength(1);
  }
  expect(counts).toEqual({});

  // Updates invalidate cached entries cleanly.
  const ws2 = workspace("/repo", ["feat/b"]);
  store.setLocal("host-a", "/repo", { read: { value: ws2, at: 200 }, problem: null });
  expect(store.local("host-a", "/repo").read?.value.checkedOut).toBe("feat/b");

  store.setForge(key, { read: { value: pr(11), at: 200 }, problem: null });
  expect(store.forge(key).read?.value?.number).toBe(11);

  store.setForgeFacets(key, {
    forge: { read: { value: pr(12), at: 300 }, problem: null },
    checks: { read: { value: { head: "bbb2222", rows: [], more: false }, at: 300 }, problem: null },
    threads: { read: { value: [], at: 300 }, problem: null },
  });
  expect(store.forge(key).read?.value?.number).toBe(12);
  expect(store.checks(key).read?.value?.head).toBe("bbb2222");

  // forgetHost drops placement, local and checkout caches.
  store.forgetHost("host-a", 400);
  expect(store.placement("thr-1")?.state).toBe("none");
  expect(store.local("host-a", "/repo").read).toBeNull();
  expect(store.checkouts()).toEqual([]);
});

test("reverse ChangeKey index avoids scanning unrelated checkouts and eliminates double local() reads", async () => {
  const { store, counts, resetCounts } = openInstrumentedStore();
  for (let i = 0; i < 20; i += 1) {
    const path = `/repo-${i}`;
    store.setPlacement(
      `thr-${i}`,
      {
        state: "checkout",
        placement: { hostId: "host-a", hostName: "mac", path, environmentId: `env-${i}` },
      },
      100,
    );
    store.setLocal("host-a", path, {
      read: { value: workspace(path, [`branch-${i}`]), at: 100 },
      problem: null,
    });
  }

  const targetKey = changeKeySchema.parse("gh:smsunarto/bb-plugins:smsunarto:branch-7");
  const missingKey = changeKeySchema.parse("gh:smsunarto/bb-plugins:smsunarto:does-not-exist");

  // First lookup builds the reverse index once.
  const first = localMatch(store, targetKey);
  expect(first?.placement.path).toBe("/repo-7");
  resetCounts();

  // Subsequent hit and miss touch zero SQLite rows and call store.local() at most once (0 on miss).
  const localSpy = vi.spyOn(store, "local");
  const hit = localMatch(store, targetKey);
  expect(hit?.placement.path).toBe("/repo-7");
  expect(localSpy).toHaveBeenCalledTimes(1);
  expect(counts).toEqual({});

  localSpy.mockClear();
  expect(localMatch(store, missingKey)).toBeNull();
  expect(localSpy).not.toHaveBeenCalled();
  expect(counts).toEqual({});

  // hostChanges also calls store.local() once per checkout, never twice.
  localSpy.mockClear();
  const sources = createReviewSources({
    store,
    sites: {} as ForgeSites,
    local: { connected: () => Effect.succeed(true) } as unknown as LocalReads,
    share: (_k, work) => work,
    invalidate: () => {},
    now: () => 200,
    knownHosts: Effect.succeed(["host-a"]),
    machineIcons: Effect.succeed(new Map()),
  });
  const rows = (await Effect.runPromise(sources.hostChanges(["host-a"])))["host-a"];
  expect(rows?.read?.rows).toHaveLength(20);
  expect(localSpy).toHaveBeenCalledTimes(20);

  // Updating local branches or removing the checkout updates the reverse index.
  store.setLocal("host-a", "/repo-7", {
    read: { value: workspace("/repo-7", ["branch-7-renamed"]), at: 300 },
    problem: null,
  });
  expect(localMatch(store, targetKey)).toBeNull();
  expect(
    localMatch(store, changeKeySchema.parse("gh:smsunarto/bb-plugins:smsunarto:branch-7-renamed"))
      ?.placement.path,
  ).toBe("/repo-7");

  store.forgetHost("host-a", 400);
  expect(
    localMatch(store, changeKeySchema.parse("gh:smsunarto/bb-plugins:smsunarto:branch-7-renamed")),
  ).toBeNull();
});

test("write-through cache avoids post-write SQLite reads, caches knownBranchChange/isOwnDefault, and guards forgeProblems by generation", () => {
  const { store, counts, resetCounts } = openInstrumentedStore();
  const key = changeKeySchema.parse("gh:smsunarto/bb-plugins:smsunarto:feat/cache");
  const ws = workspace("/repo", ["feat/cache"]);
  store.setPlacement(
    "thr-1",
    {
      state: "checkout",
      placement: { hostId: "host-a", hostName: "mac", path: "/repo", environmentId: "env-a" },
    },
    100,
  );
  store.setLocal("host-a", "/repo", { read: { value: ws, at: 100 }, problem: null });
  store.setForgeFacets(key, {
    forge: { read: { value: pr(42), at: 100 }, problem: null },
    checks: { read: { value: { head: "aaa1111", rows: [], more: false }, at: 100 }, problem: null },
    threads: { read: { value: [], at: 100 }, problem: null },
  });
  resetCounts();

  // Write-through: immediately reading after writes touches zero SQLite rows.
  expect(store.local("host-a", "/repo").read?.value.path).toBe("/repo");
  expect(store.forge(key).read?.value?.number).toBe(42);
  expect(store.checks(key).read?.value?.head).toBe("aaa1111");
  expect(counts).toEqual({});

  // knownBranchChange & isOwnDefault cache lookups cleanly.
  const repo = { owner: "smsunarto", name: "bb-plugins" };
  expect(store.knownBranchChange(repo, "feat/cache")).toBe(key);
  expect(store.isOwnDefault(repo, "main")).toBe(true);
  expect(store.isOwnDefault(repo, "feat/cache")).toBe(false);
  resetCounts();
  for (let i = 0; i < 5; i += 1) {
    expect(store.knownBranchChange(repo, "feat/cache")).toBe(key);
    expect(store.isOwnDefault(repo, "main")).toBe(true);
  }
  expect(counts).toEqual({});

  // Generation-guarded forgeProblems: newer failure (gen 2) survives older read (gen 1),
  // but newer successful read (gen 3) clears it across all scopes.
  store.setForgeProblem(
    key,
    "host-b",
    { kind: "failed", site: "host-b", detail: "err" },
    { at: 200, generation: 2 },
  );
  expect(store.clearOlderForgeProblems(key, 1)).toEqual([]);
  expect(store.forge(key, "host-b").problem).toMatchObject({ kind: "failed" });
  expect(store.clearOlderForgeProblems(key, 3)).toEqual(["host-b"]);
  expect(store.forge(key, "host-b").problem).toBeNull();

  // forgetHost clears host-scoped forgeProblems.
  store.setForgeProblem(
    key,
    "host-a",
    { kind: "failed", site: "host-a", detail: "err" },
    { at: 300, generation: 4 },
  );
  expect(store.forge(key, "host-a").problem).toMatchObject({ kind: "failed" });
  store.forgetHost("host-a", 400);
  expect(store.forge(key, "host-a").problem).toBeNull();
});

test("localMatch prefers direct branch owner over a stacked review worktree holding it as a lower ancestor", () => {
  const { store } = openInstrumentedStore();
  // `/a-review` sorts earlier alphabetically than `/z-owner`, but only holds `feat/lower` as a lower branch.
  const reviewWs: WorkspaceValue = {
    provider: "git",
    path: "/a-review",
    commonDir: "/repo/.git",
    github: { repo: { owner: "smsunarto", name: "bb-plugins" }, headOwner: "smsunarto" },
    target: { ref: "origin/main", head: "0000000", behind: 0, base: null, lastFetched: null },
    checkedOut: "feat/review",
    uncommitted: [],
    moreUncommitted: 0,
    conflicted: [],
    stacks: [
      {
        key: "feat/lower",
        branches: [branch("feat/review", "bbb2222"), branch("feat/lower", "aaa1111")],
      },
    ],
  };
  const ownerWs: WorkspaceValue = {
    ...workspace("/z-owner", ["feat/lower"]),
    commonDir: "/repo/.git",
  };
  store.setPlacement(
    "thr-review",
    {
      state: "checkout",
      placement: { hostId: "host-a", hostName: "mac", path: "/a-review", environmentId: "env-r" },
    },
    100,
  );
  store.setLocal("host-a", "/a-review", { read: { value: reviewWs, at: 100 }, problem: null });

  const lowerKey = changeKeySchema.parse("gh:smsunarto/bb-plugins:smsunarto:feat/lower");
  // When only the review worktree holds `feat/lower`, localMatch falls back to it.
  expect(localMatch(store, lowerKey)?.placement.path).toBe("/a-review");

  // Once a checkout directly owns `feat/lower` (checkedOut === "feat/lower"), localMatch prefers it.
  store.setPlacement(
    "thr-owner",
    {
      state: "checkout",
      placement: { hostId: "host-a", hostName: "mac", path: "/z-owner", environmentId: "env-o" },
    },
    200,
  );
  store.setLocal("host-a", "/z-owner", { read: { value: ownerWs, at: 200 }, problem: null });
  expect(localMatch(store, lowerKey)?.placement.path).toBe("/z-owner");
});

test("store caches what a thread did, and writes it only when it changed", () => {
  const { store, counts, resetCounts } = openInstrumentedStore();
  const did = { files: ["/repo/a.ts"], commits: [], branches: [], publications: [] };
  expect(store.threadWork("thr-1")).toBeNull();
  store.updateThreadWork("thr-1", { did, seq: 4 });
  resetCounts();
  const first = store.threadWork("thr-1");
  expect(first).toMatchObject({ did, seq: 4 });
  store.updateThreadWork("thr-1", { did, seq: 4 });
  // The same record, so an answer worked out from it still holds.
  expect(store.threadWork("thr-1")).toBe(first!);
  expect(store.threadWork("thr-2")).toBeNull();
  expect(store.threadWork("thr-2")).toBeNull();
  expect(counts).toEqual({ thread_work: 1 });
  store.forgetThread("thr-1");
  expect(store.threadWork("thr-1")).toBeNull();
});

test("threadChanges exposes cached stackForges for lower branches without calling forge sites", () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
  onTestFinished(() => harness.lifecycle.dispose());
  const store = openStore(bb);
  const reviewWs: WorkspaceValue = {
    provider: "git",
    path: "/wt/review",
    commonDir: "/repo/.git",
    github: { repo: { owner: "smsunarto", name: "bb-plugins" }, headOwner: "smsunarto" },
    target: { ref: "origin/main", head: "0000000", behind: 0, base: null, lastFetched: null },
    checkedOut: "feat/review",
    uncommitted: [],
    moreUncommitted: 0,
    conflicted: [],
    stacks: [
      {
        key: "feat/bot",
        branches: [
          branch("feat/review", "bbb2222"),
          branch("feat/mid", "bbb2222"),
          branch("feat/bot", "aaa1111"),
        ],
      },
    ],
  };
  const placement = {
    hostId: "host-a",
    hostName: "mac",
    path: "/wt/review",
    environmentId: "env-r",
  };
  store.setPlacement("thr-stack", { state: "checkout", placement, shared: false }, 100);
  store.setLocal("host-a", "/wt/review", { read: { value: reviewWs, at: 100 }, problem: null });
  store.setBranch("thr-stack", "feat/review");

  const midKey = changeKeySchema.parse("gh:smsunarto/bb-plugins:smsunarto:feat/mid");
  const botKey = changeKeySchema.parse("gh:smsunarto/bb-plugins:smsunarto:feat/bot");
  store.setForge(midKey, { read: { value: pr(1243), at: 100 }, problem: null });
  // feat/bot has no cached forge entry: must be omitted without triggering a fetch.

  const sites = {
    pullRequestVia: vi.fn(),
    reprobe: vi.fn(),
    list: () => [],
  } as unknown as ForgeSites;
  const changes = createThreadChanges({
    bb,
    store,
    sites,
    host: {} as HostCalls,
    share: (_k, work) => work,
    now: () => 200,
    disposed: () => false,
    actionDeadlineMs: 10_000,
    fork: () => {},
    worktreeHost: {} as WorktreeHost,
  });

  const row = changes.read(["thr-stack"])["thr-stack"];
  expect(row?.state).toBe("checkout");
  if (row?.state === "checkout") {
    expect(row.stackForges).toEqual({ "feat/mid": pr(1243) });
    expect(row.stackForges?.["feat/bot"]).toBeUndefined();
    expect(row.stackForges?.["feat/review"]).toBeUndefined();
  }
  expect(sites.pullRequestVia).not.toHaveBeenCalled();

  // Adding a cached forge entry for feat/bot immediately surfaces in subsequent store-only reads.
  store.setForge(botKey, { read: { value: pr(1242), at: 150 }, problem: null });
  const updated = changes.read(["thr-stack"])["thr-stack"];
  expect(updated?.state === "checkout" && updated.stackForges?.["feat/bot"]?.number).toBe(1242);
});

test("settling a thread on the branch it already has writes nothing", () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
  onTestFinished(() => harness.lifecycle.dispose());
  const store = openStore(bb);
  const writes = () =>
    (bb.storage.database().prepare("SELECT total_changes() AS n").get() as { n: number }).n;
  const start = writes();
  expect(store.setBranch("thr-a", null)).toBe(false);
  expect(writes()).toBe(start);
  expect(store.setBranch("thr-a", "feat/a")).toBe(true);
  const settled = writes();
  expect(settled).toBe(start + 1);
  expect(store.setBranch("thr-a", "feat/a")).toBe(false);
  expect(writes()).toBe(settled);
  expect(store.setBranch("thr-a", null)).toBe(true);
  expect(store.branch("thr-a")).toBeNull();
});

test("which checkouts have no branch to show is one query for all of them, reading none of their stored work", () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
  onTestFinished(() => harness.lifecycle.dispose());
  const before = openStore(bb);
  const empty = { read: null, problem: null };
  const own = { read: { value: workspace("/own", ["own"]), at: 1 }, problem: null };
  before.setLocal("host-a", "/left", empty, "gitbutler");
  before.setLocal("host-b", "/bare", empty, "detached");
  before.setLocal("host-a", "/own", own);

  // As a restart opens it, counting the statements that read stored work.
  const db = bb.storage.database();
  const ran: string[] = [];
  const prepare = db.prepare.bind(db);
  const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
    const statement = prepare(sql);
    for (const method of ["get", "all"] as const) {
      const call = statement[method].bind(statement);
      statement[method] = ((...args: unknown[]) => {
        if (sql.includes("FROM local_facet")) ran.push(sql);
        return call(...args);
      }) as never;
    }
    return statement;
  }) as never);
  onTestFinished(() => spy.mockRestore());
  const store = openStore(bb);
  expect(store.gone("host-a", "/left")).toBe("gitbutler");
  expect(store.gone("host-b", "/bare")).toBe("detached");
  expect(store.gone("host-a", "/own")).toBeNull();
  expect(ran).toHaveLength(1);

  // A branch back, a branch gone, and a machine bb removed all move it.
  expect(store.setLocal("host-a", "/left", empty)).toBe(true);
  expect(store.gone("host-a", "/left")).toBeNull();
  expect(store.setLocal("host-a", "/own", empty, "not-git")).toBe(true);
  expect(store.gone("host-a", "/own")).toBe("not-git");
  store.forgetHost("host-a", 2);
  expect(store.gone("host-a", "/own")).toBeNull();
  expect(store.gone("host-b", "/bare")).toBe("detached");
});
