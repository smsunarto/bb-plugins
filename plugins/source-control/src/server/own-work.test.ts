import { describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import {
  createFakePluginHost,
  makeHostResponse,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { makeBranch, makeWorkspace } from "../../test/builders.ts";
import type { ThreadChange, WorkspaceValue } from "../core/change.ts";
import type { HostRows } from "../core/review.ts";
import type { ThreadStatus } from "../core/status.ts";
import { createSourceControl } from "./server.ts";
import { MIGRATIONS } from "./store.ts";
import { WATCH_TICK_MS } from "./watch.ts";

const FOLDER = "/work/bb-plugins";
const NOTHING = { state: "none", reason: "This thread has no branch of its own here." };
const PR = {
  number: 482,
  url: "https://github.com/smsunarto/bb-plugins/pull/482",
  title: "Route gh through the checkout host",
  state: "OPEN",
  isDraft: false,
  headRefOid: "c0ffee1",
  baseRefName: "main",
  reviewDecision: null,
  headRepositoryOwner: { login: "smsunarto" },
  commits: { nodes: [] },
};

/** Someone else's branch, commit and uncommitted file, in a folder every thread of the project uses. */
const othersWork = (overrides: Parameters<typeof makeWorkspace>[0] = {}) =>
  makeWorkspace({
    path: FOLDER,
    uncommitted: [{ path: "src/a.ts", kind: "modified" }],
    ...overrides,
  });

/** The thread Create PR starts. */
const CHILD = "create-pr";

type Item = Record<string, unknown>;
const ran = (command: string, aggregatedOutput = ""): Item => ({
  type: "commandExecution",
  status: "completed",
  command,
  aggregatedOutput,
});
const COMMITTED = "[scott/forge-host c0ffee1] Move gh to the host";
/** The folder on another thread's branch, with nothing of anyone else's there. */
const onOther = () =>
  othersWork({
    uncommitted: [],
    branch: makeBranch({
      name: "scott/other",
      head: "beef001",
      commits: [{ id: "beef001", subject: "Other work", createdAt: null, conflicted: false }],
    }),
  });
/** The folder as it rests: its default branch, with nothing to commit or push. */
const resting = (overrides: Parameters<typeof makeWorkspace>[0] = {}) =>
  othersWork({
    uncommitted: [],
    branch: makeBranch({ name: "main", head: "a41c9e2", commits: [], ahead: 0 }),
    ...overrides,
  });
const edited = (path: string, status = "completed"): Item => ({
  type: "fileChange",
  status,
  changes: [{ path, kind: "update" }],
});

/** `environment: null`: bb gave the thread no environment, or took it away. */
type Where = { path?: string; managed?: boolean; provider?: string | null; environment?: null };
type World = {
  workspaces: Record<string, WorkspaceValue>;
  threads: Record<string, Where>;
  logs: Record<string, { seq: number; type: string; data: unknown }[]>;
  online: boolean;
  /** bb cannot serve a thread's log. */
  logsDown: boolean;
  /** Pages of a thread's log bb was asked for, and how many events it gave. */
  pages: string[];
  served: number;
  /** Holds back every page of a thread's log after its first, once bb has read it. */
  held: Record<string, Promise<void>>;
  /** The page that fails, counting every one asked for. */
  failsAt: number | null;
  /** Placing a thread fails: bb cannot say where it is. */
  threadsDown: boolean;
  pullRequests: Record<string, (typeof PR)[]>;
  ghCalls: string[];
  /** Pull requests closed on GitHub. */
  writes: string[];
};

function sharedFolder(threads: Record<string, Where>, workspace = othersWork()): World {
  return {
    workspaces: { [FOLDER]: workspace },
    threads,
    logs: {},
    online: true,
    logsDown: false,
    pages: [],
    served: 0,
    held: {},
    failsAt: null,
    threadsDown: false,
    pullRequests: {},
    ghCalls: [],
    writes: [],
  };
}

function log(world: World, threadId: string, items: Item[]) {
  const events = (world.logs[threadId] ??= []);
  for (const item of items)
    events.push({ seq: events.length + 1, type: "item/completed", data: { item } });
}

/** What the machine answers. */
const hostAnswers =
  (world: World) =>
  async ({ method, input }: { method: string; input?: unknown }) => {
    if (method === "workspace")
      return {
        ok: true,
        value: {
          state: "workspace",
          value: world.workspaces[(input as { path: string }).path],
        },
      };
    if (method === "range" || method === "patches" || method === "baseHistory")
      return {
        ok: true,
        value:
          method === "range"
            ? { kind: "patches", files: [] }
            : method === "patches"
              ? { files: [] }
              : { commits: [], hasMore: false },
      };
    if (method === "vcsAction") return { status: "done" };
    if (method === "renewWatch") return { watching: true };
    if (method === "forgeAccounts") return { ok: true, value: { accounts: [] } };
    throw new Error(`unexpected ${method}`);
  };

/** What GitHub answers `gh`. */
const ghAnswers =
  (world: World) => async (args: readonly string[], options?: { stdin?: string | undefined }) => {
    const run = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    if (args[1] === "close") {
      world.writes.push(args[2]!);
      return run("");
    }
    if (args[0] === "auth")
      return run(
        args[1] === "token"
          ? "tok-smsunarto\n"
          : "github.com\n  ✓ Logged in to github.com account smsunarto (keyring)\n  - Active account: true",
      );
    const { query = "", variables = {} } = JSON.parse(String(options?.stdin ?? "{}"));
    const all = Object.entries(world.pullRequests);
    const head = variables.branch ?? all.find(([, [pr]]) => pr?.number === variables.number)?.[0];
    world.ghCalls.push(head);
    const nodes = (world.pullRequests[head] ?? []).map((pr) =>
      Object.assign({ headRefName: head }, pr),
    );
    const repository = query.includes("pullRequest(number:")
      ? { pullRequest: nodes[0] ?? null }
      : { pullRequests: { nodes } };
    return run(JSON.stringify({ data: { repository } }));
  };

async function start(world: World, seed?: (db: any, migrate: (to: string[]) => void) => void) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "source-control",
    agentSkillIds: ["babysit-pr"],
    sdk: {
      threads: {
        get: (async ({ threadId }: { threadId: string }) => {
          if (world.threadsDown) throw new Error("service unavailable");
          if (threadId === CHILD)
            return makeThreadResponse({ id: CHILD, status: "active" } as never);
          const where = world.threads[threadId]!;
          return {
            ...makeThreadResponse({ id: threadId } as never),
            environment:
              where.environment === null
                ? null
                : {
                    id: `env-${threadId}`,
                    hostId: "host-a",
                    path: where.path ?? FOLDER,
                    status: "ready",
                    branchName: null,
                    projectId: "proj-1",
                    managed: where.managed ?? false,
                    environmentProviderId:
                      where.provider === undefined ? "project-checkout" : where.provider,
                  },
          };
        }) as never,
        spawn: (async () => makeThreadResponse({ id: CHILD } as never)) as never,
        events: {
          list: (async (input: {
            threadId: string;
            limit: number;
            order?: "asc" | "desc";
            afterSeq?: number;
            beforeSeq?: number;
          }) => {
            world.pages.push(input.threadId);
            if (world.logsDown || world.pages.length === world.failsAt)
              throw new Error("service unavailable");
            const { afterSeq = 0, beforeSeq = Infinity } = input;
            const found = (world.logs[input.threadId] ?? []).filter(
              ({ seq }) => seq > afterSeq && seq < beforeSeq,
            );
            const page = (input.order === "asc" ? found : found.toReversed()).slice(0, input.limit);
            world.served += page.length;
            if (afterSeq > 0) await world.held[input.threadId];
            return page;
          }) as never,
        },
      } as never,
      hosts: {
        get: (async ({ hostId }: { hostId: string }) =>
          makeHostResponse({
            id: hostId,
            name: "studio-mac",
            status: world.online ? "connected" : "disconnected",
          } as never)) as never,
      } as never,
    },
    experimental_callHostRpc: hostAnswers(world),
  });
  if (seed) seed(bb.storage.database(), (to) => bb.storage.migrate(bb.storage.database(), to));
  let current = harness;
  onTestFinished(() => current.lifecycle.dispose());
  const plugin = createSourceControl({
    now: () => Date.now(),
    serverExec: ghAnswers(world),
  });
  await plugin(bb);
  harness.runService("activation");
  const rpc = async <T>(method: string, input: unknown) =>
    (await current.behavior.callRpc(method, input)) as T;
  return {
    rpc,
    /** What was asked of a machine, but for reads of its checkouts. */
    asked: () =>
      current.inspection.experimental_hostRpcCalls
        .map((call) => call.method)
        .filter((method) => !["workspace", "renewWatch", "forgeAccounts"].includes(method)),
    /** How often clients were told that something they show changed. */
    told: () => current.inspection.experimental_rpcInvalidations.length,
    /** The thread's tab is open until the returned function is called. */
    openTab: (threadId: string) =>
      current.behavior.experimental_watchRpc("changeForThread", { key: threadId }),
    refresh: (threadId: string) => rpc("refreshThread", { threadId }),
    row: async (threadId: string) =>
      (await rpc<Record<string, ThreadChange>>("changeForThread", { keys: [threadId] }))[threadId]!,
    status: async (threadId: string) =>
      (await rpc<Record<string, ThreadStatus>>("statusForThread", { keys: [threadId] }))[threadId]!,
    listed: async () =>
      (await rpc<Record<string, HostRows>>("hostChanges", { keys: ["host-a"] }))["host-a"]!,
    turnEnds: (threadId: string) =>
      current.behavior.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id: threadId }),
        lastAssistantText: "Done.",
      } as never),
    /** A sidebar row for the thread comes into view, and leaves it once read. */
    glance: async (threadId: string) => {
      const stop = current.behavior.experimental_watchRpc("statusForThread", { key: threadId });
      await settled();
      stop();
    },
    reads: () =>
      current.inspection.experimental_hostRpcCalls.filter((call) => call.method === "workspace")
        .length,
    restart: async () => {
      const next = await current.lifecycle.reload(plugin);
      current = next.harness;
      current.runService("activation");
    },
  };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 60));

/** Shows the folder's branch and files, as every thread there did before. */
const showsTheWork = (row: ThreadChange, branch = "scott/forge-host") => {
  expect(row).toMatchObject({ state: "checkout", branch });
  expect(row.state === "checkout" && row.key).toBeTruthy();
};

describe("work done while another branch is out", () => {
  test("a branch made before it is switched to", async () => {
    const world = sharedFolder({ worker: {} }, resting());
    log(world, "worker", [ran("ls")]);
    const app = await start(world);
    await app.refresh("worker");
    log(world, "worker", [
      ran(
        "git worktree add -b scott/forge-host ../it",
        "Preparing worktree (new branch 'scott/forge-host')",
      ),
    ]);
    await app.refresh("worker");
    expect(await app.row("worker")).toEqual(NOTHING);
    world.workspaces[FOLDER] = othersWork();
    await app.refresh("worker");
    showsTheWork(await app.row("worker"));
  });

  test("a closed tab's row has its branch and pull request as soon as the branch is back", async () => {
    const world = sharedFolder({ worker: {}, other: {} });
    world.pullRequests["scott/forge-host"] = [PR];
    log(world, "worker", [ran("git commit", COMMITTED)]);
    log(world, "other", [
      ran("git switch -c scott/other", "Switched to a new branch 'scott/other'"),
    ]);
    const app = await start(world);
    await app.refresh("worker");
    world.workspaces[FOLDER] = onOther();
    await app.refresh("other");
    await app.refresh("worker");
    expect(await app.row("worker")).toEqual(NOTHING);
    world.workspaces[FOLDER] = othersWork();
    await app.refresh("other");
    const mine = { branch: "scott/forge-host", pullRequest: { number: 482 } };
    expect(await app.status("worker")).toMatchObject(mine);
    await app.glance("worker");
    showsTheWork(await app.row("worker"));
    expect(await app.status("worker")).toMatchObject(mine);
  });
});

describe("a thread from before bb asked whose work it is", () => {
  const LONG_AGO = Date.parse("2026-01-01");
  /** The database as the build before left it: every thread there showed the folder's branch. */
  const before = (threads: string[]) => (db: any, migrate: (to: string[]) => void) => {
    migrate(
      MIGRATIONS.slice(
        0,
        MIGRATIONS.findIndex((each) => each.includes("TABLE thread_work ")),
      ),
    );
    db.prepare(`INSERT INTO local_facet (host_id, path, json) VALUES (?, ?, ?)`).run(
      "host-a",
      FOLDER,
      JSON.stringify({ read: { value: othersWork(), at: LONG_AGO }, problem: null }),
    );
    for (const id of threads) {
      const placement = {
        hostId: "host-a",
        hostName: "studio-mac",
        path: FOLDER,
        environmentId: `env-${id}`,
      };
      db.prepare(`INSERT INTO thread_placement (thread_id, json, updated_at) VALUES (?, ?, 1)`).run(
        id,
        JSON.stringify({ state: "checkout", placement }),
      );
      db.prepare(`INSERT INTO thread_checkout (thread_id, host_id, path) VALUES (?, ?, ?)`).run(
        id,
        "host-a",
        FOLDER,
      );
      db.prepare(`INSERT INTO thread_branch (thread_id, branch) VALUES (?, ?)`).run(
        id,
        "scott/forge-host",
      );
      db.prepare(
        `INSERT INTO thread_change (thread_id, change_key, host_id, host_name) VALUES (?, ?, ?, ?)`,
      ).run(id, "gh:smsunarto/bb-plugins:smsunarto:scott/forge-host", "host-a", "studio-mac");
    }
  };

  test("keeps a pull request it gets later, whoever is on its branch then", async () => {
    const world = sharedFolder({ old: {} });
    world.pullRequests["scott/mine"] = [PR];
    const app = await start(world, before(["old"]));
    await app.refresh("old");
    expect(await app.status("old")).toEqual({ state: "none" });
    const branch = makeBranch({ name: "scott/mine" });
    world.threads.old = { path: "/wt/old", managed: true, provider: "git-worktree" };
    world.workspaces["/wt/old"] = makeWorkspace({ path: "/wt/old", branch });
    await app.refresh("old");
    world.threads.old = {};
    world.workspaces[FOLDER] = othersWork({ branch });
    await app.refresh("old");
    expect(await app.row("old")).toEqual(NOTHING);
    expect(await app.status("old")).toMatchObject({ pullRequest: { number: 482 } });
  });

  test("asks bb where it is again when that failed the first time", async () => {
    const world = sharedFolder({ old: {}, other: {} });
    log(world, "old", [edited("src/a.ts")]);
    const app = await start(world, before(["old"]));
    await app.refresh("other");
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    world.threadsDown = true;
    const close = app.openTab("old");
    await vi.advanceTimersByTimeAsync(100);
    expect(await app.row("old")).toEqual({ state: "pending" });
    world.threadsDown = false;
    await vi.advanceTimersByTimeAsync(WATCH_TICK_MS + 1_000);
    showsTheWork(await app.row("old"));
    close();
  });
});
