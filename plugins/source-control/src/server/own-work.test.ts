import { describe, expect, onTestFinished, test, vi } from "vitest";
import {
  createFakePluginHost,
  makeHostResponse,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { deferred, makeBranch, makeWorkspace } from "../../test/builders.ts";
import type { ThreadChange, WorkspaceValue } from "../core/change.ts";
import type { HostRows } from "../core/review.ts";
import type { ThreadStatus } from "../core/status.ts";
import { createSourceControl } from "./server.ts";
import { MIGRATIONS, openStore } from "./store.ts";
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
    experimental_callHostRpc: async ({ method, input }) => {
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
    },
  });
  if (seed) seed(bb.storage.database(), (to) => bb.storage.migrate(bb.storage.database(), to));
  let current = harness;
  onTestFinished(() => current.lifecycle.dispose());
  const plugin = createSourceControl({
    now: () => Date.now(),
    serverExec: async (args, options) => {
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
    },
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
      "a long message",
      ran("git commit -qm \"$(cat <<'EOF'\nMove gh to the host\n\nWhy.\nEOF\n)\""),
    ],
    [
      "git's own answer",
      ran("git cherry-pick 99", "[scott/forge-host c0ffee1] Move gh to the host"),
    ],
    ["a branch it made", ran("git fetch -q; git switch -c scott/forge-host origin/main")],
    ["a branch made with checkout", ran("git checkout -q -b 'scott/forge-host'")],
    ["a branch made in full words", ran("git switch --create scott/forge-host")],
    ["a branch made without going to it", ran("git branch scott/forge-host HEAD~1")],
    [
      "a commit in a line that was interrupted",
      {
        ...ran("git commit -F m.txt && bun test", "[scott/forge-host c0ffee1] Moved since"),
        status: "interrupted",
      },
    ],
    [
      "a commit in a line that failed later",
      {
        ...ran(
          `git commit -m "Moved since" && bun test`,
          "[scott/forge-host c0ffee1] Moved since\n 1 file changed\n1 fail",
        ),
        status: "failed",
        exitCode: 1,
      },
    ],
    [
      "a branch made in a line that failed later",
      {
        ...ran(
          "git switch -c scott/forge-host && bun test",
          "Switched to a new branch 'scott/forge-host'\n1 fail",
        ),
        exitCode: 1,
      },
    ],
    ["a file it edited", edited(`${FOLDER}/src/a.ts`)],
    ["a file it edited, by a path from here", edited("./src/a.ts")],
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

  test.each<[string, Item]>([
    ["reads a branch's history", ran("git show-branch scott/forge-host")],
    ["searches for a branch", ran(`git log --grep="branch scott/forge-host"`)],
    ["reads a file that names a commit", ran("cat notes.md", "[x c0ffee1]")],
    ["writes the words down", ran("cat > a.md <<'E'\ngit switch -c scott/forge-host\nE")],
    ["failed", { ...ran("git switch -c scott/forge-host"), status: "failed", exitCode: 128 }],
    ["ended badly", { ...ran(`git commit -m "Move gh to the host"`), exitCode: 1 }],
    [
      "failed quietly after a commit",
      { ...ran(`git commit -qm "Move gh to the host" && false`), status: "failed", exitCode: 1 },
    ],
    [
      "was denied",
      {
        ...ran(
          "git switch -c scott/forge-host && git commit -m x",
          "Switched to a new branch 'scott/forge-host'\n[scott/forge-host c0ffee1] x",
        ),
        status: "failed",
        approvalStatus: "denied",
      },
    ],
    ["was interrupted", { ...ran("git switch -c scott/forge-host"), status: "interrupted" }],
    ["may not have run", ran(`git diff --cached --quiet || git commit -qm "Move gh to the host"`)],
    ["commits nothing", ran(`git commit --short -m "Move gh to the host"`)],
    ["is still running", { ...ran("git switch -c scott/forge-host"), status: "pending" }],
    [
      "found the branch there",
      ran(
        "git switch -c scott/forge-host; git status",
        "fatal: a branch named 'scott/forge-host' already exists",
      ),
    ],
    ["commits with another message", ran(`git commit -m "Move gh"`)],
  ])("shows nothing for a command that %s", async (_, item) => {
    const world = sharedFolder({ reader: {} });
    log(world, "reader", [item]);
    const app = await start(world);
    await app.refresh("reader");
    // Later events were once read less strictly than a log's first ones.
    log(world, "reader", [item]);
    await app.refresh("reader");
    expect(await app.row("reader")).toEqual(NOTHING);
  });

  test("an empty subject or path matches nothing", async () => {
    const world = sharedFolder(
      { reader: {} },
      othersWork({
        uncommitted: [],
        branch: makeBranch({
          commits: [
            { id: "c0ffee1", subject: "", createdAt: null, conflicted: false },
            { id: "c0ffee2", subject: "\\", createdAt: null, conflicted: false },
          ],
        }),
      }),
    );
    log(world, "reader", [ran(`git commit --allow-empty-message -m ""`), edited("")]);
    log(world, "reader", [ran(`git commit -m "other"`)]);
    const app = await start(world);
    await app.refresh("reader");
    expect(await app.row("reader")).toEqual(NOTHING);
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
    world.workspaces[FOLDER] = onOther();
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
    showsTheWork(await app.row("worker"));
    world.online = false;
    world.logsDown = true;
    await app.restart();
    await app.refresh("late");
    expect(await app.row("late")).toMatchObject({
      state: "checkout",
      branch: null,
      key: null,
      local: { read: null, problem: { kind: "host-offline" } },
    });
  });

  test("a folder that went offline keeps its last read, for the thread whose work it is", async () => {
    const world = sharedFolder({ worker: {}, late: {} });
    log(world, "worker", [edited("src/a.ts")]);
    const app = await start(world);
    await app.refresh("worker");
    world.online = false;
    await app.restart();
    await app.refresh("late");
    expect(await app.row("late")).toEqual(NOTHING);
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

const long = (count: number) => Array.from({ length: count }, () => ran("ls"));

describe("reading what threads did", () => {
  test("more threads in the folder cost no more reads of it", async () => {
    const world = sharedFolder({ a: {}, b: {}, c: {}, d: {} });
    world.online = false;
    const app = await start(world);
    // Placed while the folder could not be read, so nothing is known of what they did.
    for (const id of ["b", "c", "d"]) await app.refresh(id);
    world.online = true;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
    onTestFinished(() => void vi.useRealTimers());
    await app.refresh("a");
    const reads = app.reads();
    for (const id of ["b", "c", "d"]) expect(await app.row(id)).toEqual({ state: "pending" });
    for (const id of ["b", "c", "d"]) await app.glance(id);
    for (const id of ["b", "c", "d"]) expect(await app.row(id)).toEqual(NOTHING);
    expect(app.reads()).toBe(reads);
  });

  test("a log is read once, then only what is new in it", async () => {
    const world = sharedFolder({ a: {} });
    log(world, "a", long(250));
    const app = await start(world);
    await app.refresh("a");
    expect(world.served).toBe(250);
    await app.refresh("a");
    expect(world.served).toBe(250);
    log(world, "a", [edited("src/a.ts")]);
    await app.refresh("a");
    expect(world.served).toBe(251);
    showsTheWork(await app.row("a"));
  });

  test("a folder on a clean default branch needs no log", async () => {
    const world = sharedFolder({ a: {} }, resting());
    log(world, "a", long(250));
    const app = await start(world);
    await app.refresh("a");
    await app.turnEnds("a");
    await settled();
    expect(await app.row("a")).toEqual(NOTHING);
    expect(world.pages).toEqual([]);
  });

  test("a thread with little to read does not wait for ones with long logs", async () => {
    const world = sharedFolder({ long1: {}, long2: {}, long3: {}, short: {} });
    const held = deferred();
    for (const id of ["long1", "long2", "long3"]) {
      log(world, id, long(150));
      world.held[id] = held.promise;
    }
    log(world, "short", [edited("src/a.ts")]);
    const app = await start(world);
    const reading = ["long1", "long2", "long3"].map((id) => app.refresh(id));
    await settled();
    await app.refresh("short");
    showsTheWork(await app.row("short"));
    expect(await app.row("long1")).toEqual({ state: "pending" });
    held.resolve();
    await Promise.all(reading);
    for (const id of ["long1", "long2", "long3"]) expect(await app.row(id)).toEqual(NOTHING);
  });

  test("a log bb cannot serve is asked for once, and moves nothing", async () => {
    const world = sharedFolder({ a: {} });
    log(world, "a", [edited("src/a.ts")]);
    world.logsDown = true;
    const app = await start(world);
    await app.refresh("a");
    expect(world.pages).toEqual(["a"]);
    world.logsDown = false;
    await app.refresh("a");
    showsTheWork(await app.row("a"));
  });
});

describe("one read of a thread's log at a time", () => {
  /** A thread whose second page is on its way, while its turn ends. */
  const reading = async (world: World) => {
    const held = deferred();
    world.held.a = held.promise;
    const app = await start(world);
    const read = app.refresh("a");
    await settled();
    return {
      app,
      finish: async () => {
        await app.turnEnds("a");
        await settled();
        held.resolve();
        await read;
        await settled();
      },
    };
  };

  test("whoever asks meanwhile shares it", async () => {
    const world = sharedFolder({ a: {} });
    log(world, "a", long(250));
    const { app, finish } = await reading(world);
    await finish();
    expect(await app.row("a")).toEqual(NOTHING);
    expect(world.served).toBe(250);
  });

  test("and still gets what was logged since it began", async () => {
    const world = sharedFolder({ a: {} });
    log(world, "a", long(150));
    const { app, finish } = await reading(world);
    log(world, "a", [edited("src/a.ts")]);
    await finish();
    showsTheWork(await app.row("a"));
  });

  test("none while the branch out is known to be the thread's", async () => {
    const world = sharedFolder({ worker: {}, other: {} });
    log(world, "worker", [edited("src/a.ts")]);
    const app = await start(world);
    await app.refresh("worker");
    world.pages = [];
    log(world, "worker", [edited("src/b.ts")]);
    for (let glances = 0; glances < 3; glances++) await app.glance("worker");
    await app.turnEnds("worker");
    await settled();
    expect(world.pages).toEqual([]);

    // Its later edit, carried to the default branch, is read about once that matters.
    world.workspaces[FOLDER] = resting({ uncommitted: [{ path: "src/b.ts", kind: "modified" }] });
    await app.refresh("other");
    await app.glance("worker");
    expect(await app.row("worker")).toMatchObject({ state: "checkout", branch: "main" });
  });

  test("clients are told of work found, though a later page fails", async () => {
    const world = sharedFolder({ a: {} }, othersWork({ github: null }));
    world.logsDown = true;
    const app = await start(world);
    await app.refresh("a");
    world.logsDown = false;
    log(world, "a", [edited("src/a.ts"), ...long(2_149)]);
    world.failsAt = world.pages.length + 21;
    const told = app.told();
    await app.glance("a");
    expect(await app.row("a")).toMatchObject({ state: "checkout", branch: "scott/forge-host" });
    expect(app.told()).toBeGreaterThan(told);
  });
});

test("an event that cannot be read is passed over", async () => {
  const world = sharedFolder({ a: {} });
  const broken = {
    ...ran("ls"),
    get command(): string {
      throw new Error("too deep");
    },
  };
  const change = { path: "src/b.ts", kind: "update" };
  const huge = { ...edited(""), changes: Array.from({ length: 1_000_000 }, () => change) };
  log(world, "a", [broken, huge, edited("src/a.ts")]);
  const app = await start(world);
  await app.refresh("a");
  showsTheWork(await app.row("a"));
});

describe("a log bb stops serving part way", () => {
  const events = (count: number) => [
    edited("src/b.ts"),
    ...Array.from({ length: count - 2 }, () => ran("ls")),
    edited("src/a.ts"),
  ];

  test.each([
    ["is read again from where it was", 150, 2, 150],
    ["keeps the parts of a very long one it had", 2_150, 22, 2_150],
  ])("%s", async (_, count, failsAt, served) => {
    const world = sharedFolder({ a: {} });
    log(world, "a", events(count));
    world.failsAt = failsAt;
    const app = await start(world);
    await app.refresh("a");
    expect(world.pages).toHaveLength(failsAt);
    expect(await app.row("a")).toEqual({ state: "pending" });
    await app.refresh("a");
    showsTheWork(await app.row("a"));
    expect(world.served).toBe(served);
  });
});

describe("work done on the default branch", () => {
  const files = (path: string) => resting({ uncommitted: [{ path, kind: "modified" }] });
  const worked = async () => {
    const world = sharedFolder({ worker: {}, other: {} }, files("src/a.ts"));
    log(world, "worker", [edited("src/a.ts")]);
    const app = await start(world);
    await app.refresh("worker");
    expect(await app.row("worker")).toMatchObject({ state: "checkout", branch: "main" });
    return { world, app };
  };

  test("shows nothing once the branch is clean again", async () => {
    const { world, app } = await worked();
    world.workspaces[FOLDER] = resting();
    await app.refresh("worker");
    expect(await app.row("worker")).toEqual(NOTHING);
  });

  test("shows and commits none of what another thread edits there later", async () => {
    const { world, app } = await worked();
    world.workspaces[FOLDER] = files("src/other.ts");
    await app.refresh("worker");
    expect(await app.row("worker")).toEqual(NOTHING);
    const action = { kind: "commit", branch: "main", message: "Mine", paths: ["src/other.ts"] };
    const expected = { head: "a41c9e2", target: null };
    expect(await app.rpc("vcsAction", { threadId: "worker", action, expected })).toMatchObject({
      problem: { detail: NOTHING.reason },
    });
    expect(app.asked()).not.toContain("vcsAction");
  });

  test("shows its own commit there, read about once the edit is gone", async () => {
    const { world, app } = await worked();
    log(world, "worker", [ran(`git commit -qam "Move gh to the host"`)]);
    const { commits } = makeBranch({});
    world.workspaces[FOLDER] = resting({ branch: makeBranch({ name: "main", commits }) });
    await app.refresh("worker");
    expect(await app.row("worker")).toMatchObject({ state: "checkout", branch: "main" });
  });
});

describe("work done while another branch is out", () => {
  test("a branch made before it is switched to", async () => {
    const world = sharedFolder({ worker: {} }, resting());
    log(world, "worker", [ran("ls")]);
    const app = await start(world);
    await app.refresh("worker");
    log(world, "worker", [ran("git branch scott/forge-host")]);
    await app.refresh("worker");
    expect(await app.row("worker")).toEqual(NOTHING);
    world.workspaces[FOLDER] = othersWork();
    await app.refresh("worker");
    showsTheWork(await app.row("worker"));
  });

  test("a commit on a branch another thread left before anyone looked", async () => {
    const world = sharedFolder({ worker: {}, other: {} }, onOther());
    log(world, "worker", [ran(`git commit -qm "Move gh to the host"`)]);
    const app = await start(world);
    await app.refresh("worker");
    expect(await app.row("worker")).toEqual(NOTHING);
    world.workspaces[FOLDER] = othersWork({ uncommitted: [] });
    // Someone else's read of the folder is enough: nothing asks about this thread again.
    await app.refresh("other");
    showsTheWork(await app.row("worker"));
  });

  test("an uncommitted edit carried to another branch", async () => {
    const world = sharedFolder(
      { worker: {} },
      resting({ uncommitted: [{ path: "src/a.ts", kind: "modified" }] }),
    );
    log(world, "worker", [edited("src/a.ts")]);
    const app = await start(world);
    await app.refresh("worker");
    expect(await app.row("worker")).toMatchObject({ state: "checkout", branch: "main" });
    world.workspaces[FOLDER] = othersWork();
    await app.refresh("worker");
    showsTheWork(await app.row("worker"));
  });

  test("an edit someone else commits while the thread's tab is closed", async () => {
    const world = sharedFolder({ worker: {}, other: {} }, onOther());
    log(world, "worker", [edited("src/a.ts")]);
    const app = await start(world);
    await app.refresh("worker");
    expect(await app.row("worker")).toEqual(NOTHING);
    world.workspaces[FOLDER] = othersWork();
    await app.refresh("other");
    world.workspaces[FOLDER] = othersWork({ uncommitted: [] });
    await app.refresh("other");
    await app.restart();
    showsTheWork(await app.row("worker"));
  });

  test("a closed tab's row has its branch and pull request as soon as the branch is back", async () => {
    const world = sharedFolder({ worker: {}, other: {} });
    world.pullRequests["scott/forge-host"] = [PR];
    log(world, "worker", [ran(`git commit -m "Move gh to the host"`)]);
    log(world, "other", [ran("git switch -c scott/other")]);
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

  test("a thread that showed nothing shows later work when its row comes into view", async () => {
    const world = sharedFolder({ worker: {}, other: {} });
    const app = await start(world);
    await app.refresh("worker");
    expect(await app.row("worker")).toEqual(NOTHING);
    log(world, "worker", [edited("src/a.ts")]);
    await app.refresh("other");
    await app.glance("worker");
    showsTheWork(await app.row("worker"));
  });
});

describe("while none of the thread's work is checked out", () => {
  const head = { head: "c0ffee1" };
  const expected = { head: "c0ffee1", target: null };
  const NO_CHECKOUT = {
    status: "failed",
    problem: { kind: "moved", detail: "This thread has no checkout." },
  };
  const close = (number: number) => ({
    action: { kind: "close" },
    expected: { number, ...head },
  });

  test("nothing reads or writes the folder's work for it", async () => {
    const world = sharedFolder({ reader: {}, worker: {} });
    world.pullRequests["scott/forge-host"] = [PR];
    log(world, "worker", [edited("src/a.ts")]);
    const app = await start(world);
    await app.refresh("worker");
    await app.refresh("reader");
    const threadId = "reader";
    const refused = { problem: { detail: NOTHING.reason } };
    const branch = "scott/forge-host";
    for (const action of [
      { kind: "commit", branch, message: "Mine", paths: ["src/a.ts"] },
      { kind: "push", branch, force: false, acceptedLoss: [] },
    ])
      expect(await app.rpc("vcsAction", { threadId, action, expected })).toMatchObject(refused);
    expect(await app.rpc("patches", { threadId, source: { kind: "uncommitted" } })).toMatchObject(
      refused,
    );
    expect(await app.rpc("baseHistory", { threadId, from: "a41c9e2", limit: 5 })).toMatchObject(
      refused,
    );
    expect(await app.rpc("createPullRequest", { threadId, branch, ...head })).toEqual({
      ok: false,
      message: NOTHING.reason,
    });
    expect(await app.rpc("forgeAction", { threadId, ...close(482) })).toEqual(NO_CHECKOUT);
    expect(app.asked()).toEqual([]);
    expect(world.writes).toEqual([]);
  });

  test("the pull request it had before is not written to from there", async () => {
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
    expect(await app.status("mover")).toMatchObject({ pullRequest: { number: 482 } });
    expect(await app.rpc("forgeAction", { threadId: "mover", ...close(482) })).toEqual(NO_CHECKOUT);
    expect(world.writes).toEqual([]);
  });

  test("it is not told of a pull request being made there", async () => {
    const world = sharedFolder({ reader: {}, worker: {} });
    log(world, "worker", [edited("src/a.ts")]);
    const app = await start(world);
    await app.refresh("worker");
    await app.refresh("reader");
    const started = { threadId: "worker", branch: "scott/forge-host", ...head };
    expect(await app.rpc("createPullRequest", started)).toEqual({ ok: true, threadId: CHILD });
    expect(await app.rpc("publishRequests", { threadId: "worker" })).toMatchObject({
      requests: [{ threadId: CHILD }],
    });
    expect(await app.rpc("publishRequests", { threadId: "reader" })).toEqual({ requests: [] });
  });

  test("the page still reads the folder's Change, with no thread's work there", async () => {
    const world = sharedFolder({ reader: {} });
    const app = await start(world);
    await app.refresh("reader");
    expect(await app.row("reader")).toEqual(NOTHING);
    const row = (await app.listed()).read!.rows.find((each) => each.branch === "scott/forge-host")!;
    const revision = {
      head: "c0ffee1",
      base: "a41c9e2",
      source: { kind: "host", hostId: "host-a", path: FOLDER },
    };
    const answer = await app.rpc("changePatches", { key: row.key, revision, paths: ["src/a.ts"] });
    expect(answer).toMatchObject({ ok: true });
    expect(app.asked()).toContain("range");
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

  test("that did work there still shows it", async () => {
    const world = sharedFolder({ old: {} });
    log(world, "old", [ran(`git commit -m "Move gh to the host"`), ran("ls")]);
    const app = await start(world, before(["old"]));
    await app.refresh("old");
    showsTheWork(await app.row("old"));
  });

  test("that did nothing there never shows it again, nor the pull request it was given", async () => {
    const world = sharedFolder({ old: {} });
    world.pullRequests["scott/forge-host"] = [PR];
    log(world, "old", [ran("ls")]);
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

  test.each<[string, Where]>([
    ["has no checkout any more", { environment: null }],
    ["moved to one of its own", { path: "/wt/old", managed: true, provider: "git-worktree" }],
  ])("that %s gets no pull request from the folder", async (_, old) => {
    const world = sharedFolder({ old, other: {} });
    world.pullRequests["scott/forge-host"] = [PR];
    const app = await start(world, (db, migrate) => {
      before(["old"])(db, migrate);
      db.prepare(`DELETE FROM thread_change`).run();
    });
    await app.refresh("other");
    await app.glance("old");
    expect(await app.status("old")).toEqual({ state: old.path ? "pending" : "none" });
    expect(world.ghCalls).toEqual([]);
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

  test("in a checkout bb made for it another way has its branch at a glance", async () => {
    const world = sharedFolder({ old: { managed: true, provider: "another-provider" }, other: {} });
    const app = await start(world, before(["old"]));
    await app.refresh("other");
    world.workspaces[FOLDER] = onOther();
    await app.refresh("other");
    await app.glance("old");
    expect(await app.row("old")).toMatchObject({ state: "checkout", branch: "scott/other" });
  });

  test("on a machine named like a worktree's path is still asked about", () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
    onTestFinished(() => harness.lifecycle.dispose());
    const db = bb.storage.database();
    before(["old"])(db, (to) => bb.storage.migrate(db, to));
    db.prepare(`UPDATE thread_placement SET json = replace(json, ?, ?)`).run(
      "studio-mac",
      "/plugins/environment-git-worktree/host-data/worktrees/",
    );
    expect(openStore(bb).placement("old")).not.toHaveProperty("shared");
  });

  test("in a worktree bb made shows as before at once", async () => {
    const world = sharedFolder({ old: { managed: true, provider: "git-worktree" } });
    const app = await start(world, (db, migrate) => {
      before(["old"])(db, migrate);
      const path = "/data/plugins/environment-git-worktree/host-data/worktrees/env_1/repo";
      db.prepare(`UPDATE thread_placement SET json = replace(json, ?, ?)`).run(FOLDER, path);
      for (const table of ["thread_checkout", "local_facet"])
        db.prepare(`UPDATE ${table} SET path = ?`).run(path);
    });
    showsTheWork(await app.row("old"));
    expect(world.pages).toEqual([]);
  });
});
