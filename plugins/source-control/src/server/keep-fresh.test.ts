/**
 * The Changes list's rows with no Review page open: how old they get, what
 * keeping them so costs, and that nothing reads twice. Driven through the
 * plugin as bb runs it, on a fake clock, against a GitHub and hosts that
 * count what they are asked.
 */
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vite-plus/test";
import {
  createFakePluginHost,
  makeHostResponse,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { makeBranch, makeWorkspace } from "../../test/builders.ts";
import type { Exec, RunResult } from "../forge/github.ts";
import { PAGE_SOURCES_TAG } from "../core/ids.ts";
import type { ChangeDetail, HostRows, PageSources, SourceRows } from "../core/review.ts";
import { createSourceControl } from "./server.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

type Pr = {
  number: number;
  branch: string;
  head: string;
  updatedAt: string;
  state?: "OPEN" | "MERGED";
  checks?: { SUCCESS?: number; FAILURE?: number; IN_PROGRESS?: number };
};
type World = {
  /** The accounts signed in on the server, the active one first. */
  accounts: string[];
  asked: Pr[];
  mine: Pr[];
  hosts: Record<
    string,
    {
      online: boolean;
      checkouts: string[];
      accounts?: string[];
      /** Answers the sign-in check in place of `accounts`. */
      signIns?: () => Promise<unknown>;
      /** What a checkout holds, in place of one branch named for its path. */
      workspace?: (path: string) => unknown;
    }
  >;
  /** Calls that reached a host bb has disconnected. */
  asleep: string[];
  /** Pull requests whose repository no account can see any more. */
  unseen?: number[];
  /** Holds a pull request read open until it resolves. */
  hold?: Promise<void>;
  /** Holds an inbox read open until it resolves. */
  holdInbox?: Promise<void>;
  /** Holds the server's sign-in check open until it resolves. */
  holdAuth?: Promise<void>;
  /** bb never answers whether a host is connected. */
  muteHosts?: boolean;
  /** How GitHub answers an inbox read in place of the rows. */
  inboxFails?: Partial<RunResult>;
  rateLimit?: { remaining: number; resetAt: string };
  /** Calls GitHub got: what for, as whom, and when. */
  calls: { kind: "inbox" | "pr" | "auth"; login: string; at: number }[];
  reads: { hostId: string; path: string; unwatched: boolean; at: number }[];
};

const pr = (number: number, overrides: Partial<Pr> = {}): Pr => ({
  number,
  branch: `fix/${number}`,
  head: `beef${number}`,
  updatedAt: "2026-12-01T00:00:00Z",
  checks: { SUCCESS: 3 },
  ...overrides,
});

const nodeOf = (each: Pr) => ({
  number: each.number,
  url: `https://github.com/acme/api/pull/${each.number}`,
  title: `Fix ${each.number}`,
  state: each.state ?? "OPEN",
  isDraft: false,
  updatedAt: each.updatedAt,
  headRefName: each.branch,
  baseRefName: "main",
  headRefOid: each.head,
  mergeable: "MERGEABLE",
  reviewDecision: null,
  author: { login: "mira" },
  repository: { name: "api", owner: { login: "acme" } },
  headRepositoryOwner: { login: "acme" },
  commits: {
    nodes: [
      {
        commit: {
          statusCheckRollup: {
            contexts: {
              checkRunCountsByState: Object.entries(each.checks ?? {}).map(([state, count]) => ({
                state,
                count,
              })),
            },
          },
        },
      },
    ],
  },
});

const ok = (data: unknown): RunResult => ({ code: 0, stdout: JSON.stringify(data), stderr: "" });

/** What `gh auth status` prints for these logins, the active one first. */
const authStatus = (accounts: readonly string[]): RunResult =>
  accounts.length === 0
    ? { code: 1, stdout: "", stderr: "You are not logged into any GitHub hosts." }
    : {
        code: 0,
        stdout: accounts
          .map(
            (each, index) =>
              `  ✓ Logged in to github.com account ${each} (keyring)\n  - Active account: ${index === 0}`,
          )
          .join("\n"),
        stderr: "",
      };

function github(world: World): Exec {
  return async (args, { stdin, env }) => {
    const login = env?.GH_TOKEN?.replace("token-", "") ?? world.accounts[0] ?? "";
    const count = (kind: World["calls"][number]["kind"]) =>
      world.calls.push({ kind, login, at: Date.now() });
    if (args[1] === "token") return { code: 0, stdout: `token-${args.at(-1)}`, stderr: "" };
    if (args[0] === "auth") {
      if (world.accounts.length > 0) count("auth");
      await world.holdAuth;
      return authStatus(world.accounts);
    }
    const { query, variables } = JSON.parse(stdin!) as {
      query: string;
      variables: { number?: number; branch?: string };
    };
    if (query.includes("mine: search")) {
      count("inbox");
      await world.holdInbox;
      if (world.inboxFails) return { code: 1, stdout: "", stderr: "", ...world.inboxFails };
      const open = (list: Pr[]) => ({
        nodes: list.filter((each) => each.state !== "MERGED").map(nodeOf),
      });
      return ok({
        data: {
          mine: open(world.mine),
          asked: open(world.asked),
          rateLimit: world.rateLimit ?? { remaining: 4_900, resetAt: "2026-12-27T13:00:00Z" },
        },
      });
    }
    count("pr");
    await world.hold;
    const all = [...world.mine, ...world.asked];
    if (
      all.some(
        (each) =>
          world.unseen?.includes(each.number) &&
          (each.number === variables.number || each.branch === variables.branch),
      )
    )
      return { code: 1, stdout: "", stderr: "Could not resolve to a Repository" };
    if (variables.number !== undefined) {
      const found = all.find((each) => each.number === variables.number);
      return ok({ data: { repository: { pullRequest: found ? nodeOf(found) : null } } });
    }
    const nodes = all.filter((each) => each.branch === variables.branch).map(nodeOf);
    return ok({ data: { repository: { pullRequests: { nodes } } } });
  };
}

/** A checkout whose branch is named for its path, with one commit so the list shows it. */
const checkoutAt = (path: string) => {
  const name = path.split("/").at(-1)!.replace("-", "/");
  const only = makeBranch({
    name,
    commits: [{ id: "c0ffee", subject: "Work", createdAt: null, conflicted: false }],
  });
  return makeWorkspace({
    path,
    checkedOut: name,
    branch: only,
    github: { repo: { owner: "acme", name: "api" }, headOwner: "acme" },
  });
};

function makeWorld(overrides: Partial<World> = {}): World {
  return {
    accounts: ["mira"],
    asked: [],
    mine: [],
    hosts: {},
    calls: [],
    reads: [],
    asleep: [],
    ...overrides,
  };
}

const threadId = (path: string) => `thr${path.replaceAll("/", "_")}`;

/** The plugin on `world`, each checkout already placed by a look at its thread, as bb would have it. */
async function start(world: World) {
  const byThread = new Map(
    Object.entries(world.hosts).flatMap(([hostId, host]) =>
      host.checkouts.map((path) => [threadId(path), { hostId, path }] as const),
    ),
  );
  const { bb, harness } = createFakePluginHost({
    pluginId: "source-control",
    agentSkillIds: ["babysit-pr"],
    sdk: {
      threads: {
        get: (async ({ threadId: id }: { threadId: string }) => {
          const where = byThread.get(id);
          return {
            ...makeThreadResponse({ id } as never),
            environment: where && { id: `env-${id}`, status: "ready", branchName: null, ...where },
          };
        }) as never,
      },
      hosts: {
        get: (async ({ hostId }: { hostId: string }) => {
          if (world.muteHosts) await new Promise(() => {});
          return makeHostResponse({
            id: hostId,
            name: hostId,
            status: world.hosts[hostId]!.online ? "connected" : "disconnected",
          } as never);
        }) as never,
        list: (async () =>
          Object.keys(world.hosts).map((id) =>
            makeHostResponse({ id, name: id } as never),
          )) as never,
      },
    },
    experimental_callHostRpc: async ({ method, hostId, input }) => {
      if (!world.hosts[hostId]!.online) {
        world.asleep.push(method);
        throw new Error(`${method} reached a sleeping host`);
      }
      if (method === "forgeAccounts")
        return (
          world.hosts[hostId]!.signIns?.() ?? {
            ok: true,
            value: { accounts: world.hosts[hostId]!.accounts ?? [] },
          }
        );
      if (method === "forgeReview")
        return { ok: true, value: { kind: "inbox", entries: [], pausedUntil: null } };
      if (method !== "workspace") throw new Error(`unexpected ${method}`);
      const { path, unwatched } = input as { path: string; unwatched?: true };
      world.reads.push({ hostId, path, unwatched: unwatched === true, at: Date.now() });
      return (
        world.hosts[hostId]!.workspace?.(path) ?? {
          ok: true,
          value: { state: "workspace", value: checkoutAt(path) },
        }
      );
    },
  });
  const plugin = createSourceControl({ serverExec: github(world), now: () => Date.now() });
  await plugin(bb);
  let current = harness;
  onTestFinished(() => current.lifecycle.dispose());
  /** Everything bb starts once the plugin is active. */
  const startServices = () =>
    current.inspection.registrations.services.map(({ name }) => current.behavior.runService(name));
  for (const id of byThread.keys())
    void current.behavior.callRpc("refreshThread", { threadId: id });
  await advance(200);
  const call = async <T>(method: string, input: unknown) => {
    const answer = current.behavior.callRpc(method, input);
    await advance(10);
    return (await answer) as T;
  };
  return {
    startServices,
    byThread,
    behavior: () => current.behavior,
    /** bb loads the plugin again on the same database: the old instance stops, a new one starts. */
    reload: async () => {
      current = (await current.lifecycle.reload(plugin)).harness;
      return startServices();
    },
    inbox: async (login = "mira") =>
      (await call<Record<string, SourceRows>>("inbox", { keys: [login] }))[login]!,
    host: async (hostId: string) =>
      (await call<Record<string, HostRows>>("hostChanges", { keys: [hostId] }))[hostId]!,
    openPage: () => current.behavior.experimental_watchRpc("reviewPageOpen", { input: {} }),
    sources: () => call<PageSources>("pageSources", {}),
    detail: async (key: string) => {
      const answer = await call<Record<string, ChangeDetail>>("changeDetail", { keys: [key] });
      const detail = answer[key]!;
      if (detail.state !== "change") throw new Error(`expected a Change, got ${detail.state}`);
      return detail;
    },
    /** How often the page was told to read what carries `tag` again. */
    told: (tag: string) =>
      current.inspection.experimental_rpcInvalidations.filter((tags) => tags?.includes(tag)).length,
  };
}

const times = (world: World, kind: World["calls"][number]["kind"], login?: string) =>
  world.calls
    .filter((each) => each.kind === kind && (login === undefined || each.login === login))
    .map((each) => each.at);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-27T12:00:00Z") });
});
afterEach(() => vi.useRealTimers());

test("checks that are still running are not news; their result is", async () => {
  const running = pr(1, { checks: { IN_PROGRESS: 9 } });
  const world = makeWorld({ mine: [running] });
  const { startServices } = await start(world);
  startServices();
  await advance(3 * MINUTE);
  world.calls = [];
  for (const left of [8, 5, 2]) {
    running.checks = { IN_PROGRESS: left, SUCCESS: 9 - left };
    await advance(2 * MINUTE);
  }
  expect(times(world, "pr")).toEqual([]);
  running.checks = { SUCCESS: 9 };
  await advance(2 * MINUTE + 5 * SECOND);
  expect(times(world, "pr")).toHaveLength(1);
});

test("a paused account answers no other read until its reset", async () => {
  const world = makeWorld({
    mine: [pr(1)],
    rateLimit: { remaining: 200, resetAt: "2026-12-27T12:40:00Z" },
  });
  const { startServices, behavior } = await start(world);
  startServices();
  await advance(MINUTE);
  const reading = behavior().callRpc("refreshChange", { key: "gh:acme/api:acme:fix/1" });
  await advance(SECOND);
  await reading;
  expect(times(world, "pr")).toEqual([]);
});

const REFUSED = { stderr: "gh: API rate limit exceeded for user ID 1. (HTTP 403)" };

/** Presses Retry on the account and waits it out; how often GitHub was asked for its inbox. */
const retryIn = async (world: World, { behavior }: Awaited<ReturnType<typeof start>>) => {
  world.calls = [];
  const done = behavior().callRpc("retryAccount", { login: "mira" });
  await advance(SECOND);
  await done;
  return times(world, "inbox").length;
};

test("Retry asks GitHub nothing while a rate limit holds, also right after a reload", async () => {
  const world = makeWorld({ inboxFails: REFUSED });
  const plugin = await start(world);
  plugin.startServices();
  await advance(2 * MINUTE);
  expect(await retryIn(world, plugin)).toBe(0);
  await plugin.reload();
  expect(await retryIn(world, plugin)).toBe(0);
  delete world.inboxFails;
  await advance(4 * MINUTE);
  expect(await retryIn(world, plugin)).toBe(0);
  await advance(MINUTE);
  expect((await plugin.inbox()).problem).toBeNull();
});

// ── One bad read holds up nothing else ─────────────────────────────────

test("a pull request nobody can see any more is asked for on its own back-off and holds up no other", async () => {
  const world = makeWorld({ mine: [pr(1), pr(2)] });
  const { startServices, behavior } = await start(world);
  startServices();
  await advance(3 * MINUTE);
  // Both leave the inbox at once; the first one's repository is gone for good.
  world.unseen = [1];
  for (const each of world.mine) each.state = "MERGED";
  await advance(3 * MINUTE);
  const key = "gh:acme/api:acme:fix/2";
  const detail = (await behavior().callRpc("changeDetail", { keys: [key] })) as Record<string, any>;
  expect(detail[key].row.state).toBe("merged");
  world.asked = [pr(9)];
  await advance(3 * MINUTE);
  const news = "gh:acme/api:acme:fix/9";
  expect(await behavior().callRpc("changeDetail", { keys: [news] })).toMatchObject({
    [news]: { state: "change", head: "beef9" },
  });
  world.calls = [];
  await advance(HOUR);
  // Every five minutes at most: one call by number, one by branch.
  expect(times(world, "pr").length).toBeLessThanOrEqual(26);
  // Listed again, it is no longer one to look for by itself.
  world.unseen = [];
  world.mine[0]!.state = "OPEN";
  await advance(10 * MINUTE);
  world.calls = [];
  await advance(HOUR);
  expect(times(world, "pr")).toEqual([]);
});

test("reading ahead looks up a repository on no sleeping host", async () => {
  const world = makeWorld({
    hosts: { mac: { online: true, checkouts: ["/srv/work-1"], accounts: ["home"] } },
  });
  const { startServices } = await start(world);
  startServices();
  await advance(MINUTE);
  world.hosts.mac!.online = false;
  // The server's account lists it but cannot read it, so every host would be tried.
  world.unseen = [7];
  world.asked = [pr(7)];
  await advance(10 * MINUTE);
  expect(times(world, "pr").length).toBeGreaterThan(0);
  expect(world.asleep).toEqual([]);
});

// ── What has not been read yet says so ─────────────────────────────────

const signInsFail = () => Promise.reject(new Error("gh exploded"));

test.each<{ what: string; overrides: Partial<World>; logins: string[]; failed?: string[] }>([
  { what: "no machine at all", overrides: {}, logins: ["mira"] },
  { what: "nobody signed in on the server", overrides: { accounts: [] }, logins: [] },
  {
    what: "a machine asleep",
    overrides: { hosts: { mac: { online: false, checkouts: ["/srv/work-1"] } } },
    logins: ["mira"],
  },
  {
    what: "a machine whose check fails",
    overrides: {
      hosts: { mac: { online: true, checkouts: ["/srv/work-1"], signIns: signInsFail } },
    },
    logins: ["mira"],
    failed: ["mac"],
  },
])(
  "with $what, the accounts are awaited until each place was asked once, and the page is told",
  async ({ overrides, logins, failed = [] }) => {
    let release = () => {};
    const world = makeWorld({ ...overrides, holdAuth: new Promise((done) => (release = done)) });
    const { sources, told } = await start(world);
    expect(await sources()).toMatchObject({ accounts: [], accountsPending: true });
    release();
    await advance(20 * SECOND);
    expect(told(PAGE_SOURCES_TAG)).toBeGreaterThan(0);
    const settled = await sources();
    expect(settled.accountsPending).toBe(false);
    expect(settled.accounts.map((each) => each.login)).toEqual(logins);
    // Signed out, and asleep, are no failed reads; what failed says where.
    expect(settled.accountFailures.map((each) => each.name)).toEqual(failed);
    // The page asks again whenever it is told, so being told nothing new would never end.
    const before = told(PAGE_SOURCES_TAG);
    for (let look = 0; look < 30; look++) {
      await advance(20 * SECOND);
      expect((await sources()).accountsPending).toBe(false);
    }
    expect(told(PAGE_SOURCES_TAG)).toBe(before);
  },
);

test("a failed first read of the server's accounts is told as one, and Retry reads them at once", async () => {
  let refuse = (_error: Error) => {};
  const world = makeWorld({ holdAuth: new Promise((_, reject) => (refuse = reject)) });
  const { behavior, sources, told } = await start(world);
  expect(await sources()).toMatchObject({ accountsPending: true, accountFailures: [] });
  refuse(new Error("spawn failed"));
  await advance(SECOND);
  expect(await sources()).toMatchObject({
    accounts: [],
    accountsPending: false,
    accountFailures: [
      { hostId: null, problem: { kind: "unavailable", detail: "GitHub CLI did not answer." } },
    ],
  });
  delete world.holdAuth;
  const before = told(PAGE_SOURCES_TAG);
  const retry = behavior().callRpc("retrySignIns", {});
  await advance(SECOND);
  expect(await retry).toEqual({ ok: true });
  expect(told(PAGE_SOURCES_TAG)).toBeGreaterThan(before);
  expect(await sources()).toMatchObject({ accounts: [{ login: "mira" }], accountFailures: [] });
});
