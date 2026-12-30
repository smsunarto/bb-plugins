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
import { changeTag, PAGE_SOURCES_TAG, type ChangeKey } from "../core/ids.ts";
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
/** Minutes from `from`, rounded, for reading a schedule. */
const minutes = (at: readonly number[], from: number) =>
  at.map((each) => Math.round((each - from) / MINUTE) || 0);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-27T12:00:00Z") });
});
afterEach(() => vi.useRealTimers());

// ── Fresh with nobody looking ──────────────────────────────────────────

test("with no page open, every row stays at most one background interval old", async () => {
  const checkouts = Array.from({ length: 12 }, (_, n) => `/srv/work-${n}`);
  const world = makeWorld({ asked: [pr(77)], hosts: { dev: { online: true, checkouts } } });
  const { startServices, inbox, host } = await start(world);
  startServices();
  await advance(MINUTE);
  const oldest = { inbox: 0, host: 0 };
  for (let look = 0; look < 120; look++) {
    await advance(30 * SECOND);
    const [account, checkoutRows] = [await inbox(), await host("dev")];
    oldest.inbox = Math.max(oldest.inbox, Date.now() - (account.read?.at ?? 0));
    oldest.host = Math.max(oldest.host, Date.now() - (checkoutRows.read?.at ?? 0));
  }
  expect(oldest.inbox).toBeLessThanOrEqual(2 * MINUTE + 5 * SECOND);
  // The host's age is its oldest checkout's.
  expect(oldest.host).toBeLessThanOrEqual(5 * MINUTE + 15 * SECOND);
});

test("a pull request asked for while nobody looks is listed, with its checks read, before the page opens", async () => {
  const world = makeWorld();
  const { startServices, inbox, behavior } = await start(world);
  startServices();
  await advance(10 * MINUTE);
  world.asked = [pr(77, { checks: { FAILURE: 1, SUCCESS: 2 } })];
  await advance(2 * MINUTE + 5 * SECOND);
  expect((await inbox()).read?.rows.map((row) => row.number)).toEqual([77]);
  const key = "gh:acme/api:acme:fix/77";
  const detail = (await behavior().callRpc("changeDetail", { keys: [key] })) as Record<string, any>;
  // The revision and the header come from a full read of the pull request, which the inbox is not.
  expect(detail[key]).toMatchObject({ state: "change", head: "beef77", problem: null });
});

test("opening the page reads nothing by itself; from then on rows are a minute old at most", async () => {
  const world = makeWorld({ hosts: { dev: { online: true, checkouts: ["/srv/work-1"] } } });
  const { startServices, openPage, inbox, host } = await start(world);
  startServices();
  await advance(11 * MINUTE);
  const before = world.calls.length + world.reads.length;
  const close = openPage();
  await advance(5 * SECOND);
  expect(world.calls.length + world.reads.length).toBe(before);
  await advance(MINUTE);
  for (let look = 0; look < 20; look++) {
    await advance(30 * SECOND);
    expect(Date.now() - (await inbox()).read!.at).toBeLessThanOrEqual(MINUTE + 5 * SECOND);
    expect(Date.now() - (await host("dev")).read!.at).toBeLessThanOrEqual(MINUTE + 5 * SECOND);
  }
  close();
});

test("a turn's end reads its checkout at once, and lists one bb had not placed", async () => {
  const world = makeWorld({ hosts: { dev: { online: true, checkouts: ["/srv/work-1"] } } });
  const { startServices, behavior, byThread, host } = await start(world);
  startServices();
  await advance(MINUTE);
  const reads = world.reads.length;
  const ended = async (id: string, visibility: string) => {
    byThread.set(id, { hostId: "dev", path: `/srv/${id}` });
    await behavior().emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id, visibility } as never),
      lastAssistantText: null,
    } as never);
    await advance(SECOND);
  };
  await ended("new-9", "visible");
  expect(world.reads.slice(reads).map((each) => each.path)).toEqual(["/srv/new-9"]);
  expect((await host("dev")).read?.rows.map((row) => row.branch).toSorted()).toEqual([
    "new/9",
    "work/1",
  ]);
  // A hidden run, such as a guide's, is not the reader's work.
  await ended("run-3", "hidden");
  expect(world.reads.slice(reads).map((each) => each.path)).toEqual(["/srv/new-9"]);
});

test("a branch whose pull request merged says so without anyone opening it", async () => {
  const merging = pr(5, { branch: "work/1" });
  const world = makeWorld({
    mine: [merging],
    hosts: { dev: { online: true, checkouts: ["/srv/work-1"] } },
  });
  const { startServices, host } = await start(world);
  startServices();
  await advance(3 * MINUTE);
  expect((await host("dev")).read?.rows[0]).toMatchObject({ number: 5, state: "open" });
  merging.state = "MERGED";
  await advance(3 * MINUTE);
  expect((await host("dev")).read?.rows[0]).toMatchObject({ number: 5, state: "merged" });
});

// ── What it costs ──────────────────────────────────────────────────────

test("an idle hour costs an account 30 inbox reads, 12 sign-in checks and nothing more", async () => {
  const world = makeWorld({ asked: [pr(1), pr(2)], mine: [pr(3)] });
  const { startServices } = await start(world);
  startServices();
  // The first reads after a start: the inbox, then each pull request once.
  await advance(3 * MINUTE);
  world.calls = [];
  await advance(HOUR);
  expect(times(world, "inbox").length).toBeGreaterThanOrEqual(29);
  expect(times(world, "inbox").length).toBeLessThanOrEqual(30);
  expect(times(world, "auth").length).toBeLessThanOrEqual(12);
  expect(times(world, "pr")).toEqual([]);
});

test("an hour with news on every read stays within the read-ahead budget", async () => {
  const world = makeWorld({ mine: Array.from({ length: 20 }, (_, n) => pr(n + 1)) });
  const { startServices } = await start(world);
  startServices();
  // Counted from the start, when each pull request also has to be found by its branch.
  for (let minute = 0; minute < 60; minute++) {
    for (const each of world.mine) each.head = `beef${minute}${each.number}`;
    await advance(MINUTE);
  }
  // 60 an hour, and the 12 it may save up.
  expect(times(world, "pr").length).toBeGreaterThan(40);
  expect(times(world, "pr").length).toBeLessThanOrEqual(72);
});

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

test("a rate limit doubles the wait from five minutes to half an hour, and one good read ends it", async () => {
  const world = makeWorld({
    inboxFails: { stderr: "gh: API rate limit exceeded for user ID 1. (HTTP 403)" },
  });
  const { startServices, inbox } = await start(world);
  const from = Date.now();
  startServices();
  await advance(100 * MINUTE);
  expect(minutes(times(world, "inbox"), from)).toEqual([0, 5, 15, 35, 65, 95]);
  expect((await inbox()).problem).toMatchObject({ kind: "rate-limited" });
  delete world.inboxFails;
  await advance(30 * MINUTE);
  expect((await inbox()).problem).toBeNull();
  const recovered = times(world, "inbox").length;
  await advance(10 * MINUTE);
  expect(times(world, "inbox").length - recovered).toBe(5);
});

test("a read that keeps failing is tried again after two minutes, then ever later; never every second", async () => {
  const world = makeWorld();
  const { startServices, inbox } = await start(world);
  startServices();
  await advance(MINUTE);
  const good = (await inbox()).read!.at;
  world.inboxFails = { stderr: "error connecting to api.github.com" };
  const from = Date.now() + MINUTE;
  world.calls = [];
  await advance(65 * MINUTE);
  expect(minutes(times(world, "inbox"), from)).toEqual([0, 2, 6, 14, 30, 60]);
  // The rows keep the time they were last known good.
  expect(await inbox()).toMatchObject({ read: { at: good }, problem: { kind: "failed" } });
});

test("with little of the hourly limit left, background reads wait for its reset", async () => {
  const world = makeWorld({
    mine: [pr(1)],
    rateLimit: { remaining: 200, resetAt: "2026-12-27T12:40:00Z" },
  });
  const { startServices } = await start(world);
  const from = Date.now();
  startServices();
  await advance(39 * MINUTE);
  expect(minutes(times(world, "inbox"), from)).toEqual([0]);
  expect(times(world, "pr")).toEqual([]);
  delete world.rateLimit;
  await advance(2 * MINUTE);
  expect(minutes(times(world, "inbox"), from)).toEqual([0, 40]);
});

test.each([
  { resetAt: "soon" },
  { resetAt: undefined as never },
  { resetAt: "2027-06-01T00:00:00Z" },
])(
  "a reset time GitHub garbles ($resetAt) neither spins the loop nor stops it for longer than an hour",
  async ({ resetAt }) => {
    const world = makeWorld({ rateLimit: { remaining: 10, resetAt } });
    const { startServices } = await start(world);
    startServices();
    await advance(3 * SECOND);
    const first = times(world, "inbox").length;
    expect(first).toBe(1);
    await advance(HOUR + MINUTE);
    expect(times(world, "inbox").length).toBeGreaterThan(1);
    expect(times(world, "inbox").length).toBeLessThanOrEqual(31);
  },
);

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

const NO_NETWORK = { stderr: "error connecting to api.github.com" };
const REFUSED = { stderr: "gh: API rate limit exceeded for user ID 1. (HTTP 403)" };

/** Presses Retry on the account and waits it out; how often GitHub was asked for its inbox. */
const retryIn = async (world: World, { behavior }: Awaited<ReturnType<typeof start>>) => {
  world.calls = [];
  const done = behavior().callRpc("retryAccount", { login: "mira" });
  await advance(SECOND);
  await done;
  return times(world, "inbox").length;
};

test("Retry reads the account from GitHub at once, every few seconds at most, and keeps its back-off", async () => {
  const world = makeWorld({ inboxFails: NO_NETWORK });
  const plugin = await start(world);
  plugin.startServices();
  await advance(16 * MINUTE);
  expect(await retryIn(world, plugin)).toBe(1);
  expect(await retryIn(world, plugin)).toBe(0);
  await advance(5 * SECOND);
  expect(await retryIn(world, plugin)).toBe(1);
  // Four failures in a row wait 16 minutes, however often Retry was pressed.
  world.calls = [];
  await advance(15 * MINUTE);
  expect(times(world, "inbox")).toEqual([]);
  await advance(2 * MINUTE);
  expect(times(world, "inbox")).toHaveLength(1);
  delete world.inboxFails;
  expect(await retryIn(world, plugin)).toBe(1);
  expect((await plugin.inbox()).problem).toBeNull();
});

test("a Retry given up on mid-read leaves the growing wait as it was", async () => {
  const world = makeWorld({ inboxFails: NO_NETWORK });
  const { startServices, behavior } = await start(world);
  startServices();
  await advance(16 * MINUTE);
  let release = () => {};
  world.holdInbox = new Promise((resolve) => (release = resolve));
  world.calls = [];
  const leaving = new AbortController();
  const done = behavior().callRpc("retryAccount", { login: "mira" }, { signal: leaving.signal });
  await advance(SECOND);
  leaving.abort();
  await done;
  await advance(SECOND);
  release();
  await advance(15 * MINUTE);
  expect(times(world, "inbox")).toHaveLength(1);
});

test("a Retry pressed during the background read joins it, and its failure still lengthens the wait", async () => {
  const world = makeWorld({ inboxFails: NO_NETWORK });
  const { startServices, behavior } = await start(world);
  startServices();
  // Read at 0, 2, 6 and 14 minutes; the next is due at 30.
  await advance(16 * MINUTE);
  let release = () => {};
  world.holdInbox = new Promise((resolve) => (release = resolve));
  world.calls = [];
  while (times(world, "inbox").length === 0) await advance(SECOND);
  const done = behavior().callRpc("retryAccount", { login: "mira" });
  await advance(SECOND);
  release();
  await advance(SECOND);
  await done;
  await advance(29 * MINUTE);
  expect(times(world, "inbox")).toHaveLength(1);
  await advance(2 * MINUTE);
  expect(times(world, "inbox")).toHaveLength(2);
});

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

test("Retry leaves an account with little of its hourly limit left alone until the reset", async () => {
  const world = makeWorld({ rateLimit: { remaining: 200, resetAt: "2026-12-27T12:40:00Z" } });
  const plugin = await start(world);
  plugin.startServices();
  await advance(MINUTE);
  expect(await retryIn(world, plugin)).toBe(0);
  // Not a problem of the account's either: its rows are as good as they were.
  expect((await plugin.inbox()).problem).toBeNull();
  await advance(37 * MINUTE);
  expect(times(world, "inbox")).toEqual([]);
  await advance(2 * MINUTE);
  expect(times(world, "inbox")).toHaveLength(1);
});

test("Retry finds a machine that came back a moment ago", async () => {
  const world = makeWorld({
    accounts: [],
    hosts: { mac: { online: true, checkouts: ["/srv/work-1"], accounts: ["mira"] } },
  });
  const plugin = await start(world);
  plugin.startServices();
  await advance(3 * MINUTE);
  world.hosts.mac!.online = false;
  while ((await plugin.inbox()).problem === null) await advance(SECOND);
  const before = (await plugin.inbox()).problem;
  world.hosts.mac!.online = true;
  await retryIn(world, plugin);
  const after = await plugin.inbox();
  expect([before, after.problem]).toEqual([{ kind: "host-offline", host: "mac" }, null]);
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

test("reading one account's pull requests ahead holds up no other account's inbox", async () => {
  let release = () => {};
  const world = makeWorld({
    accounts: ["mira", "work"],
    mine: [pr(1)],
    hold: new Promise<void>((resolve) => (release = resolve)),
  });
  const { startServices } = await start(world);
  startServices();
  await advance(8 * SECOND);
  expect(times(world, "inbox", "work")).toHaveLength(1);
  release();
});

test("a host that falls asleep is not asked who is signed in, and its account and rows stay listed", async () => {
  const world = makeWorld({
    accounts: [],
    hosts: { mac: { online: true, checkouts: ["/srv/work-1"], accounts: ["home"] } },
  });
  const { startServices, behavior } = await start(world);
  startServices();
  await advance(3 * MINUTE);
  const sources = async () => {
    const answer = behavior().callRpc("pageSources", {});
    await advance(SECOND);
    return (await answer) as { accounts: { login: string }[] };
  };
  expect((await sources()).accounts).toMatchObject([{ login: "home" }]);
  world.hosts.mac!.online = false;
  await advance(20 * MINUTE);
  await sources();
  // A window that loads, and a Retry elsewhere that forgets what every machine said.
  void behavior().callRpc("refreshThread", { threadId: threadId("/srv/work-1"), reprobe: true });
  await advance(SECOND);
  expect((await sources()).accounts).toMatchObject([{ login: "home" }]);
  expect(world.asleep).toEqual([]);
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

test("accounts are read in turn, at least five seconds apart, each on its own schedule", async () => {
  const world = makeWorld({ accounts: ["mira", "work", "third"] });
  const { startServices } = await start(world);
  startServices();
  await advance(20 * MINUTE);
  for (const login of world.accounts)
    expect(times(world, "inbox", login).length).toBeGreaterThanOrEqual(10);
  const all = times(world, "inbox");
  expect(Math.min(...all.slice(1).map((at, index) => at - all[index]!))).toBeGreaterThanOrEqual(
    5 * SECOND,
  );
});

test("a sleeping host is never called, and is current within a minute of coming back", async () => {
  const world = makeWorld({ hosts: { mac: { online: true, checkouts: ["/srv/work-1"] } } });
  const { startServices, host } = await start(world);
  startServices();
  await advance(MINUTE);
  const mac = world.hosts.mac!;
  mac.online = false;
  const reads = world.reads.length;
  // A call to it throws, which would show as a checkout problem.
  await advance(3 * HOUR);
  expect(world.reads.length).toBe(reads);
  expect(await host("mac")).toMatchObject({ problem: { kind: "host-offline" }, checkouts: [] });
  mac.online = true;
  await advance(MINUTE);
  expect(world.reads.length).toBe(reads + 1);
  expect((await host("mac")).problem).toBeNull();
});

test("a background read leaves no watch behind; one with the page open keeps the host's signals coming", async () => {
  const world = makeWorld({ hosts: { dev: { online: true, checkouts: ["/srv/work-1"] } } });
  const { startServices, openPage } = await start(world);
  startServices();
  world.reads = [];
  await advance(11 * MINUTE);
  expect(world.reads.map((each) => each.unwatched)).toEqual([true, true]);
  world.reads = [];
  const close = openPage();
  await advance(2 * MINUTE + 5 * SECOND);
  expect(world.reads.map((each) => each.unwatched)).toEqual([false, false]);
  close();
});

// ── Start, stop and reload ─────────────────────────────────────────────

test("reloads neither read again at once nor add a reader, and a stop ends it", async () => {
  const world = makeWorld({ hosts: { dev: { online: true, checkouts: ["/srv/work-1"] } } });
  const { startServices, reload } = await start(world);
  startServices();
  await advance(MINUTE);
  const before = [times(world, "inbox").length, world.reads.length];
  let services = await reload();
  for (let n = 0; n < 4; n++) services = await reload();
  await advance(10 * SECOND);
  expect([times(world, "inbox").length, world.reads.length]).toEqual(before);
  world.calls = [];
  world.reads = [];
  await advance(20 * MINUTE);
  expect(times(world, "inbox").length).toBe(10);
  expect(world.reads.length).toBe(4);
  for (const { controller } of services) controller.abort();
  await advance(SECOND);
  world.calls = [];
  world.reads = [];
  await advance(HOUR);
  expect([...world.calls, ...world.reads]).toEqual([]);
});

test("with no account signed in GitHub is not asked; a sign-in is noticed within two minutes", async () => {
  const world = makeWorld({ accounts: [], asked: [pr(77)] });
  const { startServices, inbox } = await start(world);
  startServices();
  await advance(HOUR);
  expect(world.calls).toEqual([]);
  world.accounts = ["mira"];
  await advance(2 * MINUTE + 15 * SECOND);
  expect((await inbox()).read?.rows).toHaveLength(1);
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

test("one machine's slow sign-in check holds back no other account, and still counts as awaited", async () => {
  let answer: (value: unknown) => void = () => {};
  const signIns = () => new Promise((done) => (answer = done));
  const world = makeWorld({
    hosts: { mac: { online: true, checkouts: ["/srv/work-1"], signIns } },
  });
  const { sources, told } = await start(world);
  await sources();
  await advance(SECOND);
  expect(await sources()).toMatchObject({ accounts: [{ login: "mira" }], accountsPending: true });
  const before = told(PAGE_SOURCES_TAG);
  answer({ ok: true, value: { accounts: ["home"] } });
  await advance(SECOND);
  expect(told(PAGE_SOURCES_TAG)).toBeGreaterThan(before);
  expect(await sources()).toMatchObject({
    accounts: [{ login: "mira" }, { login: "home" }],
    accountsPending: false,
  });
});

test("a Retry elsewhere keeps the server's accounts listed while they are asked for again", async () => {
  const world = makeWorld({ hosts: { mac: { online: true, checkouts: ["/srv/work-1"] } } });
  const { behavior, sources } = await start(world);
  await sources();
  await advance(SECOND);
  let release = () => {};
  world.holdAuth = new Promise((done) => (release = done));
  const retry = behavior().callRpc("refreshThread", {
    threadId: threadId("/srv/work-1"),
    reprobe: true,
  });
  await advance(SECOND);
  expect(await sources()).toMatchObject({ accounts: [{ login: "mira" }], accountsPending: false });
  release();
  await advance(SECOND);
  await retry;
});

test("a machine that comes back is asked who is signed in at once, not at the next five-minute look", async () => {
  const world = makeWorld({
    hosts: { mac: { online: false, checkouts: ["/srv/work-1"], accounts: ["home"] } },
  });
  const { startServices, sources } = await start(world);
  startServices();
  await advance(MINUTE);
  expect((await sources()).accounts).toMatchObject([{ login: "mira" }]);
  world.hosts.mac!.online = true;
  await advance(MINUTE + 5 * SECOND);
  // Its checkout, never read before, is not left for the next five-minute look either.
  expect(world.reads).toHaveLength(1);
  expect((await sources()).accounts).toMatchObject([{ login: "mira" }, { login: "home" }]);
});

test("a machine still reconnecting when bb restarts is asked soon after, with none of its checkouts due", async () => {
  const world = makeWorld({
    hosts: { mac: { online: true, checkouts: ["/srv/work-1"], accounts: ["home"] } },
  });
  const { reload, sources } = await start(world);
  world.hosts.mac!.online = false;
  world.reads = [];
  await reload();
  await advance(20 * SECOND);
  expect((await sources()).accounts).toMatchObject([{ login: "mira" }]);
  world.hosts.mac!.online = true;
  await advance(45 * SECOND);
  expect(world.reads).toEqual([]);
  expect((await sources()).accounts).toMatchObject([{ login: "mira" }, { login: "home" }]);
  expect(world.asleep).toEqual([]);
});

test("a machine whose first read failed, and then went away, is asked once it is back", async () => {
  let failing = true;
  const signIns = async () =>
    failing
      ? { ok: false, error: { code: "failed", message: "GitHub CLI timed out." } }
      : { ok: true, value: { accounts: ["home"] } };
  // No GitHub remote, so no other read asks who is signed in there.
  const workspace = (path: string) => ({
    ok: true,
    value: { state: "workspace", value: makeWorkspace({ path, github: null }) },
  });
  const mac = { online: true, checkouts: ["/srv/work-1"], signIns, workspace };
  const world = makeWorld({ hosts: { mac } });
  const { startServices, sources } = await start(world);
  startServices();
  await advance(SECOND);
  expect((await sources()).accountFailures).toEqual([
    {
      hostId: "mac",
      name: "mac",
      problem: { kind: "unavailable", detail: "GitHub CLI timed out." },
    },
  ]);
  mac.online = false;
  await advance(35 * SECOND);
  failing = false;
  mac.online = true;
  await advance(45 * SECOND);
  expect(await sources()).toMatchObject({
    accounts: [{ login: "mira" }, { login: "home" }],
    accountFailures: [],
  });
  expect(world.asleep).toEqual([]);
});

test("a machine that stays connected and keeps failing is not called more often for it", async () => {
  const asked: number[] = [];
  const signIns = () => {
    asked.push(Date.now());
    return signInsFail();
  };
  const workspace = (path: string) => ({
    ok: true,
    value: { state: "workspace", value: makeWorkspace({ path, github: null }) },
  });
  const world = makeWorld({
    hosts: { mac: { online: true, checkouts: ["/srv/work-1"], signIns, workspace } },
  });
  const { startServices } = await start(world);
  startServices();
  await advance(MINUTE);
  asked.length = 0;
  await advance(20 * MINUTE);
  expect(asked.length).toBeGreaterThan(0);
  expect(asked.length).toBeLessThanOrEqual(5);
});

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

test("bb never saying whether a machine is connected does not leave its accounts awaited", async () => {
  const world = makeWorld({
    hosts: { mac: { online: true, checkouts: ["/srv/work-1"], accounts: ["home"] } },
  });
  const { startServices, sources } = await start(world);
  world.muteHosts = true;
  startServices();
  await sources();
  await advance(5 * SECOND);
  expect(await sources()).toMatchObject({
    accounts: [{ login: "mira" }, { login: "home" }],
    accountsPending: false,
  });
});

/** What a host answers for a checkout left on GitButler's own branch: none to list. */
const leftBehind = (path: string) => {
  const only = makeBranch({ name: "gitbutler/workspace" });
  return { ok: true, value: { state: "workspace", value: makeWorkspace({ path, branch: only }) } };
};

test("a checkout with no branch to list is read no more often than any other", async () => {
  const world = makeWorld({
    hosts: { dev: { online: true, checkouts: ["/srv/work-1"], workspace: leftBehind } },
  });
  const { startServices } = await start(world);
  expect(world.reads).toHaveLength(1);
  startServices();
  await advance(4 * MINUTE);
  expect(world.reads).toHaveLength(1);
  await advance(2 * MINUTE);
  expect(world.reads).toHaveLength(2);
});

test("Retry on a machine reads the checkouts it lists, and none with no branch", async () => {
  const dev: World["hosts"][string] = {
    online: true,
    checkouts: ["/srv/work-1", "/srv/left-2"],
    workspace: (path) => (path === "/srv/left-2" ? leftBehind(path) : undefined),
  };
  const world = makeWorld({ hosts: { dev } });
  const { behavior, host } = await start(world);
  dev.workspace = () => ({ ok: false, error: { code: "failed", message: "index.lock exists" } });
  for (const path of dev.checkouts)
    void behavior().callRpc("refreshThread", { threadId: threadId(path) });
  await advance(SECOND);
  expect((await host("dev")).checkouts).toHaveLength(1);
  world.reads = [];
  void behavior().callRpc("retryHost", { hostId: "dev" });
  await advance(SECOND);
  expect(world.reads.map((each) => each.path)).toEqual(["/srv/work-1"]);
});

test("a listed pull request not read in full yet says what the list knows, never that it is unpushed", async () => {
  let release = () => {};
  const world = makeWorld({
    asked: [pr(77)],
    hold: new Promise<void>((done) => (release = done)),
  });
  const { startServices, detail } = await start(world);
  startServices();
  await advance(3 * SECOND);
  expect(await detail("gh:acme/api:acme:fix/77")).toMatchObject({
    status: { label: "Open", tone: "open", number: 77 },
    forge: { state: "unread" },
  });
  release();
});

test("an open Change's stack reads the branches nothing else reads, and tells a failure from none", async () => {
  const names = ["work/1", "work/2", "work/3", "work/4"];
  const branches = names.map((name) => makeBranch({ name, head: `head-${name}` }));
  const workspace = (path: string) => ({
    ok: true,
    value: {
      state: "workspace",
      value: makeWorkspace({
        path,
        checkedOut: "work/1",
        github: { repo: { owner: "acme", name: "api" }, headOwner: "acme" },
        stacks: [{ key: "work", branches }],
      }),
    },
  });
  const world = makeWorld({
    hosts: { dev: { online: true, checkouts: ["/srv/work-1"], workspace } },
    // Merged, so in no inbox: only a look at the branch finds it.
    mine: [
      pr(2, { branch: "work/2", state: "MERGED" }),
      pr(3, { branch: "work/3", state: "MERGED" }),
    ],
    unseen: [3],
  });
  const { startServices, behavior, detail, told } = await start(world);
  startServices();
  const key = "gh:acme/api:acme:work/1" as ChangeKey;
  const stack = async () =>
    Object.fromEntries(
      (await detail(key)).stack!.map((each) => [each.branch, [each.state, each.unanswered]]),
    );
  expect(await stack()).toMatchObject({
    "work/2": ["local", "unread"],
    "work/3": ["local", "unread"],
    "work/4": ["local", "unread"],
  });
  const before = told(changeTag(key));
  const close = behavior().experimental_watchRpc("changeDetail", { key });
  await advance(10 * SECOND);
  expect(told(changeTag(key))).toBeGreaterThan(before);
  expect(await stack()).toMatchObject({
    "work/2": ["merged", null],
    "work/3": ["local", "failed"],
    "work/4": ["local", null],
  });
  // Closed, nothing asks about them again.
  close();
  await advance(SECOND);
  const quiet = times(world, "pr").length;
  await advance(10 * MINUTE);
  expect(times(world, "pr").length).toBe(quiet);
});
