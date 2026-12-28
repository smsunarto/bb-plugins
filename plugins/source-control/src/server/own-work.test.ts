import { describe, expect, onTestFinished, test } from "vitest";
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
import { MIGRATIONS, openStore } from "./store.ts";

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

type Item = Record<string, unknown>;
const ran = (command: string, aggregatedOutput = ""): Item => ({
  type: "commandExecution",
  status: "completed",
  command,
  aggregatedOutput,
});
const edited = (path: string, status = "completed"): Item => ({
  type: "fileChange",
  status,
  changes: [{ path, kind: "update" }],
});

type Where = { path?: string; managed?: boolean; provider?: string | null };
type World = {
  workspaces: Record<string, WorkspaceValue>;
  threads: Record<string, Where>;
  logs: Record<string, { seq: number; createdAt: number; type: string; data: unknown }[]>;
  online: boolean;
  /** bb cannot serve a thread's log. */
  logsDown: boolean;
  /** Pages of a thread's log bb served. */
  pages: string[];
  pullRequests: Record<string, (typeof PR)[]>;
  ghCalls: string[];
};

function sharedFolder(threads: Record<string, Where>, workspace = othersWork()): World {
  return {
    workspaces: { [FOLDER]: workspace },
    threads,
    logs: {},
    online: true,
    logsDown: false,
    pages: [],
    pullRequests: {},
    ghCalls: [],
  };
}

function log(world: World, threadId: string, items: Item[], createdAt = Date.now()) {
  const events = (world.logs[threadId] ??= []);
  for (const item of items)
    events.push({ seq: events.length + 1, createdAt, type: "item/completed", data: { item } });
}

async function start(world: World, seed?: (db: any, migrate: (to: string[]) => void) => void) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "source-control",
    agentSkillIds: ["babysit-pr"],
    sdk: {
      threads: {
        get: (async ({ threadId }: { threadId: string }) => {
          const where = world.threads[threadId]!;
          return {
            ...makeThreadResponse({ id: threadId } as never),
            environment: {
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
        events: {
          list: (async (input: { threadId: string; limit: number; beforeSeq?: number }) => {
            world.pages.push(input.threadId);
            if (world.logsDown) throw new Error("service unavailable");
            return (world.logs[input.threadId] ?? [])
              .filter(({ seq }) => input.beforeSeq === undefined || seq < input.beforeSeq)
              .toReversed()
              .slice(0, input.limit);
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
    experimental_callHostRpc: async ({ method, input }) => {
      if (method === "workspace")
        return {
          ok: true,
          value: {
            state: "workspace",
            value: world.workspaces[(input as { path: string }).path],
          },
        };
      if (method === "renewWatch") return { watching: true };
      if (method === "forgeAccounts") return { ok: true, value: { accounts: [] } };
      throw new Error(`unexpected ${method}`);
    },
  });
  if (seed) seed(bb.storage.database(), (to) => bb.storage.migrate(bb.storage.database(), to));
  let current = harness;
  onTestFinished(() => current.lifecycle.dispose());
  const plugin = createSourceControl({
    now: () => Date.now(),
    serverExec: async (args, options) => {
      const run = (stdout: string) => ({ code: 0, stdout, stderr: "" });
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
    },
  });
  await plugin(bb);
  harness.runService("activation");
  const rpc = async <T>(method: string, input: unknown) =>
    (await current.behavior.callRpc(method, input)) as T;
  return {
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

describe("a thread in a folder other threads use", () => {
  test("that changed nothing shows nothing there, and the folder's work stays listed", async () => {
    const world = sharedFolder({ reader: {} });
    world.pullRequests["scott/forge-host"] = [PR];
    // It read others' commit and file, and committed the same words nowhere.
    log(world, "reader", [
      ran("git log --oneline -3 && git diff src/a.ts", "c0ffee1 Move gh to the host"),
      ran("cat src/a.ts > /tmp/copy.ts"),
      ran("git switch scott/forge-host", "Already on 'scott/forge-host'"),
      ran("cd ~/other && git commit -qm 'Something else'", "[main 1234567] Something else"),
      edited("/work/elsewhere/src/a.ts"),
      edited(`${FOLDER}/src/a.ts`, "failed"),
    ]);
    const app = await start(world);
    await app.refresh("reader");

    expect(await app.row("reader")).toEqual(NOTHING);
    expect(await app.status("reader")).toEqual({ state: "none" });
    expect(world.ghCalls).toEqual([]);
    expect((await app.listed()).read?.rows.map((row) => row.branch)).toContain("scott/forge-host");
  });

  test.each<[string, Item]>([
    ["a quoted message", ran(`git add -A && git commit -m "Move gh to the host"`)],
    ["a message in a shell's quotes", ran(`bash -lc "git commit -qm \\"Move gh to the host\\""`)],
    [
      "a message on its own line",
      ran("git commit -q -F - <<'EOF'\nMove gh to the host\n\nWhy.\nEOF"),
    ],
    [
      "git's own answer",
      ran("git cherry-pick 99", "[scott/forge-host c0ffee1] Move gh to the host"),
    ],
    ["a branch it made", ran("git fetch -q; git switch -c scott/forge-host origin/main")],
    ["a branch made with checkout", ran("git checkout -q -b 'scott/forge-host'")],
    ["a file it edited", edited(`${FOLDER}/src/a.ts`)],
    ["a file it edited, by its path in the folder", edited("src/a.ts")],
  ])("shows its work, known by %s", async (_, item) => {
    const world = sharedFolder({ worker: {} });
    world.pullRequests["scott/forge-host"] = [PR];
    log(world, "worker", [ran("ls"), item, ran("git status")]);
    const app = await start(world);
    await app.refresh("worker");

    const row = await app.row("worker");
    showsTheWork(row);
    expect(row).toMatchObject({ forge: { read: { value: { number: 482 } } } });
    expect(row.state === "checkout" && row.local.read?.value.uncommitted).toHaveLength(1);
  });

  test("shows its work once a later turn does some, with no tab open", async () => {
    const world = sharedFolder({ worker: {} });
    const app = await start(world);
    await app.turnEnds("worker");
    await settled();
    expect(await app.row("worker")).toEqual(NOTHING);

    log(world, "worker", [edited(`${FOLDER}/src/a.ts`)]);
    await app.turnEnds("worker");
    await settled();
    showsTheWork(await app.row("worker"));
  });

  test("shows the pull request it already had, and not the folder's", async () => {
    const world = sharedFolder({
      mover: { path: "/wt/mover", managed: true, provider: "git-worktree" },
    });
    world.workspaces["/wt/mover"] = makeWorkspace({
      path: "/wt/mover",
      branch: makeBranch({ name: "scott/mine" }),
    });
    world.pullRequests["scott/mine"] = [PR];
    const app = await start(world);
    await app.refresh("mover");
    world.threads.mover = {};
    await app.refresh("mover");

    expect(await app.row("mover")).toEqual(NOTHING);
    expect(await app.status("mover")).toMatchObject({
      branch: "scott/mine",
      pullRequest: { number: 482 },
    });
  });

  test("shows its work only while its branch is the one checked out", async () => {
    const world = sharedFolder({ worker: {}, other: {} });
    log(world, "worker", [ran(`git commit -m "Move gh to the host"`)]);
    const app = await start(world);
    await app.refresh("worker");
    showsTheWork(await app.row("worker"));

    const mine = world.workspaces[FOLDER]!;
    world.workspaces[FOLDER] = othersWork({
      branch: makeBranch({ name: "scott/other", head: "beef001" }),
    });
    log(world, "other", [ran("git switch -c scott/other")]);
    await app.refresh("other");
    showsTheWork(await app.row("other"), "scott/other");
    // At once, before anything asks about the thread again.
    expect(await app.row("worker")).toEqual(NOTHING);
    await app.refresh("worker");
    expect(await app.row("worker")).toEqual(NOTHING);

    world.workspaces[FOLDER] = mine;
    await app.refresh("other");
    expect(await app.row("other")).toEqual(NOTHING);
    await app.refresh("worker");
    showsTheWork(await app.row("worker"));
  });
});

test("a worktree bb made for the thread shows as before, and its log is never read", async () => {
  const world = sharedFolder({ own: { managed: true, provider: "git-worktree" } });
  const app = await start(world);
  await app.refresh("own");
  showsTheWork(await app.row("own"));
  expect(world.pages).toEqual([]);
});

test("a project folder bb cloned is shared too, though bb owns its path", async () => {
  const world = sharedFolder({ reader: { managed: true } });
  const app = await start(world);
  await app.refresh("reader");
  expect(await app.row("reader")).toEqual(NOTHING);
});

describe("until it is known whose work the folder holds", () => {
  test("the thread is loading, and answers once its log can be read", async () => {
    const world = sharedFolder({ reader: {} });
    world.logsDown = true;
    const app = await start(world);
    expect(await app.row("reader")).toEqual({ state: "pending" });
    await app.refresh("reader");
    expect(await app.row("reader")).toEqual({ state: "pending" });
    expect(await app.status("reader")).toEqual({ state: "pending" });

    world.logsDown = false;
    await app.refresh("reader");
    expect(await app.row("reader")).toEqual(NOTHING);
  });

  test("a folder that cannot be read says so, with none of what it held", async () => {
    const world = sharedFolder({ worker: {}, late: {} });
    log(world, "worker", [edited("src/a.ts")]);
    const app = await start(world);
    await app.refresh("worker");
    world.online = false;
    await new Promise((resolve) => setTimeout(resolve, 0));
    await app.restart();
    await app.refresh("late");
    expect(await app.row("late")).toMatchObject({
      state: "checkout",
      branch: null,
      key: null,
      local: { read: null, problem: { kind: "host-offline" } },
    });
    // The thread whose work it is keeps its last read.
    showsTheWork(await app.row("worker"));
  });
});

test("the answer survives a restart, without the logs or the machine", async () => {
  const world = sharedFolder({ reader: {}, worker: {} });
  log(world, "worker", [edited("src/a.ts")]);
  const app = await start(world);
  await app.refresh("reader");
  await app.refresh("worker");
  world.pages = [];
  await app.restart();
  expect(await app.row("reader")).toEqual(NOTHING);
  showsTheWork(await app.row("worker"));
  expect(world.pages).toEqual([]);
  expect(app.reads()).toBe(0);
});

test("more threads in the folder cost no more reads of it, nor a long log a second reading", async () => {
  const threads = Object.fromEntries(["a", "b", "c", "d"].map((id) => [id, {}]));
  const world = sharedFolder(threads);
  log(
    world,
    "a",
    Array.from({ length: 250 }, () => ran("ls")),
    Date.now() - 1_000,
  );
  const app = await start(world);
  await app.refresh("a");
  expect(world.pages).toEqual(["a", "a", "a"]);
  const reads = app.reads();
  // Placed in the store as bb lists them, each comes into view.
  for (const id of ["b", "c", "d"]) await app.turnEnds(id);
  await settled();
  const placed = app.reads();
  for (const id of ["b", "c", "d"]) await app.glance(id);
  expect(app.reads()).toBe(placed);
  expect(reads).toBe(1);
  for (const id of ["b", "c", "d"]) expect(await app.row(id)).toEqual(NOTHING);

  world.pages = [];
  await app.refresh("a");
  expect(world.pages).toEqual(["a"]);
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

  test.each<[string, Item]>([
    ["did work there", ran(`git commit -m "Move gh to the host"`)],
    ["ran a command that may have written a file there", ran("sed -i s/a/b/ src/a.ts")],
  ])("that %s still shows it", async (_, item) => {
    const world = sharedFolder({ old: {} });
    log(world, "old", [item, ran("ls")], LONG_AGO);
    const app = await start(world, before(["old"]));
    await app.refresh("old");
    showsTheWork(await app.row("old"));
  });

  test("that did nothing there never shows it again, nor the pull request it was given", async () => {
    const world = sharedFolder({ old: {} });
    world.pullRequests["scott/forge-host"] = [PR];
    log(world, "old", [ran("ls")], LONG_AGO);
    const app = await start(world, before(["old"]));
    expect(await app.row("old")).toEqual({ state: "pending" });
    await app.glance("old");
    expect(await app.row("old")).toEqual(NOTHING);
    expect(await app.status("old")).toEqual({ state: "none" });
    expect(world.ghCalls).toEqual([]);
  });

  test("keeps the pull request of another branch, which may be its own", async () => {
    const world = sharedFolder({ old: {} });
    world.pullRequests["scott/forge-host"] = [PR];
    world.workspaces[FOLDER] = othersWork({ branch: makeBranch({ name: "scott/other" }) });
    const app = await start(world, before(["old"]));
    await app.refresh("old");
    expect(await app.row("old")).toEqual(NOTHING);
    expect(await app.status("old")).toMatchObject({
      branch: "scott/forge-host",
      pullRequest: { number: 482 },
    });
  });

  test("in a worktree bb made shows as before at once", () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
    onTestFinished(() => harness.lifecycle.dispose());
    const db = bb.storage.database();
    before(["old"])(db, (to) => bb.storage.migrate(db, to));
    const path = "/data/plugins/environment-git-worktree/host-data/worktrees/env_1/repo";
    db.prepare(`UPDATE thread_placement SET json = replace(json, ?, ?)`).run(FOLDER, path);
    db.prepare(`UPDATE thread_checkout SET path = ?`).run(path);
    const store = openStore(bb);
    expect(store.placement("old")).toMatchObject({ state: "checkout", shared: false });
    expect(store.lastChange("old")).not.toBeNull();
  });
});
