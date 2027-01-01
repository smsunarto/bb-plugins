import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from "vite-plus/test";
import {
  createFakePluginHost,
  makeHostResponse,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { deferred, makeBranch, makeChangeFile, makeWorkspace } from "../../test/builders.ts";
import type { Branch, ThreadChange, VcsResult, WorkspaceValue } from "../core/change.ts";
import { resolveGuide, viewedAtHead, type GuideView } from "../core/guide.ts";
import type { ChangeFile, HostRows, ReviewRevision } from "../core/review.ts";
import { WORKSPACE_DEADLINE_MS } from "./host-calls.ts";
import { readPullRequest, type Exec } from "../forge/github.ts";
import { runReviewRead } from "../forge/review.ts";
import { reviewAnswerSchema, reviewReadSchema } from "../contract/host.ts";
import { createSourceControl } from "./server.ts";
import {
  changeTag,
  guideTag,
  hostTag,
  PAGE_SOURCES_TAG,
  reviewTag,
  type ChangeKey,
} from "../core/ids.ts";
import { PATH_READ_MS } from "./path-changes.ts";
import { openStore } from "./store.ts";
import { RETRY_MS } from "./review.ts";
import { checkoutWorkKey, parsePathChangeKey, pathChangeKey } from "../core/checkout-work.ts";
import type { ThreadStatus } from "../core/status.ts";

/** Changes the guides asked where their runs start: each resolves rows and a stack, its cost. */
const runsAtCalls = vi.hoisted(() => [] as string[]);
vi.mock("./path-changes.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./path-changes.ts")>();
  return {
    ...actual,
    createPathChanges: (...args: Parameters<typeof actual.createPathChanges>) => {
      const made = actual.createPathChanges(...args);
      return {
        ...made,
        runsAt(key: Parameters<typeof made.runsAt>[0]) {
          runsAtCalls.push(key);
          return made.runsAt(key);
        },
      };
    },
  };
});

/** Threads each card lookup scanned for, as `checkoutWork.threadMoved` is asked: its cost. */
const cardLookups = vi.hoisted(() => [] as string[]);
vi.mock("./checkout-work.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./checkout-work.ts")>();
  return {
    ...actual,
    createCheckoutWork: (...args: Parameters<typeof actual.createCheckoutWork>) => {
      const made = actual.createCheckoutWork(...args);
      return {
        ...made,
        threadMoved(threadId: string) {
          cardLookups.push(threadId);
          made.threadMoved(threadId);
        },
      };
    },
  };
});

type Harness = Awaited<ReturnType<typeof start>>["harness"];

const PLUGIN = "source-control";

const branch = (overrides: Partial<Branch> = {}): Branch =>
  makeBranch({
    name: "scott/route-gh",
    head: "c0ffee",
    remote: { ref: "origin/scott/route-gh", name: "scott/route-gh" },
    status: "pushed",
    push: "none",
    ahead: 0,
    commits: [
      {
        id: "c0ffee",
        subject: "Route gh through the checkout host",
        createdAt: null,
        conflicted: false,
      },
    ],
    ...overrides,
  });

const workspace = (path: string, overrides: Partial<WorkspaceValue> = {}): WorkspaceValue => {
  const only = branch();
  return makeWorkspace({
    provider: "git",
    path,
    checkedOut: only.name,
    uncommitted: [{ path: "src/a.ts", kind: "modified" }],
    branch: only,
    target: { ref: "origin/main", head: "aaa111", behind: 0, base: null, lastFetched: null },
    ...overrides,
  });
};

const PR = {
  number: 482,
  url: "https://github.com/smsunarto/bb-plugins/pull/482",
  title: "Route gh through the checkout host",
  state: "OPEN",
  isDraft: true,
  headRefOid: "c0ffee",
  baseRefName: "main",
  reviewDecision: null,
  headRepositoryOwner: { login: "smsunarto" },
  commits: {
    nodes: [
      {
        commit: {
          statusCheckRollup: {
            contexts: {
              nodes: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
            },
          },
        },
      },
    ],
  },
};

/** A pull request asked of the viewer, with no checkout anywhere. */
const INBOX_PR = {
  ...PR,
  number: 77,
  url: "https://github.com/acme/api/pull/77",
  title: "Asked of me",
  isDraft: false,
  headRefName: "fix/retry",
  headRefOid: "beef01",
  updatedAt: "2026-11-09T10:00:00Z",
  mergeable: "MERGEABLE",
  additions: 5,
  deletions: 2,
  changedFiles: 2,
  author: { login: "someone" },
  repository: { name: "api", owner: { login: "acme" } },
  headRepositoryOwner: { login: "acme" },
};

type Host = {
  name: string;
  online: boolean;
  /** Never answers while true, as a host that stopped responding. */
  hung?: boolean;
  /** Answers each workspace read after this long, by the fake clock. */
  delayMs?: number;
  /** Never answers a range read, while its workspace reads still answer. */
  rangeHung?: boolean;
  /** Fails every range read at once. */
  rangeFails?: boolean;
  /** Never answers a watch-lease renewal. */
  renewHung?: boolean;
  /** Never answers a workspace read of these paths, while the rest of the host answers. */
  hungPaths?: string[];
  /** Answers a workspace read of these paths as a checkout with no branch checked out. */
  detachedPaths?: string[];
  /** Rejects workspace reads as bb's host daemon does when a plugin call outlives its deadline. */
  daemonDeadline?: boolean;
  /** A range read's patch text by path, between whatever two commits were asked. */
  patches?: Record<string, string>;
  /** A range read's file list, in place of one modified `src/a.ts`. */
  files?: unknown[];
  /** A range read's commits, in place of none. */
  commits?: unknown[];
  /** Answers workspace reads with this failure, as a host missing a tool. */
  failure?: { code: string; message: string };
  /** Runs GitHub reads itself, against the world's fake GitHub, as its `ghAccounts`. */
  forgeLive?: boolean;
  workspace: WorkspaceValue;
  /** Other paths on the host a card may name: a checkout's workspace, or null for no repository. */
  checkouts?: Record<string, WorkspaceValue | null>;
  ghAccounts: string[];
  action?: VcsResult | Promise<VcsResult>;
};

type World = {
  failProjectLookup?: boolean;
  /** How many of the next `threads.get` calls bb fails. */
  failThreadLookups?: number;
  delayResponse?: () => Promise<void>;
  hosts: Record<string, Host>;
  threads: Record<
    string,
    {
      hostId: string;
      path: string;
      environmentId?: string;
      /** bb removed the worktree: the environment keeps its branch and loses its path. */
      removed?: boolean;
      /** What bb says of the environment's setup; `ready` when unset. */
      status?: string;
      /** The branch bb recorded for the environment. */
      branchName?: string;
      /** The environment's project; `proj-1` when unset. */
      projectId?: string;
    }
  >;
  serverAccounts: string[];
  /** Pull requests by the head branch name GitHub was asked about. */
  pullRequests: Record<string, unknown[]>;
  ghCalls: string[];
  /** Each `gh` run on the server answers after this long. */
  ghDelayMs?: number;
  /** When each `gh` run on the server started, by the fake clock. */
  ghRuns?: number[];
  /** Server accounts GitHub answers "not found" for this repository. */
  cannotSee?: string[];
  /** The only logins that can read the repository's files, when set. */
  fileReaders?: string[];
  /** Committed files the repository has under no ref, by the end of their path. */
  goneFiles?: string[];
  /** The ref hints each host image read carried across the host contract. */
  hostImageRefs?: (string[] | undefined)[];
  /** The account each pull request read on the server ran as. */
  readAs?: string[];
  /** Each `gh pr ready` or `gh pr close` on the server, with the account it ran as. */
  writes?: { login: string; args: readonly string[] }[];
  /** The kind and operating system bb lists for each machine; bb lists no machines when unset. */
  machines?: Record<string, { kind: string | null; os: unknown }>;
  /** bb's machine list never answers. */
  stallMachines?: boolean;
  /** Inbox searches, by the account they ran as, and what GitHub answers. */
  inboxReads?: string[];
  inbox?: { mine: unknown[]; asked: unknown[] };
  /** REST reads (`gh api <path>`) and their pages. */
  rest?: Record<string, unknown[][]>;
  restReads?: string[];
  /** GitHub reads a host ran, as `<hostId>:<kind>`. */
  hostForge?: string[];
  /** Host workspace reads in flight now, and the most at once. */
  inFlight?: number;
  maxInFlight?: number;
  /** The first spawn answers after this long, as a slow bb would. */
  firstSpawnMs?: number;
  /** Threads the plugin spawned, with what it asked for. */
  spawned?: {
    id: string;
    pluginMetadata: unknown;
    prompt: string;
    environment: unknown;
    visibility?: string;
  }[];
  /** Threads the plugin forked, with what it asked for. */
  forked?: { id: string; sourceThreadId: string; [field: string]: unknown }[];
  /** Thread updates the plugin made. */
  updated?: { threadId: string; visibility?: string }[];
  /** bb projects, for a Change with no checkout. */
  projects?: unknown[];
  /** Threads bb reports idle: stopped since the plugin last heard. */
  idle?: string[];
  /** A stopped thread's last message, as `threads.output` answers it. */
  outputs?: Record<string, string>;
  /** Archived threads, which refuse messages until unarchived. */
  archived?: string[];
  /** Threads bb hides from people, as guide and review runs. */
  hidden?: string[];
  /** Messages each thread received, in order. */
  messages?: Record<string, string[]>;
  /** Each thread's completed items, oldest first, as bb's event log serves them. */
  events?: Record<string, { seq: number; createdAt: number; type?: string; data: unknown }[]>;
  /**
   * How the next sends go: "lost" records the message then throws, as a
   * server that died before bb answered; "hang" records it and never answers;
   * "refuse" throws without recording.
   */
  sendAs?: ("ok" | "lost" | "hang" | "refuse")[];
  /** Threads the plugin stopped. */
  stopped?: string[];
  /** Reviews posted to each pull request's REST path, and how the next posts go. */
  reviews?: Record<
    string,
    { body: string; html_url: string; commit_id: string; comments: unknown[] }[]
  >;
  postAs?: ("ok" | "lost")[];
  /** GitHub's merge side: the repository's methods, the viewer's permission, and how merges go. */
  merge?: {
    methods?: ("merge" | "squash" | "rebase")[];
    permission?: string;
    mergeState?: string;
    /** States the next policy reads answer, one each, before `mergeState`. */
    mergeStates?: string[];
    /** "lost": GitHub merged, but the answer never came back. */
    answer?: "ok" | "refused" | "lost";
  };
  /** Merges GitHub was asked for, as whom and with what. */
  merged?: { login: string; path: string; body: unknown }[];
};

type Run = Awaited<ReturnType<Exec>>;

/** `gh auth token` and `gh auth status` for the world's server accounts. */
function fakeAuth(world: World, args: readonly string[]): Run {
  if (args[1] === "token") {
    const login = args[args.indexOf("--user") + 1]!;
    return world.serverAccounts.includes(login)
      ? { code: 0, stdout: `tok-${login}\n`, stderr: "" }
      : { code: 1, stdout: "", stderr: `no account found for ${login}` };
  }
  if (world.serverAccounts.length === 0)
    return {
      code: 1,
      stdout: "",
      stderr: "You are not logged into any GitHub hosts. To log in, run: gh auth login",
    };
  return {
    code: 0,
    stdout: world.serverAccounts
      .map(
        (login, index) =>
          `github.com\n  ✓ Logged in to github.com account ${login} (keyring)\n  - Active account: ${index === 0}`,
      )
      .join("\n"),
    stderr: "",
  };
}

/** `gh api --paginate --slurp <path>`: the world's pages for the path. */
function fakeRest(world: World, args: readonly string[]): Run {
  const path = args.at(-1)!;
  (world.restReads ??= []).push(path);
  const pages = world.rest?.[path];
  return pages
    ? { code: 0, stdout: JSON.stringify(pages), stderr: "" }
    : { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
}

function fakeInbox(world: World, login: string): Run {
  (world.inboxReads ??= []).push(login);
  const data = {
    mine: { nodes: world.inbox?.mine ?? [] },
    asked: { nodes: world.inbox?.asked ?? [] },
  };
  return { code: 0, stdout: JSON.stringify({ data }), stderr: "" };
}

/** A host's workspace read, after its delay, counting the reads in flight; it fails as the host did when it started. */
async function fakeWorkspace(world: World, host: Host, path?: string) {
  if (host.daemonDeadline) throw new Error("host plugin call call-7 exceeded its deadline");
  if (path !== undefined && host.hungPaths?.includes(path)) return new Promise(() => undefined);
  const { failure } = host;
  if (host.delayMs) {
    world.inFlight = (world.inFlight ?? 0) + 1;
    world.maxInFlight = Math.max(world.maxInFlight ?? 0, world.inFlight);
    await new Promise((resolve) => setTimeout(resolve, host.delayMs));
    world.inFlight -= 1;
  }
  if (failure) return { ok: false, error: failure };
  const other = path === undefined ? undefined : host.checkouts?.[path];
  if (other === null) return { ok: true, value: { state: "not-git", path } };
  if (path !== undefined && host.detachedPaths?.includes(path))
    return { ok: true, value: { state: "detached", path } };
  return { ok: true, value: { state: "workspace", value: other ?? host.workspace } };
}

/** A host running GitHub reads itself, against the world's fake GitHub. */
async function liveHostForge(world: World, hostId: string, method: string, input: unknown) {
  if (method === "forgeReview") {
    // Through the host contract, as the host daemon receives it.
    const read = reviewReadSchema.parse((input as { read: unknown }).read) as Parameters<
      typeof runReviewRead
    >[1];
    (world.hostForge ??= []).push(`${hostId}:${read.kind}`);
    if (read.kind === "image") (world.hostImageRefs ??= []).push(read.refs);
    const { account } = input as { account?: { login?: string } };
    const answer = reviewAnswerSchema.parse(
      await runReviewRead(hostGh(world, hostId, account?.login), read),
    );
    return { ok: true, value: answer };
  }
  (world.hostForge ??= []).push(`${hostId}:pr`);
  const query = input as Parameters<typeof readPullRequest>[1];
  const value = await readPullRequest(hostGh(world, hostId), query);
  if (hostId === "host-a" && world.delayResponse) await world.delayResponse();
  return { ok: true, value };
}

/** A host's `gh`: the same fake GitHub, its inbox searches recorded by host. */
function hostGh(world: World, hostId: string, login?: string): Exec {
  const github = serverGh(world);
  return async (args, options) => {
    const body = JSON.parse(String(options?.stdin ?? "{}")) as { query?: string };
    if (body.query?.includes("mine: search")) return fakeInbox(world, hostId);
    // GitHub answers the host's account, not the server's.
    const env =
      login && !options?.env?.GH_TOKEN
        ? { ...options?.env, GH_TOKEN: `tok-${login}` }
        : options?.env;
    return github(args, env ? { ...options, env } : options);
  };
}

/** GitHub's reviews of a pull request: listing them, and posting one. */
function fakeReviews(world: World, args: readonly string[], stdin: unknown): Run | null {
  const path = args.find((arg) => /\/pulls\/\d+\/reviews/.test(arg))?.replace(/\?.*$/, "");
  if (!path) return null;
  const reviews = ((world.reviews ??= {})[path] ??= []);
  if (args[1] === "--paginate") return { code: 0, stdout: JSON.stringify([reviews]), stderr: "" };
  const posted = JSON.parse(String(stdin)) as {
    body: string;
    commit_id: string;
    comments: unknown[];
  };
  reviews.push({ ...posted, html_url: `https://github.com/${path}#${reviews.length + 1}` });
  if (world.postAs?.shift() === "lost")
    return { code: 1, stdout: "", stderr: "gh: HTTP 502: Bad Gateway" };
  return { code: 0, stdout: JSON.stringify(reviews.at(-1)), stderr: "" };
}

/** Every pull request the world holds, open ones by head branch. */
const allPullRequests = (world: World) =>
  Object.values(world.pullRequests).flat() as { number: number; [key: string]: unknown }[];

/** GitHub's merge policy query and REST merge, against the world's pull requests. */
function fakeMerge(
  world: World,
  args: readonly string[],
  options: Parameters<Exec>[1],
): Run | null {
  const stdin = options?.stdin;
  const login = options?.env?.GH_TOKEN?.replace(/^tok-/, "") ?? world.serverAccounts[0]!;
  const body = JSON.parse(String(stdin ?? "{}")) as {
    query?: string;
    variables?: { number?: number };
  };
  if (body.query?.includes("query MergePolicy")) {
    const pr = allPullRequests(world).find((each) => each.number === body.variables?.number);
    const methods = world.merge?.methods ?? ["merge", "squash", "rebase"];
    const repository = {
      mergeCommitAllowed: methods.includes("merge"),
      squashMergeAllowed: methods.includes("squash"),
      rebaseMergeAllowed: methods.includes("rebase"),
      viewerPermission: world.merge?.permission ?? "WRITE",
      pullRequest: pr && {
        state: pr.state,
        isDraft: pr.isDraft,
        headRefOid: pr.headRefOid,
        baseRefName: pr.baseRefName,
        mergeStateStatus: world.merge?.mergeStates?.shift() ?? world.merge?.mergeState ?? "CLEAN",
      },
    };
    return { code: 0, stdout: JSON.stringify({ data: { repository } }), stderr: "" };
  }
  const path = args.find((arg) => /\/pulls\/\d+\/merge$/.test(arg));
  if (args[0] !== "api" || !path) return null;
  const sent = JSON.parse(String(stdin)) as { sha: string; merge_method: string };
  (world.merged ??= []).push({ login, path, body: sent });
  const answer = world.merge?.answer ?? "ok";
  if (answer === "refused")
    return {
      code: 1,
      stdout: JSON.stringify({
        message: "Head branch was modified. Review and try the merge again.",
      }),
      stderr: "gh: Head branch was modified. Review and try the merge again. (HTTP 409)",
    };
  const number = Number(path.split("/").at(-2));
  for (const pr of allPullRequests(world)) if (pr.number === number) pr.state = "MERGED";
  if (answer === "lost") return { code: 1, stdout: "", stderr: "gh: HTTP 502: Bad Gateway" };
  return {
    code: 0,
    stdout: JSON.stringify({
      sha: "m3rg3d",
      merged: true,
      message: "Pull Request successfully merged",
    }),
    stderr: "",
  };
}

/** GitHub's REST side and merges: a merge, a pull request's reviews, or paginated reads. */
function fakeApi(world: World, args: readonly string[], options: Parameters<Exec>[1]): Run | null {
  const merge = fakeMerge(world, args, options);
  if (merge) return merge;
  if (args[0] !== "api") return null;
  const token = options?.env?.GH_TOKEN;
  const login = token ? token.replace(/^tok-/, "") : world.serverAccounts[0]!;
  const hidden = world.fileReaders !== undefined && !world.fileReaders.includes(login);
  // Whether the account reads the repository at all.
  if (/^repos\/[^/]+\/[^/]+$/.test(args[1] ?? "") && args[2] === "--jq")
    return hidden
      ? { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" }
      : { code: 0, stdout: "1\n", stderr: "" };
  // A committed file's download URL, as the contents API gives it to a signed-in reader.
  const contents = /^repos\/([^/]+)\/([^/]+)\/contents\/([^?]+)\?ref=(.+)$/.exec(args[1] ?? "");
  if (contents) {
    const [, owner, name, path, ref] = contents;
    (world.restReads ??= []).push(`${login}:${args[1]}`);
    const where = decodeURIComponent(`${ref}/${path}`);
    if (hidden || world.goneFiles?.some((gone) => where.endsWith(gone)))
      return { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
    return {
      code: 0,
      stdout: `https://raw.githubusercontent.com/${owner}/${name}/${ref}/${path}?token=SIGNED\n`,
      stderr: "",
    };
  }
  const review = fakeReviews(world, args, options?.stdin);
  if (review) return review;
  return args[1] === "--paginate" ? fakeRest(world, args) : null;
}

function fakePrWrite(world: World, login: string, args: readonly string[]) {
  if (args[0] !== "pr" || (args[1] !== "ready" && args[1] !== "close")) return null;
  (world.writes ??= []).push({ login, args: [...args] });
  if (world.cannotSee?.includes(login)) {
    return {
      code: 1,
      stdout: "",
      stderr: "GraphQL: Could not resolve to a Repository (HTTP 404)",
    };
  }
  return { code: 0, stdout: "", stderr: "" };
}

function findPrByNumber(world: World, number: number | undefined) {
  if (number === undefined) return undefined;
  for (const [branchName, prs] of Object.entries(world.pullRequests)) {
    const match = (prs as { number: number }[]).find((pr) => pr.number === number);
    if (match) return { ...match, headRefName: branchName };
  }
  return undefined;
}

function serverGh(world: World): Exec {
  return async (args, options) => {
    (world.ghRuns ??= []).push(Date.now());
    if (world.ghDelayMs) await new Promise((resolve) => setTimeout(resolve, world.ghDelayMs));
    if (args[0] === "auth") return fakeAuth(world, args);
    const special = fakeApi(world, args, options);
    if (special) return special;
    const token = options?.env?.GH_TOKEN;
    const login = token ? token.replace(/^tok-/, "") : world.serverAccounts[0]!;
    const write = fakePrWrite(world, login, args);
    if (write) return write;
    const body = JSON.parse(String(options?.stdin ?? "{}")) as {
      query?: string;
      variables?: { branch?: string; number?: number };
    };
    if (body.query?.includes("mine: search")) return fakeInbox(world, login);
    // A pull request read in full, by number: after the branch lookup, or by its known number.
    const isByNumber = Boolean(body.query?.includes("pullRequest(number:"));
    const byNumber = isByNumber ? findPrByNumber(world, body.variables?.number) : undefined;
    const head = byNumber?.headRefName ?? body.variables?.branch ?? "";
    world.ghCalls.push(head);
    (world.readAs ??= []).push(login);
    if (world.cannotSee?.includes(login))
      return {
        code: 0,
        stdout: JSON.stringify({
          data: { repository: null },
          errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }],
        }),
        stderr: "",
      };
    const data = isByNumber
      ? { repository: { pullRequest: byNumber ?? null } }
      : { repository: { pullRequests: { nodes: world.pullRequests[head] ?? [] } } };
    return { code: 0, stdout: JSON.stringify({ data }), stderr: "" };
  };
}

/** The host's range reads: one modified file, no commits, a header-only patch per path unless the host has one. */
function fakeRange(
  { read }: { read: { kind: string; paths?: string[] } },
  patches: Record<string, string> = {},
  files?: unknown[],
  commits: unknown[] = [],
) {
  if (read.kind === "files")
    return {
      ok: true,
      value: {
        kind: "files",
        files: files ?? [
          {
            path: "src/a.ts",
            kind: "modified",
            previousPath: null,
            additions: 3,
            deletions: 1,
            binary: false,
          },
        ],
      },
    };
  if (read.kind === "commits") return { ok: true, value: { kind: "commits", commits } };
  return {
    ok: true,
    value: {
      kind: "patches",
      files: (read.paths ?? []).map((path) => ({
        path,
        kind: "modified",
        previousPath: null,
        patch: patches[path] ?? `diff --git a/${path} b/${path}\n`,
        truncated: false,
      })),
    },
  };
}

function hostRange(host: Host, input: Parameters<typeof fakeRange>[0]) {
  if (host.rangeFails) throw new Error("git could not read the range");
  if (host.rangeHung) return new Promise(() => undefined);
  return fakeRange(input, host.patches, host.files, host.commits);
}

function fakeSdk(world: World) {
  return {
    threads: {
      get: (async ({ threadId }: { threadId: string }) => {
        if (world.failThreadLookups) {
          world.failThreadLookups -= 1;
          throw new Error("service unavailable");
        }
        if (world.archived?.includes(threadId))
          return makeThreadResponse({ id: threadId, status: "idle", archivedAt: 1 } as never);
        if (world.idle?.includes(threadId))
          return makeThreadResponse({ id: threadId, status: "idle" } as never);
        const where = world.threads[threadId];
        const visibility = world.hidden?.includes(threadId) ? "hidden" : "visible";
        if (!where)
          return makeThreadResponse({ id: threadId, status: "active", visibility } as never);
        // Before bb has made its environment.
        if (where.status === "starting")
          return makeThreadResponse({ id: threadId, status: "starting" } as never);
        return {
          ...makeThreadResponse({ id: threadId, visibility } as never),
          environment: {
            id: where.environmentId ?? `env-${threadId}`,
            hostId: where.hostId,
            path: where.removed || where.status === "creating" ? null : where.path,
            status: where.status ?? (where.removed ? "destroyed" : "ready"),
            branchName: where.branchName ?? null,
            projectId: where.projectId ?? "proj-1",
          },
        };
      }) as never,
      output: (async ({ threadId }: { threadId: string }) => ({
        output: world.outputs?.[threadId] ?? null,
      })) as never,
      spawn: (async (args: { pluginMetadata: unknown; prompt: string; environment: unknown }) => {
        const id = `review-${(world.spawned ??= []).length + 1}`;
        world.spawned.push({ id, ...args });
        if (world.firstSpawnMs && world.spawned.length === 1)
          await new Promise((resolve) => setTimeout(resolve, world.firstSpawnMs));
        return makeThreadResponse({ id, status: "active" } as never);
      }) as never,
      send: (async ({ threadId, input }: { threadId: string; input: { text: string }[] }) => {
        if (world.archived?.includes(threadId)) throw new Error("HTTP 409: Thread is archived");
        const how = world.sendAs?.shift() ?? "ok";
        if (how === "refuse") throw new Error("Thread is not reachable");
        // Another call can run while this one waits, as on a real server.
        await new Promise((resolve) => setTimeout(resolve, 1));
        ((world.messages ??= {})[threadId] ??= []).push(input.map((part) => part.text).join(""));
        if (how === "hang") return new Promise(() => undefined);
        if (how === "lost") throw new Error("socket hang up");
        return { ok: true };
      }) as never,
      fork: (async (args: { sourceThreadId: string }) => {
        // Slow enough for a second question to arrive while the first forks.
        await new Promise((resolve) => setTimeout(resolve, 5));
        const id = `ask-${(world.forked ??= []).length + 1}`;
        world.forked.push({ id, ...args });
        return makeThreadResponse({ id, status: "active" } as never);
      }) as never,
      update: (async (args: { threadId: string; visibility?: string }) => {
        (world.updated ??= []).push(args);
        return makeThreadResponse({ id: args.threadId } as never);
      }) as never,
      events: {
        list: (async (input: {
          threadId: string;
          order: string;
          afterSeq?: string;
          beforeSeq?: string;
        }) => {
          const rows = (world.events?.[input.threadId] ?? []).filter(
            (event) =>
              (input.afterSeq === undefined || event.seq > Number(input.afterSeq)) &&
              (input.beforeSeq === undefined || event.seq < Number(input.beforeSeq)),
          );
          return input.order === "desc" ? rows.toReversed() : rows;
        }) as never,
      },
      experimental_listDescendants: (async () => ({ threads: [] })) as never,
      experimental_listAncestors: (async () => ({ threads: [] })) as never,
      promptHistory: (async ({ threadId }: { threadId: string }) => ({
        prompts: (world.messages?.[threadId] ?? []).map((text) => ({ text })),
      })) as never,
      queuedMessages: {
        list: (async () => ({ messages: [] })) as never,
      },
      unarchive: (async ({ threadId }: { threadId: string }) => {
        world.archived = world.archived?.filter((id) => id !== threadId);
        return makeThreadResponse({ id: threadId } as never);
      }) as never,
      stop: (async ({ threadId }: { threadId: string }) => {
        (world.stopped ??= []).push(threadId);
        return { ok: true };
      }) as never,
    },
    projects: {
      list: (async () => world.projects ?? []) as never,
      get: (async ({ projectId }: { projectId: string }) => {
        if (world.failProjectLookup) throw new Error("service unavailable");
        const project = (world.projects as { id: string }[] | undefined)?.find(
          (each) => each.id === projectId,
        );
        if (!project) throw new Error(`HTTP 404: no project ${projectId}`);
        return project;
      }) as never,
    },
    environments: {
      get: (async ({ environmentId }: { environmentId: string }) => ({
        id: environmentId,
        projectId: "proj-1",
        status: "ready",
      })) as never,
    },
    hosts: {
      get: (async ({ hostId }: { hostId: string }) => {
        const host = world.hosts[hostId]!;
        return makeHostResponse({
          id: hostId,
          name: host.name,
          status: host.online ? "connected" : "disconnected",
        } as never);
      }) as never,
      ...(world.machines
        ? {
            list: (async () => {
              if (world.stallMachines) await new Promise(() => {});
              return Object.entries(world.machines ?? {}).map(([id, machine]) =>
                makeHostResponse({
                  id,
                  name: world.hosts[id]?.name ?? id,
                  kind: machine.kind,
                  os: machine.os,
                } as never),
              );
            }) as never,
          }
        : {}),
    },
  };
}

let templateDbDir = "";
let templateDbPath = "";

beforeAll(async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: PLUGIN });
  openStore(bb);
  bb.storage.database().pragma("wal_checkpoint(TRUNCATE)");
  const filesDir = bb.storage.experimental_directory();
  templateDbDir = mkdtempSync(join(tmpdir(), "sc-template-db-"));
  templateDbPath = join(templateDbDir, "data.db");
  copyFileSync(join(dirname(filesDir), "data.db"), templateDbPath);
  await harness.lifecycle.dispose();
});

afterAll(() => {
  if (templateDbDir) rmSync(templateDbDir, { recursive: true, force: true });
});

async function start(
  world: World,
  options: { hostDeadlineMs?: number; workspaceDeadlineMs?: number } = {},
) {
  const { bb, harness } = createFakePluginHost({
    pluginId: PLUGIN,
    agentSkillIds: ["babysit-pr"],
    sdk: fakeSdk(world),
    experimental_callHostRpc: async ({ method, hostId, input }) => {
      const host = world.hosts[hostId]!;
      if (!host.online) throw new Error("Host is not connected");
      if (host.hung) return new Promise(() => undefined);
      if (method === "workspace")
        return fakeWorkspace(world, host, (input as { path?: string }).path);
      if (method === "range") return hostRange(host, input as Parameters<typeof fakeRange>[0]);
      if (method === "renewWatch")
        return host.renewHung ? new Promise(() => undefined) : { watching: true };
      if (method === "forgeAccounts") return { ok: true, value: { accounts: host.ghAccounts } };
      if (host.forgeLive && (method === "forgeReview" || method === "forgeCall"))
        return liveHostForge(world, hostId, method, input);
      if (method === "forgeCall")
        return { ok: true, value: { pullRequest: null, checks: null, threads: null } };
      if (method === "vcsAction") return host.action ?? { status: "done" };
      if (method === "patches") return { ok: true, value: { files: [] } };
      throw new Error(`unexpected ${method} ${JSON.stringify(input)}`);
    },
  });
  if (templateDbPath) {
    const filesDir = bb.storage.experimental_directory();
    copyFileSync(templateDbPath, join(dirname(filesDir), "data.db"));
  }
  /** The instance a restart made current; disposing it removes the fake host's storage dir. */
  let current = harness;
  onTestFinished(() => current.lifecycle.dispose());
  const plugin = createSourceControl({
    serverExec: serverGh(world),
    now: () => Date.now(),
    ...options,
  });
  await plugin(bb);
  // bb starts services once the plugin is active; watches wait for that.
  harness.runService("activation");
  const read = async (threadId: string) =>
    (
      (await harness.behavior.callRpc("changeForThread", { keys: [threadId] })) as Record<
        string,
        ThreadChange
      >
    )[threadId]!;
  const checkout = async (threadId: string) => {
    const row = await read(threadId);
    if (row.state !== "checkout") throw new Error(`expected a checkout row, got ${row.state}`);
    return row;
  };
  const hostCalls = (method?: string) =>
    harness.inspection.experimental_hostRpcCalls.filter(
      (call) => method === undefined || call.method === method,
    );
  const invalidations = () =>
    harness.inspection.experimental_rpcInvalidations.flatMap((tags) => tags ?? []);
  /** Stop this plugin instance and load another on the same database, as a server restart. */
  const restart = async () => {
    const restarted = await current.lifecycle.reload(plugin);
    // The restarted instance's database, for reading what it stored.
    const next = Object.assign(restarted.harness, { store: openStore(restarted.bb) });
    current = next;
    next.runService("activation");
    return next;
  };
  return { bb, harness, read, checkout, hostCalls, invalidations, restart };
}

/** Opens the Changes list, with the plugin's background reader running; returns what closes it. */
const openList = (harness: Harness) => {
  const service = harness.behavior.runService("keep-fresh");
  const close = harness.behavior.experimental_watchRpc("reviewPageOpen", { input: {} });
  return { close, stop: () => (close(), service.controller.abort()) };
};

const routeTarget = {
  hostId: "host-a",
  path: "/Users/scott/bb-plugins",
  branch: "scott/route-gh",
  head: "c0ffee",
};

function twoHosts(): World {
  return {
    hosts: {
      "host-a": {
        name: "studio-mac",
        online: true,
        workspace: workspace("/Users/scott/bb-plugins"),
        ghAccounts: [],
      },
      "host-b": {
        name: "build-linux",
        online: true,
        workspace: workspace("/home/scott/bb-plugins"),
        ghAccounts: [],
      },
    },
    threads: {
      "thread-a": { hostId: "host-a", path: "/Users/scott/bb-plugins" },
      "thread-b": { hostId: "host-b", path: "/home/scott/bb-plugins" },
    },
    serverAccounts: ["smsunarto"],
    pullRequests: {},
    ghCalls: [],
  };
}

const refresh = async (instance: Harness, ...threadIds: string[]) => {
  for (const threadId of threadIds) await instance.behavior.callRpc("refreshThread", { threadId });
};

const hostRowsOf = async (instance: Harness, hostId: string) =>
  (
    (await instance.behavior.callRpc("hostChanges", { keys: [hostId] })) as Record<string, HostRows>
  )[hostId]!;

const statusOf = async (instance: Harness, threadId: string) =>
  (
    (await instance.behavior.callRpc("statusForThread", { keys: [threadId] })) as Record<
      string,
      ThreadStatus
    >
  )[threadId];

const detailOf = async <T = any>(
  instance: Harness,
  key: string,
  extra: Record<string, unknown> = {},
): Promise<T> =>
  (
    (await instance.behavior.callRpc("changeDetail", { keys: [key], ...extra })) as Record<
      string,
      T
    >
  )[key]!;

const guideOf = async (instance: Harness, key: string): Promise<GuideView> =>
  (
    (await instance.behavior.callRpc("guideForChange", { keys: [key] })) as Record<
      string,
      GuideView
    >
  )[key]!;

const reviewOf = async <T = any>(instance: Harness, key: string): Promise<T> =>
  ((await instance.behavior.callRpc("reviewForChange", { keys: [key] })) as Record<string, T>)[
    key
  ]!;

const emitDeleted = (instance: Harness, id: string) =>
  instance.behavior.emitThreadEvent("thread.deleted", {
    thread: makeThreadResponse({ id }),
  } as never);

const emitIdle = (instance: Harness, id: string, lastAssistantText?: string) =>
  instance.behavior.emitThreadEvent("thread.idle", {
    thread: makeThreadResponse({ id }),
    ...(lastAssistantText === undefined ? {} : { lastAssistantText }),
  } as never);

const tagCounts = (instance: Harness, tags: readonly string[]) => {
  const all = instance.inspection.experimental_rpcInvalidations.flatMap((entry) => entry ?? []);
  return tags.map((tag) => all.filter((each) => each === tag).length);
};

const tagCount = (instance: Harness, tag: string) => tagCounts(instance, [tag])[0]!;

const workspaceReadCount = (instance: Harness, path: string) =>
  instance.inspection.experimental_hostRpcCalls.filter(
    (call) => call.method === "workspace" && (call.input as { path?: string }).path === path,
  ).length;

const spawnedGuides = (world: World) =>
  (world.spawned ?? []).filter((each: any) => each.pluginMetadata?.kind === "guide");

/** Two forks (`alice` on host-a, `bob` on host-b) plus a removed `thread-c` on `scott/route-gh`. */
function forkAmbiguityWorld(): World {
  const world = twoHosts();
  const repo = { owner: "smsunarto", name: "bb-plugins" };
  const branchName = "scott/route-gh";
  world.projects = [{ id: "proj-1", gitRemoteUrl: "https://github.com/smsunarto/bb-plugins.git" }];
  for (const [host, owner] of [
    ["host-a", "alice"],
    ["host-b", "bob"],
  ] as const) {
    const path = world.hosts[host]!.workspace!.path;
    world.hosts[host]!.workspace = workspace(path, { github: { repo, headOwner: owner } });
  }
  world.pullRequests[branchName] = [{ ...PR, headRepositoryOwner: { login: "alice" } }];
  world.threads["thread-c"] = {
    hostId: "host-b",
    path: "/gone",
    removed: true,
    branchName,
  };
  return world;
}

async function startForkAmbiguity() {
  const world = forkAmbiguityWorld();
  const started = await start(world);
  await refresh(started.harness, "thread-a", "thread-c");
  return { world, ...started };
}

afterEach(() => vi.useRealTimers());

describe("a slow host", () => {
  const HOME = "/Users/scott/bb-plugins";

  test("with the host list open, a checkout that stays slow is read on its back-off; Retry reads it at once", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    const { harness, checkout, hostCalls } = await start(world, { workspaceDeadlineMs: 50 });
    // The list reads the checkouts the placement table has: a thread there first.
    const placed = harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await vi.advanceTimersByTimeAsync(100);
    await placed;
    const list = openList(harness);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await checkout("thread-a")).local.read).not.toBeNull();
    world.hosts["host-a"]!.hungPaths = [HOME];
    // The list's minute pass finds it slow, then backs off: 1 min, then 2, 4, 8.
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await checkout("thread-a")).local.problem).toMatchObject({ kind: "host-slow" });
    const slowSince = hostCalls("workspace").length;
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    // Every ~60 s pass would be 15 reads; the back-off allows about 3 (at +1, +3, +7, +15 min).
    expect(hostCalls("workspace").length - slowSince).toBeLessThanOrEqual(4);
    // …and does read it again once each wait ends.
    expect(hostCalls("workspace").length - slowSince).toBeGreaterThanOrEqual(3);
    // The checkout recovers: Retry reads it now, back-off or not, and it clears.
    world.hosts["host-a"]!.hungPaths = [];
    const retry = harness.behavior.callRpc("retryHost", { hostId: "host-a" });
    await vi.advanceTimersByTimeAsync(100);
    await retry;
    expect((await checkout("thread-a")).local.problem).toBeNull();
    // Recovered, it is read on the minute again.
    const recovered = hostCalls("workspace").length;
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(hostCalls("workspace").length - recovered).toBeGreaterThanOrEqual(2);
    list.stop();
  });

  test("one checkout timing out leaves the host's other checkout current; only a disconnect is offline", async () => {
    const world = twoHosts();
    world.hosts["host-a"]!.checkouts = {
      [DOTFILES]: workspace(DOTFILES, {
        github: { repo: { owner: "smsunarto", name: "dotfiles" }, headOwner: "smsunarto" },
      }),
    };
    world.threads["thread-c"] = { hostId: "host-a", path: DOTFILES };
    const { harness, checkout } = await start(world, { workspaceDeadlineMs: 50 });
    await refresh(harness, "thread-a", "thread-c");
    const rowsBefore = (await hostRowsOf(harness, "host-a")).read!.rows;

    world.hosts["host-a"]!.hungPaths = [DOTFILES];
    await refresh(harness, "thread-a", "thread-c");
    expect((await checkout("thread-a")).local.problem).toBeNull();
    expect((await checkout("thread-c")).local.problem).toMatchObject({
      kind: "host-slow",
      path: DOTFILES,
    });
    const slow = await hostRowsOf(harness, "host-a");
    expect(slow.problem).toBeNull();
    expect(slow.checkouts.map((each) => each.path)).toEqual([DOTFILES]);
    expect(slow.read!.rows.map((row) => row.key).sort()).toEqual(
      rowsBefore.map((row) => row.key).sort(),
    );

    world.hosts["host-a"]!.online = false;
    await refresh(harness, "thread-a");
    const away = await hostRowsOf(harness, "host-a");
    expect(away.problem).toEqual({ kind: "host-offline", host: "studio-mac" });
    expect(away.checkouts).toEqual([]);
  });
});

describe("a slow host: Retries and lease renewals", () => {
  const tickRefresh = async (harness: Harness, ...threadIds: string[]) => {
    for (const threadId of threadIds) {
      const done = refresh(harness, threadId);
      await vi.advanceTimersByTimeAsync(100);
      await done;
    }
  };

  test("a Retry pressed while another runs reads a checkout that failed since, and joins the one already retrying", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    const host = world.hosts["host-a"]!;
    host.checkouts = { "/w/a": workspace("/w/a"), "/w/b": workspace("/w/b") };
    world.threads["ta"] = { hostId: "host-a", path: "/w/a" };
    world.threads["tb"] = { hostId: "host-a", path: "/w/b" };
    const { harness, checkout } = await start(world, { workspaceDeadlineMs: 5_000 });
    await tickRefresh(harness, "tb");
    host.failure = { code: "failed", message: "git crashed" };
    await tickRefresh(harness, "ta");
    // Retry reads /w/a, which takes a second.
    host.failure = undefined;
    host.delayMs = 1_000;
    const first = harness.behavior.callRpc("retryHost", { hostId: "host-a" });
    await vi.advanceTimersByTimeAsync(100);
    // /w/b fails meanwhile, then recovers; Retry is pressed again.
    host.delayMs = undefined;
    host.failure = { code: "failed", message: "git crashed" };
    await tickRefresh(harness, "tb");
    expect((await checkout("tb")).local.problem).toMatchObject({ kind: "failed" });
    host.failure = undefined;
    const aBefore = workspaceReadCount(harness, "/w/a");
    const second = harness.behavior.callRpc("retryHost", { hostId: "host-a" });
    await vi.advanceTimersByTimeAsync(1_300);
    await Promise.all([first, second]);
    expect((await hostRowsOf(harness, "host-a")).checkouts).toEqual([]);
    // /w/a's Retry was still running: the second press joined it.
    expect(workspaceReadCount(harness, "/w/a")).toBe(aBefore);
  });
});

describe("host calls", () => {
  test("serving the read never calls a host, and nothing is read while no surface watches", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    const { harness, read, hostCalls } = await start(world);
    expect(await read("thread-a")).toEqual({ state: "pending" });
    // A change signalled for a checkout nobody watches is not read either.
    await harness.behavior.experimental_emitHostSignal("host-a", "checkoutChanged", {
      paths: ["/Users/scott/bb-plugins"],
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(hostCalls()).toHaveLength(0);
  });
});

describe("accounts", () => {
  function twoAccounts() {
    const world = twoHosts();
    world.serverAccounts = ["smsunarto", "sms-yui"];
    world.cannotSee = ["smsunarto"];
    world.pullRequests["scott/route-gh"] = [PR];
    return world;
  }
  const markReady = (head: string) => ({
    threadId: "thread-a",
    action: { kind: "setDraft" as const, draft: false },
    expected: { number: 482, head },
  });

  test("Mark ready runs as the account that read the pull request, and never falls back to another", async () => {
    const world = twoAccounts();
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(await harness.behavior.callRpc("forgeAction", markReady("c0ffee"))).toEqual({
      status: "done",
    });
    expect(world.writes).toEqual([
      { login: "sms-yui", args: ["pr", "ready", "482", "--repo", "smsunarto/bb-plugins"] },
    ]);

    // The account that read it loses access: the write fails rather than trying smsunarto.
    world.cannotSee = ["sms-yui"];
    const reads = world.readAs!.length;
    const result = await harness.behavior.callRpc("forgeAction", markReady("c0ffee"));
    expect(result).toMatchObject({ status: "failed" });
    expect(world.writes!.map((write) => write.login)).toEqual(["sms-yui"]);
    expect(world.readAs!.slice(reads, reads + 1)).toEqual(["sms-yui"]);
  });

  test("Mark ready against a stale head is a conflict and writes nothing", async () => {
    const world = twoAccounts();
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(await harness.behavior.callRpc("forgeAction", markReady("0ld"))).toEqual({
      status: "conflict",
      detail: "#482 moved to c0ffee since you looked.",
    });
    expect(world.writes ?? []).toEqual([]);
  });

  const close = (head: string) => ({
    threadId: "thread-a",
    action: { kind: "close" as const },
    expected: { number: 482, head },
  });

  test("Close on a pull request already closed is up to date, so a retry is safe", async () => {
    const world = twoAccounts();
    world.pullRequests["scott/route-gh"] = [{ ...PR, state: "CLOSED" }];
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(await harness.behavior.callRpc("forgeAction", close("c0ffee"))).toEqual({
      status: "upToDate",
    });
    expect(world.writes ?? []).toEqual([]);
  });
});

describe("merge", () => {
  function ready() {
    const world = twoHosts();
    world.serverAccounts = ["smsunarto", "sms-yui"];
    world.cannotSee = ["smsunarto"];
    world.pullRequests["scott/route-gh"] = [{ ...PR, isDraft: false }];
    return world;
  }
  const KEY = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";
  const merge = (head: string, base = "main", method: "squash" | "merge" = "squash") => ({
    threadId: "thread-a",
    action: { kind: "merge" as const, method, base },
    expected: { number: 482, head, key: KEY },
  });

  test("Merge reads the policy as the account that read the pull request, and merges pinned to its head", async () => {
    const world = ready();
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(await harness.behavior.callRpc("mergePolicy", { key: KEY, number: 482 })).toEqual({
      ok: true,
      policy: {
        state: "OPEN",
        isDraft: false,
        headRefOid: "c0ffee",
        baseRefName: "main",
        mergeStateStatus: "CLEAN",
        canMerge: true,
        methods: ["merge", "squash", "rebase"],
      },
    });
    expect(await harness.behavior.callRpc("forgeAction", merge("c0ffee"))).toEqual({
      status: "done",
    });
    expect(world.merged).toEqual([
      {
        login: "sms-yui",
        path: "repos/smsunarto/bb-plugins/pulls/482/merge",
        body: { sha: "c0ffee", merge_method: "squash" },
      },
    ]);
  });

  test("a moved head or base is a conflict, and GitHub is not asked to merge", async () => {
    const world = ready();
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(await harness.behavior.callRpc("forgeAction", merge("0ld"))).toEqual({
      status: "conflict",
      detail: "#482 moved to c0ffee since you looked.",
    });
    expect(await harness.behavior.callRpc("forgeAction", merge("c0ffee", "release"))).toEqual({
      status: "conflict",
      detail: "#482 now targets main, not release.",
    });
    expect(world.merged ?? []).toEqual([]);
  });

  test("an unmet requirement fails with GitHub's reason and merges nothing", async () => {
    const world = ready();
    world.merge = { mergeState: "BLOCKED" };
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(await harness.behavior.callRpc("forgeAction", merge("c0ffee"))).toMatchObject({
      status: "failed",
      problem: {
        kind: "failed",
        detail: "Required checks or reviews have not passed yet.",
      },
    });
    world.merge = { methods: ["merge"] };
    expect(await harness.behavior.callRpc("forgeAction", merge("c0ffee"))).toMatchObject({
      status: "failed",
      problem: { detail: "This repository does not allow that merge method." },
    });
    world.merge = { permission: "READ" };
    expect(await harness.behavior.callRpc("forgeAction", merge("c0ffee"))).toMatchObject({
      status: "failed",
      problem: { detail: "This account cannot merge this pull request." },
    });
    expect(world.merged ?? []).toEqual([]);
  });

  test("while GitHub is still computing the merge state, the merge waits and reads again", async () => {
    const world = ready();
    world.merge = { mergeStates: ["UNKNOWN"] };
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    vi.useFakeTimers();
    const merging = harness.behavior.callRpc("forgeAction", merge("c0ffee"));
    await vi.advanceTimersByTimeAsync(2_500);
    expect(await merging).toEqual({ status: "done" });
    expect(world.merge.mergeStates).toEqual([]);
    expect(world.merged).toHaveLength(1);
  }, 10_000);

  test("a lost answer is never retried; asking again finds the pull request merged", async () => {
    const world = ready();
    world.merge = { answer: "lost" };
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(await harness.behavior.callRpc("forgeAction", merge("c0ffee"))).toMatchObject({
      status: "failed",
    });
    expect(world.merged).toHaveLength(1);
    expect(await harness.behavior.callRpc("forgeAction", merge("c0ffee"))).toEqual({
      status: "upToDate",
    });
    expect(world.merged).toHaveLength(1);
  });

  test("the review page closes a Change's pull request by its key", async () => {
    const world = ready();
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(
      await harness.behavior.callRpc("changeForgeAction", {
        key: KEY,
        action: { kind: "close" },
        expected: { number: 482, head: "c0ffee" },
      }),
    ).toEqual({ status: "done" });
    expect(world.writes).toEqual([
      { login: "sms-yui", args: ["pr", "close", "482", "--repo", "smsunarto/bb-plugins"] },
    ]);
  });
});

describe("checks", () => {
  test("the checks facet holds each check of the head, read with the pull request in one call", async () => {
    const world = twoHosts();
    world.pullRequests["scott/route-gh"] = [
      {
        ...PR,
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      {
                        __typename: "CheckRun",
                        name: "test",
                        status: "IN_PROGRESS",
                        conclusion: null,
                        detailsUrl: "https://github.com/run/1",
                        startedAt: "2026-11-10T01:00:00Z",
                        completedAt: null,
                        checkSuite: { workflowRun: { workflow: { name: "CI" } } },
                      },
                      {
                        __typename: "StatusContext",
                        context: "deploy/preview",
                        state: "FAILURE",
                        targetUrl: null,
                        createdAt: "2026-11-10T01:01:00Z",
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    ];
    const { harness, checkout, invalidations } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(world.ghCalls).toHaveLength(2); // the branch lookup, then one read with the checks
    const row = await checkout("thread-a");
    expect(row.forge.read?.value).toMatchObject({ checks: { passed: 0, failed: 1, pending: 1 } });
    const checks = (await harness.behavior.callRpc("checksForChange", {
      keys: [row.key!],
    })) as Record<string, { read: { value: unknown } | null }>;
    expect(checks[row.key!]!.read?.value).toEqual({
      head: "c0ffee",
      more: false,
      rows: [
        {
          name: "test",
          workflow: "CI",
          outcome: "pending",
          url: "https://github.com/run/1",
          startedAt: "2026-11-10T01:00:00Z",
          completedAt: null,
        },
        {
          name: "deploy/preview",
          workflow: null,
          outcome: "failed",
          url: null,
          startedAt: "2026-11-10T01:01:00Z",
          completedAt: null,
        },
      ],
    });
    expect(invalidations()).toContain(`change:${row.key}:checks`);
  });
});

describe("a thread whose worktree is gone", () => {
  const status = statusOf;
  const KEY = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";

  test("a list row reads it once while fresh, and tells the row when GitHub answers", async () => {
    // Only the clock is fake: GitHub and the hosts answer on real timers.
    vi.useFakeTimers({ toFake: ["Date"] });
    const world = twoHosts();
    world.pullRequests["scott/route-gh"] = [PR];
    const { harness, invalidations } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    world.threads["thread-a"]!.removed = true;
    world.pullRequests["scott/route-gh"] = [{ ...PR, isDraft: false }];
    // Past the five minutes a list row trusts a read for.
    vi.setSystemTime(Date.now() + 6 * 60_000);
    const before = world.ghCalls.length;
    const told = invalidations().length;

    const stop = harness.behavior.experimental_watchRpc("statusForThread", { key: "thread-a" });
    await vi.waitFor(() => expect(invalidations().slice(told)).toContain("thread:thread-a"));
    stop();
    expect(world.ghCalls.length).toBeGreaterThan(before);
    expect(await status(harness, "thread-a")).toMatchObject({
      pullRequest: { state: "open" },
      source: "remembered",
    });

    // Mounted again within five minutes: nothing more.
    const read = world.ghCalls.length;
    const again = harness.behavior.experimental_watchRpc("statusForThread", { key: "thread-a" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    again();
    expect(world.ghCalls).toHaveLength(read);
  });

  test("one never read on a checkout takes its project's Change on the branch bb recorded, when that pull request was read", async () => {
    const world = twoHosts();
    world.pullRequests["scott/route-gh"] = [PR];
    world.projects = [
      { id: "proj-1", gitRemoteUrl: "https://github.com/smsunarto/bb-plugins.git" },
    ];
    world.threads["thread-c"] = {
      hostId: "host-a",
      path: "/Users/scott/gone",
      removed: true,
      branchName: "scott/route-gh",
    };
    world.threads["thread-d"] = {
      hostId: "host-a",
      path: "/Users/scott/gone-too",
      removed: true,
      branchName: "scott/never-read",
    };
    const { harness } = await start(world);
    // Another thread on the branch read its pull request.
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-b" });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-c" });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-d" });
    expect(await status(harness, "thread-c")).toMatchObject({
      key: KEY,
      pullRequest: { number: 482 },
      source: "remembered",
    });
    expect(await status(harness, "thread-d")).toEqual({ state: "none" });
    // The tab still says the thread has no checkout.
    expect(
      (
        (await harness.behavior.callRpc("changeForThread", { keys: ["thread-c"] })) as Record<
          string,
          ThreadChange
        >
      )["thread-c"],
    ).toMatchObject({ state: "none" });
  });
});

describe("review page", () => {
  test("a server with no gh login reads the inbox, a pull request and its files through a host that has the account", async () => {
    const world = twoHosts();
    world.serverAccounts = [];
    world.hosts["host-a"]!.ghAccounts = ["smsunarto"];
    world.hosts["host-a"]!.forgeLive = true;
    world.inbox = { mine: [], asked: [INBOX_PR] };
    world.pullRequests["fix/retry"] = [INBOX_PR];
    world.rest = {
      "repos/acme/api/pulls/77/files?per_page=100": [
        [
          {
            filename: "src/retry.ts",
            status: "modified",
            additions: 1,
            deletions: 0,
            patch: "@@ -1 +1,2 @@\n a\n+b",
          },
        ],
      ],
    };
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    vi.useFakeTimers();
    const accounts = async () =>
      ((await harness.behavior.callRpc("pageSources", {})) as { accounts: { login: string }[] })
        .accounts;
    // The thread's own pull request read already found the host's account.
    await accounts();
    await vi.advanceTimersByTimeAsync(100);
    expect(await accounts()).toEqual([{ login: "smsunarto", active: true }]);

    // No page needs to be open. It reads #77 ahead too, as its review is asked for.
    const { controller } = harness.behavior.runService("keep-fresh");
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    const inbox = (await harness.behavior.callRpc("inbox", { keys: ["smsunarto"] })) as Record<
      string,
      { read: { rows: { key: string }[] } | null; problem: unknown }
    >;
    expect(inbox.smsunarto).toMatchObject({
      read: { rows: [{ key: "gh:acme/api:acme:fix/retry" }] },
      problem: null,
    });

    const key = "gh:acme/api:acme:fix/retry";
    const watch = harness.behavior.experimental_watchRpc("changeDetail", { key });
    await vi.advanceTimersByTimeAsync(1_000);
    watch();
    const detail = (
      (await harness.behavior.callRpc("changeDetail", { keys: [key] })) as Record<string, any>
    )[key];
    expect(detail.revision).toEqual({
      head: "beef01",
      base: "main",
      source: { kind: "forge", number: 77 },
    });
    expect(
      await harness.behavior.callRpc("changeFiles", { key, revision: detail.revision }),
    ).toMatchObject({ ok: true, files: [{ path: "src/retry.ts" }] });
    // The thread's own pull request (route-gh), the inbox, #77, then its files: all on host-a.
    expect(world.hostForge).toEqual(["host-a:pr", "host-a:inbox", "host-a:pr", "host-a:files"]);
  });

  test("a private image resolves through the host that has the gh account, and the page gets only a redirect", async () => {
    const world = twoHosts();
    world.serverAccounts = [];
    world.hosts["host-a"]!.ghAccounts = ["smsunarto"];
    world.hosts["host-a"]!.forgeLive = true;
    world.pullRequests["scott/route-gh"] = [PR];
    // GitHub refuses the image to anyone signed out.
    vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
    try {
      const { harness } = await start(world);
      await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
      const key = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";
      const src = "https://github.com/smsunarto/bb-plugins/blob/abc123/docs/a.png?raw=true";
      const response = await harness.behavior.fetchHttp(
        "GET",
        `/pr-image?${new URLSearchParams({ change: key, src })}`,
      );
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe(
        "https://raw.githubusercontent.com/smsunarto/bb-plugins/abc123/docs/a.png?token=SIGNED",
      );
      expect(world.hostForge).toContain("host-a:image");
      // The pull request's branches cross the host contract as ref hints.
      expect(world.hostImageRefs).toEqual([["scott/route-gh", PR.baseRefName]]);
      const elsewhere = await harness.behavior.fetchHttp(
        "GET",
        `/pr-image?${new URLSearchParams({ change: key, src: "https://evil.example/a.png" })}`,
      );
      expect(elsewhere.status).toBe(400);
      // Cross-site requests are rejected without reading GitHub; same-site requests pass through.
      const crossSite = await harness.behavior.fetchHttp(
        "GET",
        `/pr-image?${new URLSearchParams({ change: key, src })}`,
        { headers: { "sec-fetch-site": "cross-site" } },
      );
      expect(crossSite.status).toBe(403);
      const sameOrigin = await harness.behavior.fetchHttp(
        "GET",
        `/pr-image?${new URLSearchParams({ change: key, src })}`,
        { headers: { "sec-fetch-site": "same-origin" } },
      );
      expect(sameOrigin.status).toBe(302);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("a dead committed image is asked of one account that reads the repository, then remembered", async () => {
    const world = twoHosts();
    world.serverAccounts = ["smsunarto", "bob"];
    world.pullRequests["scott/route-gh"] = [PR];
    world.goneFiles = ["docs/gone.png"];
    vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
    try {
      const { harness } = await start(world);
      await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
      const key = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";
      const src = "https://github.com/smsunarto/bb-plugins/blob/abc123/docs/gone.png?raw=true";
      const ask = () =>
        harness.behavior.fetchHttp("GET", `/pr-image?${new URLSearchParams({ change: key, src })}`);
      const first = await ask();
      expect(first.status).toBe(200);
      expect(await first.text()).toContain("no such image");
      const reads = world.restReads!.filter((read) => read.includes("/contents/"));
      expect(reads.every((read) => read.startsWith("smsunarto:"))).toBe(true);
      await ask();
      expect(world.restReads!.filter((read) => read.includes("/contents/"))).toEqual(reads);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("an image only an offline host's account could see is not remembered as unseen", async () => {
    const world = twoHosts();
    world.serverAccounts = ["smsunarto"];
    world.fileReaders = ["alice"];
    world.hosts["host-a"]!.ghAccounts = ["alice"];
    world.hosts["host-a"]!.forgeLive = true;
    world.pullRequests["scott/route-gh"] = [PR];
    vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { harness } = await start(world);
      await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
      // The host drops off, and what it last said about its accounts goes stale.
      world.hosts["host-a"]!.online = false;
      vi.setSystemTime(Date.now() + 10 * 60_000);
      const key = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";
      const src = "https://github.com/smsunarto/bb-plugins/blob/abc123/docs/a.png?raw=true";
      const ask = () =>
        harness.behavior.fetchHttp("GET", `/pr-image?${new URLSearchParams({ change: key, src })}`);
      const offline = await ask();
      expect(offline.status).toBe(200);
      expect(offline.headers.get("cache-control")).toBe("no-store");
      expect(await offline.text()).toContain("is not answering");
      world.hosts["host-a"]!.online = true;
      const back = await ask();
      expect(back.status).toBe(302);
      expect(world.hostForge).toContain("host-a:image");
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  test("a pull request with no checkout anywhere opens and reads entirely from GitHub", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    world.pullRequests["fix/retry"] = [INBOX_PR];
    const files = [
      {
        filename: "src/retry.ts",
        status: "modified",
        additions: 4,
        deletions: 1,
        patch: "@@ -1 +1,4 @@\n-a\n+b\n+c\n+d\n+e",
      },
      { filename: "package-lock.json", status: "modified", additions: 1, deletions: 1 },
    ];
    world.rest = { "repos/acme/api/pulls/77/files?per_page=100": [files] };
    const { harness, hostCalls } = await start(world);
    const key = "gh:acme/api:acme:fix/retry";
    const stop = harness.behavior.experimental_watchRpc("changeDetail", { key });
    await vi.advanceTimersByTimeAsync(1_000);
    const detail = (
      (await harness.behavior.callRpc("changeDetail", { keys: [key] })) as Record<string, any>
    )[key];
    stop();
    expect(detail).toMatchObject({
      state: "change",
      row: { number: 77, title: "Asked of me", state: "open" },
      revision: { head: "beef01", source: { kind: "forge", number: 77 } },
      files: 2,
      additions: 5,
      deletions: 2,
    });
    expect(detail.ship.map((step: { state: string }) => step.state).slice(0, 2)).toEqual([
      "done",
      "done",
    ]);

    const listed = await harness.behavior.callRpc("changeFiles", {
      key,
      revision: detail.revision,
    });
    expect(listed).toMatchObject({
      ok: true,
      files: [{ path: "src/retry.ts", additions: 4 }, { path: "package-lock.json" }],
    });
    const patches = (await harness.behavior.callRpc("changePatches", {
      key,
      revision: detail.revision,
      paths: ["src/retry.ts"],
    })) as { ok: true; value: { files: { patch: string }[] } };
    expect(patches.value.files[0]!.patch).toContain("diff --git a/src/retry.ts b/src/retry.ts");
    // One files read per revision: the patches came from it.
    expect(world.restReads).toEqual(["repos/acme/api/pulls/77/files?per_page=100"]);
    expect(hostCalls()).toEqual([]);
  });
});

describe("review items and drafts", () => {
  const KEY = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";

  /** A pull request with one human thread and one SlopCop thread. */
  const REVIEWED = {
    ...PR,
    reviewThreads: {
      nodes: [
        {
          id: "T1",
          path: "src/a.ts",
          line: 12,
          startLine: null,
          originalLine: 12,
          diffSide: "RIGHT",
          isResolved: false,
          isOutdated: false,
          comments: {
            nodes: [
              {
                id: "C1",
                body: "Why not reuse the helper?",
                createdAt: "2026-11-01T00:00:00Z",
                url: "https://github.com/x/1",
                author: { __typename: "User", login: "octo" },
              },
              {
                id: "C2",
                body: "Fair.",
                createdAt: "2026-11-01T01:00:00Z",
                url: "https://github.com/x/2",
                author: { __typename: "User", login: "smsunarto" },
              },
            ],
          },
        },
        {
          id: "T2",
          path: "src/b.ts",
          line: 3,
          startLine: null,
          originalLine: 3,
          diffSide: "RIGHT",
          isResolved: false,
          isOutdated: false,
          comments: {
            nodes: [
              {
                id: "C3",
                body: "**[P2]** Missing await\n<!-- slopcop:rule=r run=1 sha=c0ffee kind=inline -->",
                createdAt: "2026-11-01T00:00:00Z",
                url: null,
                author: { __typename: "Bot", login: "slopcop-dev" },
              },
            ],
          },
        },
      ],
    },
  };

  type Review = {
    items: {
      id: string;
      state: string;
      anchor: { path: string; line: number | null; head: string };
      origin: { kind: string; slopcop?: boolean };
      replies: { body: string; threadId: string | null }[];
    }[];
    drafts: {
      id: string;
      body: string;
      state: string;
      createdAt: number;
      anchor: { line: number | null; head: string };
    }[];
    selected: string[];
    runs: { threadId: string; state: string; findings: number }[];
    viewer: { login: string; avatarUrl: string | null } | null;
  };
  const reviewOf = async (
    harness: Awaited<ReturnType<typeof start>>["harness"],
    key: string,
  ): Promise<Review> =>
    (
      (await harness.behavior.callRpc("reviewForChange", { keys: [key] })) as Record<string, Review>
    )[key]!;
  const anchor = (path: string, line: number, head = "c0ffee") => ({
    path,
    line,
    startLine: null,
    side: "RIGHT" as const,
    head,
  });

  test("a draft saved twice with one client id is one draft, on a local Change with no pull request", async () => {
    const world = twoHosts();
    world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", { github: null });
    const { harness, checkout, invalidations } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    const key = (await checkout("thread-a")).key!;
    expect(key.startsWith("local:")).toBe(true);
    const draft = { id: "d-1", anchor: anchor("src/a.ts", 4), body: "Rename this.", replyTo: null };
    await harness.behavior.callRpc("saveDraft", { key, draft });
    const published = invalidations().length;
    // A retry after a lost answer changes nothing and tells no one.
    await harness.behavior.callRpc("saveDraft", { key, draft });
    expect(invalidations()).toHaveLength(published);
    await harness.behavior.callRpc("saveDraft", { key, draft: { ...draft, body: "Rename it." } });
    const { drafts } = await reviewOf(harness, key);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ id: "d-1", body: "Rename it.", state: "pending" });
    await harness.behavior.callRpc("deleteDraft", { key, id: "d-1" });
    await harness.behavior.callRpc("deleteDraft", { key, id: "d-1" });
    expect((await reviewOf(harness, key)).drafts).toEqual([]);
  });

  test("a new head moves sent comments and drafts past the edits above them, outdates the ones whose lines changed, and drops none", async () => {
    const world = twoHosts();
    world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", {
      target: { ref: "origin/main", head: "aaa1111", behind: 0, base: null, lastFetched: null },
    });
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    for (const [id, path, line] of [
      ["c-1", "src/a.ts", 10],
      ["c-2", "src/a.ts", 40],
      ["c-3", "src/b.ts", 5],
    ] as const) {
      await harness.behavior.callRpc("saveDraft", {
        key: KEY,
        draft: { id, anchor: anchor(path, line), body: "Fix it.", replyTo: null },
      });
    }
    await harness.behavior.callRpc("sendBatch", {
      key: KEY,
      batch: {
        id: "batch-settle",
        head: "c0ffee",
        itemIds: [],
        draftIds: ["c-1", "c-2", "c-3"],
        destination: "agent",
        target: { kind: "thread", threadId: "thread-a" },
      },
    });
    await harness.behavior.callRpc("saveDraft", {
      key: KEY,
      draft: { id: "d-1", anchor: anchor("src/a.ts", 40), body: "And here.", replyTo: null },
    });
    let review = await reviewOf(harness, KEY);
    expect(review.items.map((item) => item.id)).toEqual(["you:c-1", "you:c-2", "you:c-3"]);

    // A commit replaces line 10 of a.ts with two lines and leaves b.ts alone.
    const next = branch({ head: "d00d1e" });
    world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", {
      target: { ref: "origin/main", head: "aaa1111", behind: 0, base: null, lastFetched: null },
      stacks: [{ key: next.name, branches: [next] }],
    });
    world.hosts["host-a"]!.patches = {
      "src/a.ts":
        "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -9,3 +9,4 @@\n ctx\n-old\n+new\n+newer\n ctx\n",
    };
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await vi.waitFor(async () => {
      review = await reviewOf(harness, KEY);
      expect(review.items[1]?.anchor.head).toBe("d00d1e");
    });
    expect(review.items.map((item) => [item.state, item.anchor.line, item.anchor.head])).toEqual([
      ["outdated", 10, "c0ffee"],
      ["open", 41, "d00d1e"],
      ["open", 5, "d00d1e"],
    ]);
    expect(review.drafts.map((draft) => [draft.state, draft.anchor.line])).toEqual([
      ["pending", 41],
    ]);
  });

  test("author threads get share, reply, watch, and landed tools without report_findings", async () => {
    const world = twoHosts();
    const { harness } = await start(world);
    expect(harness.inspection.registrations.cli?.name).toBe("review");
    const configuration = (pluginMetadata: Record<string, string>) =>
      harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({ pluginMetadata }),
      );
    const tools = async (pluginMetadata: Record<string, string>) =>
      (await configuration(pluginMetadata)).tools.map((tool) => tool.name);
    expect(await tools({})).toEqual([
      "source_control_share_change",
      "source_control_worktree_base",
      "source_control_reply",
      "source_control_watch_pr",
      "source_control_share_landed",
    ]);
    const given = JSON.stringify(await configuration({}));
    expect(given).toContain("do not archive the thread yourself unless the human asks");
    expect(given).not.toMatch(/thread archive|archive --self/);
    expect(await tools({ kind: "guide", changeKey: KEY })).toEqual([
      "source_control_write_guide",
      "source_control_reply",
    ]);
  });

  test("an idle change with review threads stays within 5 gh runs a minute while its page and tab watch, and none once hidden", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    world.pullRequests["scott/route-gh"] = [REVIEWED];
    const { harness } = await start(world);
    const watches = [
      harness.behavior.experimental_watchRpc("changeForThread", { key: "thread-a" }),
      harness.behavior.experimental_watchRpc("changeDetail", { key: KEY }),
      harness.behavior.experimental_watchRpc("reviewForChange", { key: KEY }),
    ];
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    for (const stop of watches) stop();
    const runs = world.ghRuns ?? [];
    const busiest = Math.max(
      ...runs.map((at) => runs.filter((other) => other >= at && other < at + 60_000).length),
    );
    expect(busiest).toBeLessThanOrEqual(5);
    const seen = runs.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(world.ghRuns ?? []).toHaveLength(seen);
  });

  describe("sending", () => {
    type View = {
      id: string;
      state: string;
      phase: string;
      problem: { kind: string; detail?: string } | null;
      threadId: string | null;
      url: string | null;
    };
    const REVIEWS = "repos/smsunarto/bb-plugins/pulls/482/reviews";
    const toAgent = (id: string, itemIds = ["gh:T1"], draftIds: string[] = []) => ({
      id,
      head: "c0ffee",
      itemIds,
      draftIds,
      destination: "agent" as const,
      target: { kind: "thread" as const, threadId: "thread-a" },
    });
    const toGitHub = (id: string, draftIds: string[]) => ({
      id,
      head: "c0ffee",
      itemIds: [],
      draftIds,
      destination: "github" as const,
      target: { kind: "pull-request" as const, number: 482 },
    });
    const send = (harness: Awaited<ReturnType<typeof start>>["harness"], batch: unknown) =>
      harness.behavior.callRpc("sendBatch", { key: KEY, batch }) as Promise<View>;
    const reviewed = async (world: World = twoHosts()) => {
      world.pullRequests["scott/route-gh"] = [REVIEWED];
      const started = await start(world);
      await started.harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
      return { world, ...started };
    };
    const draft = (harness: Awaited<ReturnType<typeof start>>["harness"], id: string) =>
      harness.behavior.callRpc("saveDraft", {
        key: KEY,
        draft: { id, anchor: anchor("src/a.ts", 12), body: "Use the helper here.", replyTo: null },
      });

    describe("answers to sent comments", () => {
      test("a sent comment becomes an item the agent answers under, once per answer, and only from its thread", async () => {
        const { world, harness } = await reviewed();
        await draft(harness, "d-q");
        expect(await send(harness, toAgent("b-q", [], ["d-q"]))).toMatchObject({ state: "sent" });
        // The message names the item the comment becomes, so the agent can answer it.
        expect(world.messages!["thread-a"]![0]).toContain(
          "src/a.ts:12 (id `you:d-q`): Use the helper here.",
        );
        const sent = await reviewOf(harness, KEY);
        expect(sent.drafts).toEqual([]);
        expect(sent.items.find((item) => item.id === "you:d-q")).toMatchObject({
          origin: { kind: "reader", threadId: "thread-a" },
          body: "Use the helper here.",
          anchor: anchor("src/a.ts", 12),
          replies: [],
        });

        const reply = (threadId: string, itemId: string, body: string) =>
          harness.behavior.callAgentTool("source_control_reply", { itemId, body }, { threadId });
        expect(await reply("thread-a", "you:d-q", "Done: it uses `helper()` now.")).toMatch(
          /a\.ts:12/,
        );
        // The same answer again, as a retried call would send it, is one reply.
        await reply("thread-a", "you:d-q", "Done: it uses `helper()` now.");
        const answered = (await reviewOf(harness, KEY)).items.find(
          (item) => item.id === "you:d-q",
        )!;
        expect(answered.replies).toEqual([
          expect.objectContaining({ body: "Done: it uses `helper()` now.", threadId: "thread-a" }),
        ]);
        // A GitHub thread, and a thread the batch did not go to, are refused with what to do instead.
        await expect(reply("thread-a", "gh:T1", "Yes.")).rejects.toThrow(/GitHub thread/);
        await expect(reply("thread-b", "you:d-q", "Yes.")).rejects.toThrow(/sent to this thread/);
      });
    });

    test("a GitHub submit whose answer was lost, retried after a restart, finds its review and posts nothing", async () => {
      const { world, harness, restart } = await reviewed();
      await draft(harness, "d-1");
      world.postAs = ["lost"];
      expect(await send(harness, toGitHub("g-2", ["d-1"]))).toMatchObject({ state: "queued" });
      expect(world.reviews![REVIEWS]).toHaveLength(1);
      // Not sent, so the draft is still there.
      expect((await reviewOf(harness, KEY)).drafts).toHaveLength(1);
      const after = await restart();
      expect(await send(after, toGitHub("g-2", ["d-1"]))).toMatchObject({
        state: "sent",
        url: `https://github.com/${REVIEWS}#1`,
      });
      expect(world.reviews![REVIEWS]).toHaveLength(1);
      expect((await reviewOf(after, KEY)).drafts).toEqual([]);
    });

    test("a sent batch shows fixing while its thread runs, verify after a new head once idle, and Stop stops it", async () => {
      const { world, harness } = await reviewed();
      const sent = await send(harness, toAgent("b-6"));
      expect(sent.phase).toBe("fixing");
      const batches = async () =>
        (
          (await harness.behavior.callRpc("reviewForChange", { keys: [KEY] })) as Record<
            string,
            { batches: View[] }
          >
        )[KEY]!.batches;
      await harness.behavior.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id: "thread-a" }),
      } as never);
      await vi.waitFor(async () => expect((await batches())[0]!.phase).toBe("stopped"));
      world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", {
        stacks: [{ key: "scott/route-gh", branches: [branch({ head: "d00d1e" })] }],
      });
      await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
      await vi.waitFor(async () => expect((await batches())[0]!.phase).toBe("verify"));
      expect(await harness.behavior.callRpc("stopAgent", { key: KEY, batchId: "b-6" })).toEqual({
        ok: true,
      });
      expect(world.stopped).toEqual(["thread-a"]);
    });

    test("a dismissed finding leaves the items, the count and the selection, and dismissing twice is once", async () => {
      const { harness } = await reviewed();
      await harness.behavior.callRpc("setSelected", { key: KEY, ids: ["gh:T2"], selected: true });
      for (let attempt = 0; attempt < 2; attempt += 1)
        expect(await harness.behavior.callRpc("dismissItem", { key: KEY, id: "gh:T2" })).toEqual({
          ok: true,
        });
      const review = await reviewOf(harness, KEY);
      expect(review.items.map((item) => item.id)).toEqual(["gh:T1"]);
      expect(review.selected).toEqual([]);
    });

    test("the tray's destination and target are the server's, so a reload shows the same", async () => {
      const { harness, restart } = await reviewed();
      const tray = { destination: "github", target: { kind: "pull-request", number: 482 } };
      await harness.behavior.callRpc("setTray", { key: KEY, tray });
      const after = await restart();
      expect(
        (
          (await after.behavior.callRpc("reviewForChange", { keys: [KEY] })) as Record<
            string,
            { tray: unknown }
          >
        )[KEY]!.tray,
      ).toEqual(tray);
    });
  });
});

describe("other machines", () => {
  test("checkoutHosts lists the placement table's hosts without asking any of them, then each with bb's machine icon", async () => {
    const world = twoHosts();
    world.machines = {
      "host-a": { kind: "laptop", os: { family: "macos", id: null, idLike: [] } },
      "host-b": {
        kind: "server",
        os: { family: "linux", id: "ubuntu", idLike: ["debian"], name: "Ubuntu", version: null },
      },
    };
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-b" });
    world.hosts["host-b"]!.online = false;
    const listed = () => harness.behavior.callRpc("checkoutHosts", {});
    await vi.waitFor(async () =>
      expect(await listed()).toEqual({
        hosts: [
          {
            hostId: "host-a",
            name: "studio-mac",
            icon: "machine:laptop:apple",
            checkouts: [{ path: "/Users/scott/bb-plugins", repo: "smsunarto/bb-plugins" }],
          },
          {
            hostId: "host-b",
            name: "build-linux",
            icon: "machine:server:ubuntu",
            checkouts: [{ path: "/home/scott/bb-plugins", repo: "smsunarto/bb-plugins" }],
          },
        ],
      }),
    );
  });
});

describe("grouped share", () => {
  async function twoBranches() {
    const world = twoHosts();
    delete world.threads["thread-b"];
    const second = branch({
      name: "scott/second",
      head: "beef01",
      remote: { ref: "origin/scott/second", name: "scott/second" },
    });
    world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", {
      stacks: [
        { key: "scott/route-gh", branches: [branch()] },
        { key: "scott/second", branches: [second] },
      ],
    });
    const started = await start(world);
    await started.harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    return { world, ...started };
  }

  test("a target that is not a Change, or the same Change twice, shares nothing and says which", async () => {
    const { harness } = await twoBranches();
    const share = (targets: unknown[]) =>
      harness.behavior.callAgentTool(
        "source_control_share_change",
        { targets },
        { threadId: "thread-a" },
      );
    await expect(
      share([{ branch: "scott/route-gh" }, { branch: "nope" }, { pullRequest: "not a pr" }]),
    ).rejects.toThrow(
      /Nothing was shared[\s\S]*nope is not a branch[\s\S]*not a pr is not a GitHub pull request/,
    );
    await expect(
      share([{ branch: "scott/route-gh" }, { branch: "scott/route-gh" }]),
    ).rejects.toThrow(/same Change/);
  });

  test("Ship to main and Create PR send the thread its checkout, branch and uncommitted count with mode-specific instructions", async () => {
    const { world, harness } = await twoBranches();
    expect(
      await harness.behavior.callRpc("shipThread", {
        expected: routeTarget,
        threadId: "thread-a",
        mode: "ship-to-main",
      }),
    ).toEqual({
      ok: true,
    });
    expect(
      await harness.behavior.callRpc("shipThread", {
        expected: routeTarget,
        threadId: "thread-a",
        mode: "create-pr",
      }),
    ).toEqual({
      ok: true,
    });
    const [shipMainText, createPrText] = world.messages!["thread-a"]!;
    expect(shipMainText).toContain("ship to main\n\nThis came from the Ship to main button");
    expect(shipMainText).toContain('"checkout": "/Users/scott/bb-plugins"');
    expect(shipMainText).toContain('"branch": "scott/route-gh"');
    expect(shipMainText).toContain('"uncommittedFiles": 1');
    for (const prompt of [shipMainText, createPrText]) {
      expect(prompt).toContain("Stop and report any mismatch");
      expect(prompt).toContain('"head": "c0ffee"');
      expect(prompt).toContain('"hostId": "host-a"');
    }
    expect(shipMainText).toContain("repository's default branch");
    expect(shipMainText).toContain("Leave the thread open: do not archive or settle it");
    expect(shipMainText).not.toContain("thread archive");
    expect(shipMainText).toContain("`::source-control`");
    expect(createPrText).toContain("create pr\n\nThis came from the Create PR button");
    expect(createPrText).toContain('"branch": "scott/route-gh"');
    expect(createPrText).toContain("Do not merge the pull request");
    expect(createPrText).toContain("do not archive or settle");
    expect(createPrText).toContain("Open or update a pull request");
    expect(createPrText).toContain("`::source-control` on its own line");
    // A thread bb has not placed yet is told so, and nothing is sent.
    expect(
      await harness.behavior.callRpc("shipThread", {
        expected: routeTarget,
        threadId: "thread-none",
      }),
    ).toEqual({
      ok: false,
      message: "bb is still reading this checkout. Try again in a moment.",
    });
    expect(world.messages!["thread-none"]).toBeUndefined();
  });
});

// ── Work a card names by checkout, and the branch reviews it opens ──

const DOTFILES = "/Users/scott/git/dotfiles";
const KEY = "gh:smsunarto/dotfiles:smsunarto:scott/zsh";
const at = (path: string | null, branch: string | null = null, threadId = "thread-a") =>
  checkoutWorkKey({ threadId, path, branch });

/** `thread-a` committed on a branch of another repository on its host; bb places no thread there. */
function elsewhere(path = DOTFILES): World {
  const world = twoHosts();
  const zsh = branch({
    name: "scott/zsh",
    head: "abc123",
    remote: null,
    status: "unpushed",
    push: "push",
    ahead: 1,
  });
  world.hosts["host-a"]!.checkouts = {
    [path]: workspace(path, {
      checkedOut: zsh.name,
      github: { repo: { owner: "smsunarto", name: "dotfiles" }, headOwner: "smsunarto" },
      uncommitted: [],
      stacks: [{ key: zsh.name, branches: [zsh] }],
    }),
    "/Users/scott/notes": null,
  };
  return world;
}

async function shown(world: World, key: string) {
  vi.useFakeTimers();
  const started = await start(world);
  const stop = started.harness.behavior.experimental_watchRpc("workAtCheckout", { key });
  await vi.advanceTimersByTimeAsync(1_000);
  const read = async () =>
    (
      (await started.harness.behavior.callRpc("workAtCheckout", { keys: [key] })) as Record<
        string,
        any
      >
    )[key];
  return { ...started, stop, read };
}

/** The path Change a branch card's Open review opens for `scott/zsh` in the dotfiles checkout. */
const PATH_KEY = pathChangeKey({ hostId: "host-a", path: DOTFILES, branch: "scott/zsh" });
const ZSH_COMMITS = [
  { id: "abc123", subject: "Load zsh plugins lazily", createdAt: null, conflicted: false },
  { id: "abc122", subject: "Add the plugin list", createdAt: null, conflicted: false },
];

const ARRIVAL_TAGS = [
  PAGE_SOURCES_TAG,
  hostTag("host-a"),
  changeTag(KEY as ChangeKey),
  changeTag(PATH_KEY),
  guideTag(PATH_KEY),
] as const;

const savePathDraft = (
  instance: Harness,
  id: string,
  line: number,
  body = "Keep it lazy.",
  head = "abc123",
  key: string = PATH_KEY,
) =>
  instance.behavior.callRpc("saveDraft", {
    key,
    draft: {
      id,
      anchor: { path: "src/a.ts", line, startLine: null, side: "RIGHT", head },
      body,
      replyTo: null,
    },
  });

function seedBusyGuides(bb: Parameters<typeof openStore>[0], threadIds: readonly string[]) {
  const store = openStore(bb);
  const claimed: string[] = [];
  for (const threadId of threadIds) {
    const key = `gh:acme/api:acme:${threadId}` as ChangeKey;
    if (store.claimGuide(key, Date.now(), false, null)) {
      claimed.push(threadId);
      store.putGuide(key, { ...store.guide(key)!, threadId });
    }
  }
  return { store, claimed };
}

/** The dotfiles branch with a target, as a card showed it once and then left the screen. */
async function namedOnce(world = elsewhere()) {
  const checkout = world.hosts["host-a"]!.checkouts![DOTFILES]!;
  checkout.target = {
    ref: "origin/main",
    head: "def4567",
    behind: 0,
    base: null,
    lastFetched: null,
  };
  world.hosts["host-a"]!.commits = ZSH_COMMITS;
  world.hosts["host-a"]!.patches = { "src/a.ts": "@@ -1 +1 @@\n-lazy = false\n+lazy = true" };
  const shownOnce = await shown(world, at(DOTFILES));
  shownOnce.stop();
  const detail = (harness = shownOnce.harness) => detailOf(harness, PATH_KEY);
  const reads = (tag = changeTag(PATH_KEY)) => tagCount(shownOnce.harness, tag);
  return { world, ...shownOnce, detail, reads };
}

describe("work a card names by checkout", () => {
  test("a branch named by its path reviews from its own checkout with no card on screen", async () => {
    const { harness, read, hostCalls, detail } = await namedOnce();
    // The card stays a branch card: no listed checkout or pull request has the branch.
    expect((await read()).reviewable).toBe(false);
    const change = await detail();
    expect(change).toMatchObject({
      state: "change",
      row: { key: PATH_KEY, branch: "scott/zsh" },
      revision: {
        head: "abc123",
        base: "def4567",
        source: { kind: "host", hostId: "host-a", path: DOTFILES },
      },
    });
    const { revision } = change;
    expect(
      await harness.behavior.callRpc("changeFiles", { key: PATH_KEY, revision }),
    ).toMatchObject({ ok: true, files: [{ path: "src/a.ts", additions: 3 }] });
    expect(
      await harness.behavior.callRpc("changeCommits", { key: PATH_KEY, revision }),
    ).toMatchObject({ ok: true, commits: ZSH_COMMITS });
    // One commit's own files and patches, as the Commits tab reads them.
    const commit = { head: "abc122", base: "abc122^", source: revision.source };
    expect(
      await harness.behavior.callRpc("changeFiles", { key: PATH_KEY, revision: commit }),
    ).toMatchObject({ ok: true, files: [{ path: "src/a.ts" }] });
    const patches = (await harness.behavior.callRpc("changePatches", {
      key: PATH_KEY,
      revision: commit,
      paths: ["src/a.ts"],
    })) as any;
    expect(patches.value.files[0].patch).toContain("+lazy = true");
    expect(
      hostCalls("range").map((call) => {
        const input = call.input as any;
        return [call.hostId, input.path, input.base, input.head, input.read.kind];
      }),
    ).toEqual([
      ["host-a", DOTFILES, "def4567", "abc123", "files"],
      ["host-a", DOTFILES, "def4567", "abc123", "commits"],
      ["host-a", DOTFILES, "abc122^", "abc122", "files"],
      ["host-a", DOTFILES, "abc122^", "abc122", "patches"],
    ]);
    // The path joins no list.
    const hosts = (await harness.behavior.callRpc("checkoutHosts", {})) as any;
    expect(JSON.stringify(hosts)).not.toContain(DOTFILES);
  });

  test("an open path Change follows its checkout: a new head, another branch, a removed checkout, an offline host", async () => {
    const { world, harness, detail, reads, hostCalls } = await namedOnce();
    const stop = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1_000);
    const checkout = world.hosts["host-a"]!.checkouts![DOTFILES]!;
    const zsh = checkout.stacks[0]!.branches[0]!;
    // A new commit: the review moves to the new head, and its readers are told.
    const before = reads();
    checkout.stacks[0]!.branches[0] = { ...zsh, head: "abc999" };
    await vi.advanceTimersByTimeAsync(PATH_READ_MS);
    expect((await detail()).revision.head).toBe("abc999");
    expect(reads()).toBeGreaterThan(before);
    // Another branch checked out there: this branch is no longer in the checkout.
    const other = { ...zsh, name: "scott/fish", head: "fff111" };
    world.hosts["host-a"]!.checkouts![DOTFILES] = {
      ...checkout,
      checkedOut: other.name,
      stacks: [{ key: other.name, branches: [other] }],
    };
    await vi.advanceTimersByTimeAsync(PATH_READ_MS);
    expect(await detail()).toMatchObject({
      state: "missing",
      problem: {
        kind: "unavailable",
        detail: `scott/zsh is not a branch in ${DOTFILES} on studio-mac.`,
      },
    });
    // Not there: the open review stops reading it until Try again.
    const reading = hostCalls("workspace").length;
    await vi.advanceTimersByTimeAsync(PATH_READ_MS * 3);
    expect(hostCalls("workspace")).toHaveLength(reading);
    // The checkout removed: no repository there, rather than its last read.
    world.hosts["host-a"]!.checkouts![DOTFILES] = null;
    await harness.behavior.callRpc("refreshChange", { key: PATH_KEY });
    expect(await detail()).toMatchObject({
      state: "missing",
      problem: { detail: `No git repository bb can read at ${DOTFILES} on studio-mac.` },
    });
    // Back, then the host goes offline: the last read shows, saying the host is away.
    world.hosts["host-a"]!.checkouts![DOTFILES] = checkout;
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    await harness.behavior.callRpc("refreshChange", { key: PATH_KEY });
    expect((await detail()).state).toBe("change");
    world.hosts["host-a"]!.online = false;
    await vi.advanceTimersByTimeAsync(PATH_READ_MS);
    expect(await detail()).toMatchObject({
      state: "change",
      problem: { kind: "host-offline" },
    });
    stop();
  });

  test("an open branch review follows each commit a thread's tab in that checkout reads first", async () => {
    const world = elsewhere();
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    const { harness, detail, reads, hostCalls } = await namedOnce(world);
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    const tab = harness.behavior.experimental_watchRpc("changeForThread", { key: "thread-d" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await detail()).revision.head).toBe("abc123");
    const checkout = world.hosts["host-a"]!.checkouts![DOTFILES]!;
    const zsh = checkout.stacks[0]!.branches[0]!;
    for (const head of ["abc997", "abc998", "abc999"]) {
      const before = reads();
      const calls = hostCalls("workspace").length;
      checkout.stacks[0]!.branches[0] = { ...zsh, head };
      // The tab's read, on the host's signal, well before the review's own minute comes round.
      await harness.behavior.experimental_emitHostSignal("host-a", "checkoutChanged", {
        paths: [DOTFILES],
      });
      await vi.advanceTimersByTimeAsync(300);
      expect(hostCalls("workspace")).toHaveLength(calls + 1);
      expect(reads()).toBeGreaterThan(before);
      expect((await detail()).revision.head).toBe(head);
    }
    review();
    tab();
  });

  test("a path key reaches only what a card could: a host with a thread, a path bb has read", async () => {
    const { harness, hostCalls } = await namedOnce();
    const keys = [
      pathChangeKey({ hostId: "host-a", path: "/Users/scott/never-read", branch: "main" }),
      pathChangeKey({ hostId: "host-z", path: DOTFILES, branch: "scott/zsh" }),
    ];
    const ranges = hostCalls("range").length;
    for (const key of keys) {
      expect(
        ((await harness.behavior.callRpc("changeDetail", { keys: [key] })) as any)[key],
      ).toMatchObject({ state: "missing", problem: { kind: "unavailable" } });
      const { hostId, path } = parsePathChangeKey(key)!;
      const revision = { head: "abc123", base: "def4567", source: { kind: "host", hostId, path } };
      expect(await harness.behavior.callRpc("changeFiles", { key, revision })).toMatchObject({
        ok: false,
      });
    }
    // A path key cannot read another checkout through a revision naming it.
    const elsewhereRevision = {
      head: "abc123",
      base: "def4567",
      source: { kind: "host", hostId: "host-a", path: "/Users/scott/never-read" },
    };
    expect(
      await harness.behavior.callRpc("changeFiles", { key: PATH_KEY, revision: elsewhereRevision }),
    ).toMatchObject({ ok: false });
    expect(hostCalls("range")).toHaveLength(ranges);
    // A listed checkout's key, which names its git directory, is never read as a path.
    const listed = pathChangeKey({
      hostId: "host-a",
      path: `${DOTFILES}/.git`,
      branch: "scott/zsh",
    });
    expect(parsePathChangeKey(listed)).toBeNull();
    expect(
      ((await harness.behavior.callRpc("changeDetail", { keys: [listed] })) as any)[listed],
    ).toEqual({ state: "pending" });
  });

  test("Send to agent on a path Change reaches the thread its review was opened from, told where the checkout is", async () => {
    const anchor = (path: string, line: number) => ({
      path,
      line,
      startLine: null,
      side: "RIGHT" as const,
      head: "abc123",
    });
    const { world, harness } = await namedOnce();
    // Sending waits on bb's thread calls, which run on real time.
    vi.useRealTimers();
    await harness.behavior.callRpc("saveDraft", {
      key: PATH_KEY,
      draft: { id: "d-1", anchor: anchor("src/a.ts", 1), body: "Keep it lazy.", replyTo: null },
    });
    // No thread works in the checkout, so only the opener is offered, as the thread beside the review.
    expect(
      await harness.behavior.callRpc("agentTargets", { key: PATH_KEY, opener: "thread-a" }),
    ).toMatchObject({ targets: [{ threadId: "thread-a", relation: "opener" }] });
    expect(await harness.behavior.callRpc("agentTargets", { key: PATH_KEY })).toEqual({
      targets: [],
    });
    // Any other Change offers the opener only as a thread batches went to before.
    expect(
      await harness.behavior.callRpc("agentTargets", { key: KEY, opener: "thread-a" }),
    ).toEqual({ targets: [] });
    const batch = (id: string, target: unknown) => ({
      id,
      head: "abc123",
      itemIds: [],
      draftIds: ["d-1"],
      destination: "agent" as const,
      target,
    });
    expect(
      await harness.behavior.callRpc("sendBatch", {
        key: PATH_KEY,
        batch: batch("b-1", { kind: "thread", threadId: "thread-a" }),
      }),
    ).toMatchObject({ state: "sent", threadId: "thread-a" });
    const text = world.messages!["thread-a"]!.at(-1)!;
    expect(text).toContain("Keep it lazy.");
    expect(text).toContain(`checked out at \`${DOTFILES}\` on \`studio-mac\``);
    // A new thread has no checkout to start in: the batch fails, saying why, rather than waiting.
    await harness.behavior.callRpc("saveDraft", {
      key: PATH_KEY,
      draft: { id: "d-2", anchor: anchor("src/a.ts", 1), body: "And here.", replyTo: null },
    });
    expect(
      await harness.behavior.callRpc("sendBatch", {
        key: PATH_KEY,
        batch: { ...batch("b-2", { kind: "new-thread" }), draftIds: ["d-2"] },
      }),
    ).toMatchObject({
      state: "failed",
      problem: {
        kind: "unavailable",
        detail: expect.stringContaining(`No thread works in ${DOTFILES}`),
      },
    });
    expect(world.spawned ?? []).toEqual([]);
  });

  test("a path with no repository, or a branch the checkout lacks, says so instead of loading forever", async () => {
    const none = await shown(elsewhere(), at("/Users/scott/notes"));
    expect(await none.read()).toEqual({
      reviewable: false,
      row: {
        state: "none",
        reason: "No git repository bb can read at /Users/scott/notes on studio-mac.",
      },
    });
    none.stop();
    const missing = await shown(elsewhere(), at(DOTFILES, "scott/gone"));
    expect((await missing.read()).row).toEqual({
      state: "none",
      reason: `scott/gone is not a branch in ${DOTFILES}.`,
    });
    missing.stop();
    // A checkout read once and then removed, as a worktree is, stops showing its last read.
    const removed = elsewhere();
    const worktree = await shown(removed, at(DOTFILES));
    expect((await worktree.read()).row.state).toBe("checkout");
    removed.hosts["host-a"]!.checkouts![DOTFILES] = null;
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await worktree.read()).row).toEqual({
      state: "none",
      reason: `No git repository bb can read at ${DOTFILES} on studio-mac.`,
    });
    worktree.stop();
    // A branch of the thread's own checkout needs no path.
    const own = await shown(elsewhere(), at(null, "scott/route-gh"));
    expect(await own.read()).toMatchObject({
      reviewable: true,
      row: { branch: "scott/route-gh", placement: { path: "/Users/scott/bb-plugins" } },
    });
    own.stop();
  });
});

describe("before a surface's first read has ended", () => {
  const HOME = "/Users/scott/bb-plugins";
  const tickRefresh = async (harness: Harness, threadId: string) => {
    const done = refresh(harness, threadId);
    await vi.advanceTimersByTimeAsync(50);
    await done;
  };
  const watchThread = (harness: Harness, key = "thread-a") =>
    harness.behavior.experimental_watchRpc("changeForThread", { key });

  test.each(["starting", "provisioning"])(
    "an environment still %s is pending, and shows its checkout within seconds of being ready",
    async (status) => {
      vi.useFakeTimers();
      const world = twoHosts();
      world.threads["thread-a"]!.status = status;
      const card = at(null, "scott/route-gh");
      const { harness, read, hostCalls } = await start(world);
      const stop = watchThread(harness);
      const stopCard = harness.behavior.experimental_watchRpc("workAtCheckout", { key: card });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await read("thread-a")).toEqual({ state: "pending" });
      expect(await harness.behavior.callRpc("workAtCheckout", { keys: [card] })).toEqual({
        [card]: { row: { state: "pending" }, reviewable: false },
      });
      // Only bb is asked meanwhile.
      expect(hostCalls()).toHaveLength(0);
      expect(world.ghCalls).toHaveLength(0);
      delete world.threads["thread-a"]!.status;
      await vi.advanceTimersByTimeAsync(2_500);
      expect((await read("thread-a")).state).toBe("checkout");
      stop();
      stopCard();
    },
  );

  test.each([
    [
      "bb can't say where the thread is, however often it is asked",
      (world: World) => {
        world.failThreadLookups = Number.POSITIVE_INFINITY;
      },
    ],
    [
      "its machine went away",
      (world: World) => {
        world.hosts["host-a"]!.online = false;
      },
    ],
    [
      "its checkout can't be read",
      (world: World) => {
        world.hosts["host-a"]!.failure = { code: "failed", message: "git crashed" };
      },
    ],
  ])(
    "a branch not recorded yet stops loading when the first read ends, though %s",
    async (_why, fail) => {
      vi.useFakeTimers();
      const world = twoHosts();
      world.threads["thread-a2"] = { hostId: "host-a", path: HOME };
      const { harness, read, invalidations } = await start(world);
      await tickRefresh(harness, "thread-a2");
      const next = branch({ name: "scott/next" });
      world.hosts["host-a"]!.workspace = workspace(HOME, {
        checkedOut: next.name,
        stacks: [{ key: next.name, branches: [next] }],
      });
      world.pullRequests["scott/next"] = [{ ...PR, headRefName: "scott/next" }];
      await tickRefresh(harness, "thread-a");
      fail(world);
      expect(await read("thread-a2")).toEqual({ state: "pending" });
      const before = invalidations().length;
      const stop = watchThread(harness, "thread-a2");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(invalidations().slice(before)).toContain("thread:thread-a2");
      // GitHub is asked for the branch too: the pull request must not load forever instead.
      expect(await read("thread-a2")).toMatchObject({
        state: "checkout",
        branch: "scott/next",
        forge: { read: { value: { number: 482 } } },
      });
      for (let tick = 0; tick < 10; tick += 1) {
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await read("thread-a2")).toMatchObject({ branch: "scott/next" });
      }
      stop();
    },
  );

  test("a card's read names only its own thread's checkout, and forgets sign-ins only for Try again", async () => {
    vi.useFakeTimers();
    const world = elsewhere();
    world.serverAccounts = [];
    const { harness, stop, hostCalls } = await shown(world, at(DOTFILES));
    const reads = () => workspaceReadCount(harness, DOTFILES);
    const probes = () => hostCalls("forgeAccounts").length;
    const call = async (key: string, reprobe?: boolean) => {
      const done = harness.behavior.callRpc("refreshThread", {
        threadId: "thread-a",
        at: key,
        ...(reprobe === undefined ? {} : { reprobe }),
      });
      const settled = Promise.allSettled([done]);
      await vi.advanceTimersByTimeAsync(1_000);
      return (await settled)[0]!.status;
    };
    const before = reads();
    for (const key of ["malformed", at(DOTFILES, null, "thread-b")])
      expect(await call(key, true)).toBe("rejected");
    expect(reads()).toBe(before);
    const ran = probes();
    expect(await call(at(DOTFILES))).toBe("fulfilled");
    expect(reads()).toBe(before + 1);
    expect(probes()).toBe(ran);
    expect(await call(at(DOTFILES), true)).toBe("fulfilled");
    expect(probes()).toBe(ran + 1);
    stop();
  });
});

describe("a branch review once a thread works in its checkout", () => {
  test("once a thread works in the checkout, Send to agent on a path Change offers it, and tells only a thread elsewhere where the checkout is", async () => {
    const { world, harness } = await namedOnce();
    vi.useRealTimers();
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    await refresh(harness, "thread-d");
    for (const id of ["d-1", "d-2", "d-3"]) await savePathDraft(harness, id, 1, `Comment ${id}.`);
    // The thread in the checkout, on the branch, is offered; the opener works elsewhere.
    const { targets } = (await harness.behavior.callRpc("agentTargets", {
      key: PATH_KEY,
      opener: "thread-a",
    })) as { targets: { threadId: string; relation: string | null }[] };
    expect(targets.map(({ threadId, relation }) => [threadId, relation])).toEqual([
      ["thread-d", "branch"],
    ]);
    const send = (id: string, draftId: string, target: unknown) =>
      harness.behavior.callRpc("sendBatch", {
        key: PATH_KEY,
        batch: {
          id,
          head: "abc123",
          itemIds: [],
          draftIds: [draftId],
          destination: "agent",
          target,
        },
      });
    const note = `checked out at \`${DOTFILES}\``;
    expect(await send("b-1", "d-1", { kind: "thread", threadId: "thread-d" })).toMatchObject({
      state: "sent",
      threadId: "thread-d",
    });
    expect(world.messages!["thread-d"]!.at(-1)).not.toContain(note);
    // Picked by hand, a thread elsewhere is told where to work.
    await send("b-2", "d-2", { kind: "thread", threadId: "thread-a" });
    expect(world.messages!["thread-a"]!.at(-1)).toContain(note);
    // A new thread starts in the checkout, so it needs no note.
    expect(await send("b-3", "d-3", { kind: "new-thread" })).toMatchObject({ state: "sent" });
    const fix = (world.spawned ?? []).find((each: any) => each.pluginMetadata?.kind === "fix");
    expect(fix).toMatchObject({ environment: { type: "reuse", environmentId: "env-thread-d" } });
    expect(fix!.prompt).toContain("Comment d-3.");
    expect(fix!.prompt).not.toContain(note);
  });

  test("a stack's Retry reads its failed branches at once, however soon it is pressed again; a plain read waits", async () => {
    const world = elsewhere();
    const checkout = world.hosts["host-a"]!.checkouts![DOTFILES]!;
    const [bottom] = checkout.stacks[0]!.branches;
    const { harness, hostCalls } = await namedOnce(world);
    checkout.stacks[0]!.branches = [{ ...bottom!, name: "scott/top", head: "abc777" }, bottom!];
    await harness.behavior.callRpc("refreshChange", { key: PATH_KEY });
    world.hosts["host-a"]!.rangeFails = true;
    const read = async () => {
      const summary = (await harness.behavior.callRpc("stackSummary", { key: PATH_KEY })) as any;
      await vi.advanceTimersByTimeAsync(100);
      return summary.loading;
    };
    const ranges = () => hostCalls("range").length;
    expect(await read()).toBe(true);
    const first = ranges();
    expect(first).toBeGreaterThan(0);
    expect(await read()).toBe(false);
    expect(ranges()).toBe(first);
    for (const press of [2, 3]) {
      await harness.behavior.callRpc("refreshChange", { key: PATH_KEY });
      expect(await read()).toBe(true);
      expect(ranges()).toBe(first * press);
      expect(await read()).toBe(false);
    }
  });

  test("a range read that times out backs the checkout's settle off rather than reading every minute", async () => {
    const { world, harness, hostCalls } = await namedOnce();
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1_000);
    await savePathDraft(harness, "d-1", 5);
    const host = world.hosts["host-a"]!;
    const checkout = host.checkouts![DOTFILES]!;
    host.rangeHung = true;
    checkout.stacks[0]!.branches[0] = { ...checkout.stacks[0]!.branches[0]!, head: "abc999" };
    const ranges = hostCalls("range").length;
    const toldBefore = tagCount(harness, reviewTag(PATH_KEY));
    const fannedBefore = tagCount(harness, changeTag(PATH_KEY));
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    // Its settles try again in the background, 1, 2 then 4 minutes apart; the next waits 8.
    const timedOut = hostCalls("range").length - ranges;
    expect(timedOut).toBe(4);
    // Nothing moved, so the review's items were never told to read again.
    expect(tagCount(harness, reviewTag(PATH_KEY))).toBe(toldBefore);
    // The new head, then for each timed-out read the checkout marked away and read back: no more.
    expect(tagCount(harness, changeTag(PATH_KEY)) - fannedBefore).toBeLessThanOrEqual(
      1 + 2 * timedOut,
    );
    // The host answers again: the next background try settles the draft, with no Try again.
    host.rangeHung = false;
    host.patches = {
      "src/a.ts":
        "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,2 @@\n-lazy = false\n+lazy = true\n+eager = false\n",
    };
    await vi.advanceTimersByTimeAsync(8 * 60_000);
    const after = await reviewOf(harness, PATH_KEY);
    expect(after.drafts.map((draft: any) => [draft.anchor.line, draft.anchor.head])).toEqual([
      [6, "abc999"],
    ]);
    // Away again on the next commit: the checkout backs off...
    host.rangeHung = true;
    checkout.stacks[0]!.branches[0] = { ...checkout.stacks[0]!.branches[0]!, head: "abcaaa" };
    await vi.advanceTimersByTimeAsync(70_000);
    host.rangeHung = false;
    // ...but a draft the reader writes now settles the others at once.
    await savePathDraft(harness, "d-2", 1, "And here.", "abcaaa");
    await vi.advanceTimersByTimeAsync(1);
    const later = await reviewOf(harness, PATH_KEY);
    expect(later.drafts.map((draft: any) => [draft.id, draft.anchor.head])).toEqual([
      ["d-1", "abcaaa"],
      ["d-2", "abcaaa"],
    ]);
    // Away once more: Try again settles at once, well before the background try.
    host.rangeHung = true;
    checkout.stacks[0]!.branches[0] = { ...checkout.stacks[0]!.branches[0]!, head: "abcbbb" };
    const waves = hostCalls("range").length;
    for (let tick = 0; tick < 70 && hostCalls("range").length === waves; tick++)
      await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(11_000);
    host.rangeHung = false;
    await harness.behavior.callRpc("refreshChange", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1);
    const retried = await reviewOf(harness, PATH_KEY);
    expect(retried.drafts.find((draft: any) => draft.id === "d-1").anchor.head).toBe("abcbbb");
    review();
  });

  test("a thread arriving at a checkout bb has not read yet starts no guide on the path review, then the branch's once the read shows it", async () => {
    vi.useFakeTimers();
    const world = elsewhere();
    const { harness } = await start(world);
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1_000);
    await harness.behavior.callRpc("openGuide", { key: PATH_KEY });
    // Nothing read: the path review shows nothing it could run.
    expect(await guideOf(harness, PATH_KEY)).toMatchObject({
      state: "none",
      problem: { kind: "unavailable", detail: expect.stringContaining(`bb has no read of`) },
    });
    // A new thread has no checkout to start in yet: the send fails, saying why.
    await savePathDraft(harness, "d-1", 1);
    expect(
      await harness.behavior.callRpc("sendBatch", {
        key: PATH_KEY,
        batch: {
          id: "b-1",
          head: "abc123",
          itemIds: [],
          draftIds: ["d-1"],
          destination: "agent",
          target: { kind: "new-thread" },
        },
      }),
    ).toMatchObject({
      state: "failed",
      problem: { kind: "unavailable", detail: expect.stringContaining("bb has no read of") },
    });
    expect(world.spawned ?? []).toEqual([]);
    vi.useRealTimers();
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    await refresh(harness, "thread-d");
    await vi.waitFor(async () => expect((await guideOf(harness, KEY)).state).toBe("running"));
    expect((await guideOf(harness, PATH_KEY)).state).toBe("none");
    expect(spawnedGuides(world)).toMatchObject([{ pluginMetadata: { changeKey: KEY } }]);
    review();
  });
});

describe("who hears a thread arrive at a path review's checkout or leave it", () => {
  test("a first thread arriving at a path review's checkout tells the page's hosts at once, and its Changes once the read ends, though the host hangs", async () => {
    const { world, harness } = await namedOnce();
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1_000);
    const before = tagCounts(harness, ARRIVAL_TAGS);
    const told = () => tagCounts(harness, ARRIVAL_TAGS).map((each, index) => each - before[index]!);
    world.hosts["host-a"]!.hung = true;
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    const pending = refresh(harness, "thread-d");
    await vi.advanceTimersByTimeAsync(100);
    expect(told()).toEqual([1, 1, 0, 0, 0]);
    const hosts = (await harness.behavior.callRpc("checkoutHosts", {})) as any;
    expect(JSON.stringify(hosts)).toContain(DOTFILES);
    // The read gives up at its deadline, and that tells the checkout's Changes.
    await vi.advanceTimersByTimeAsync(WORKSPACE_DEADLINE_MS + 5_000);
    expect(told().slice(2)).toEqual([1, 1, 1]);
    await pending;
    review();
  });
});

/**
 * DOTFILES as a bare repository whose `scott/zsh` is checked out in a linked
 * worktree at the returned path. `leave` stores the runs an earlier version
 * left waiting on it and on two more checkouts of it, on paths that hang.
 */
function bareWithWorktree(world: World) {
  const bare = world.hosts["host-a"]!.checkouts![DOTFILES]!;
  const work = "/worktree-copy";
  world.hosts["host-a"]!.checkouts![work] = {
    ...structuredClone(bare),
    path: work,
    commonDir: DOTFILES,
    github: null,
  };
  Object.assign(bare, { commonDir: DOTFILES, github: null, checkedOut: null, stacks: [] });
  const leave = (store: ReturnType<typeof openStore>) => {
    for (const [n, path] of ["/hung/a", "/hung/b", DOTFILES].entries()) {
      if (n < 2) store.setLocal("host-a", path, store.local("host-a", DOTFILES));
      const key = pathChangeKey({ hostId: "host-a", path, branch: "scott/zsh" });
      expect(store.claimGuide(key, 10 + n, false, null)).toBe(true);
    }
    world.hosts["host-a"]!.hungPaths = ["/hung/a", "/hung/b"];
  };
  return { work, leave };
}

describe("an arrival's read of a path review's checkout, and the moves around it", () => {
  describe("runs an earlier version left on path Changes", () => {
    test("a run a recovery read settled after the scan listed it gets no slot when one frees", async () => {
      const world = elsewhere();
      const { work, leave } = bareWithWorktree(world);
      const other = world.hosts["host-b"]!.workspace;
      const second = structuredClone(other.stacks[0]!.branches[0]!);
      other.stacks.push({
        key: "scott/other",
        branches: [{ ...second, name: "scott/other", head: "abc111" }],
      });
      const { harness, bb, restart, checkout } = await namedOnce(world);
      vi.useRealTimers();
      await refresh(harness, "thread-b");
      const busy = (await checkout("thread-b")).key!;
      const busier = busy.replace(/:[^:]+$/, ":scott/other") as ChangeKey;
      const store = openStore(bb);
      leave(store);
      store.claimGuide(busy, 1, false, null);
      store.claimGuide(busier, 2, false, null);
      vi.useFakeTimers();
      const next = await restart();
      // Both slots go to starts whose spawns are held, then fail.
      const spawns = [deferred<void>(), deferred<void>()];
      const starts: string[] = [];
      next.sdk.stub("threads.spawn", async (args: any) => {
        const key = args.pluginMetadata.changeKey;
        starts.push(key);
        if (key !== busy && key !== busier)
          return makeThreadResponse({ id: "spawned", status: "active" } as never);
        await spawns[key === busy ? 0 : 1]!.promise;
        throw new Error("spawn failed");
      });
      next.runService("guides");
      await vi.advanceTimersByTimeAsync(100);
      expect(starts.toSorted()).toEqual([busy, busier].toSorted());
      const place = async (threadId: string) => {
        world.threads[threadId] = { hostId: "host-a", path: work };
        const placed = refresh(next, threadId);
        await vi.advanceTimersByTimeAsync(100);
        await placed;
      };
      // A scan lists the run to wait for a slot; its thread leaves and its recovery read fails it.
      await place("thread-d");
      await next.behavior.callRpc("openGuide", { key: "gh:acme/api:acme:unrelated" });
      await vi.advanceTimersByTimeAsync(100);
      await emitDeleted(next, "thread-d");
      await vi.advanceTimersByTimeAsync(WORKSPACE_DEADLINE_MS + 1_000);
      expect(next.store.guide(PATH_KEY)?.state).toBe("failed");
      // Another thread arrives with the review closed, and both slots free.
      await place("thread-e");
      spawns[0]!.resolve();
      await vi.advanceTimersByTimeAsync(100);
      spawns[1]!.resolve();
      await vi.advanceTimersByTimeAsync(100);
      expect(starts).not.toContain(PATH_KEY);
      expect(next.store.guide(PATH_KEY)?.state).toBe("failed");
    });

    test("a run left on a path Change whose checkout was read earlier hands over to a run that reads it first", async () => {
      const { world, harness, bb } = await namedOnce();
      vi.useRealTimers();
      world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
      await refresh(harness, "thread-d");
      const { store, claimed } = seedBusyGuides(bb, ["busy-1"]);
      expect(claimed).toEqual(["busy-1"]);
      expect(store.claimGuide(PATH_KEY, Date.now(), false, null)).toBe(true);
      // A commit lands after the last read; then the pump runs, as when a slot frees.
      const checkout = world.hosts["host-a"]!.checkouts![DOTFILES]!;
      checkout.stacks[0]!.branches[0] = { ...checkout.stacks[0]!.branches[0]!, head: "abc999" };
      await emitIdle(harness, "busy-1", "Done.");
      await vi.waitFor(() =>
        expect(world.spawned ?? []).toMatchObject([
          { pluginMetadata: { kind: "guide", changeKey: KEY, revision: "abc999" } },
        ]),
      );
    });
  });
});

describe("guided diff", () => {
  const blob = (tag: string) => tag.repeat(40);
  const file = (path: string, tag: string) => makeChangeFile(path, { blob: blob(tag) });
  const keyOf = (n: number) => `gh:smsunarto/bb-plugins:smsunarto:scott/g${n}`;
  const pushHead = (world: World, head: string, files?: ChangeFile[]) => {
    const host = world.hosts.h1!;
    const next = branch({
      name: "scott/g1",
      head,
      remote: { ref: "origin/scott/g1", name: "scott/g1" },
    });
    host.workspace = {
      ...host.workspace,
      stacks: [{ key: next.name, branches: [next] }],
    };
    if (files !== undefined) host.files = files;
  };

  /** `count` hosts, each with one thread on its own branch `scott/g<n>`, so `count` Changes. */
  function changes(count: number): World {
    const world: World = { ...twoHosts(), hosts: {}, threads: {} };
    for (let n = 1; n <= count; n++) {
      const path = `/srv/h${n}/bb-plugins`;
      const only = branch({
        name: `scott/g${n}`,
        remote: { ref: `origin/scott/g${n}`, name: `scott/g${n}` },
      });
      world.hosts[`h${n}`] = {
        name: `host-${n}`,
        online: true,
        workspace: workspace(path, {
          checkedOut: only.name,
          stacks: [{ key: only.name, branches: [only] }],
        }),
        ghAccounts: [],
        files: [file("src/a.ts", "a"), file("src/b.ts", "b")],
      };
      world.threads[`t${n}`] = { hostId: `h${n}`, path };
    }
    return world;
  }

  async function opened(count: number) {
    const world = changes(count);
    const started = await start(world);
    for (let n = 1; n <= count; n++)
      await started.harness.behavior.callRpc("refreshThread", { threadId: `t${n}` });
    return { world, ...started };
  }

  const write = (
    harness: Harness,
    threadId: string,
    groups: { title: string; files: string[] }[],
  ) =>
    harness.behavior.callAgentTool(
      "source_control_write_guide",
      {
        summary: "Read the client, then its tests.",
        groups: groups.map((group) => ({
          title: group.title,
          intro: `Why ${group.title} matters.`,
          files: group.files.map((path) => ({ path })),
        })),
      },
      { threadId },
    );

  test("a run that stops without a guide fails with what it said; after a restart it fails on the next read, and Try again starts one", async () => {
    const { world, harness, restart } = await opened(2);
    await harness.behavior.callRpc("openGuide", { key: keyOf(1) });
    await harness.behavior.callRpc("openGuide", { key: keyOf(2) });
    await vi.waitFor(() => expect(world.spawned).toHaveLength(2));
    // Idle without writing, while the server runs: its provider was out of quota.
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: world.spawned![0]!.id }),
      lastAssistantText:
        "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 77h56m26s.\n",
    } as never);
    expect(await guideOf(harness, keyOf(1))).toEqual(
      expect.objectContaining({
        state: "failed",
        problem: {
          kind: "failed",
          site: "bb",
          detail:
            "The guide run stopped without a guide. Its last message: “Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 77h56m26s.”",
        },
      }),
    );

    // The server restarts while the second runs, and the run stops meanwhile.
    world.idle = [world.spawned![1]!.id];
    world.outputs = { [world.spawned![1]!.id]: "I could not run git here." };
    const after = await restart();
    await vi.waitFor(async () =>
      expect(await guideOf(after, keyOf(2))).toMatchObject({
        state: "failed",
        phase: "failed",
        problem: {
          kind: "failed",
          detail:
            "The guide run stopped without a guide. Its last message: “I could not run git here.”",
        },
      }),
    );
    expect(world.spawned).toHaveLength(2);
    // Opening again does not retry; Try again does, once.
    await after.behavior.callRpc("openGuide", { key: keyOf(2) });
    expect(world.spawned).toHaveLength(2);
    await Promise.all([
      after.behavior.callRpc("rewriteGuide", { key: keyOf(2) }),
      after.behavior.callRpc("rewriteGuide", { key: keyOf(2) }),
    ]);
    await vi.waitFor(() => expect(world.spawned).toHaveLength(3));
    expect(await guideOf(after, keyOf(2))).toMatchObject({ phase: "writing", problem: null });
  });

  test("a run whose turn fails says the error; one that says nothing never blames the checkout", async () => {
    const { world, harness } = await opened(2);
    await harness.behavior.callRpc("openGuide", { key: keyOf(1) });
    await harness.behavior.callRpc("openGuide", { key: keyOf(2) });
    await vi.waitFor(() => expect(world.spawned).toHaveLength(2));
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: world.spawned![0]!.id }),
      error: "Antigravity: model overloaded",
    } as never);
    expect((await guideOf(harness, keyOf(1))).problem).toEqual({
      kind: "failed",
      site: "bb",
      detail: "The guide run failed: Antigravity: model overloaded",
    });
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: world.spawned![1]!.id }),
      lastAssistantText: null,
    } as never);
    expect((await guideOf(harness, keyOf(2))).problem).toEqual({
      kind: "failed",
      site: "bb",
      detail: "The guide run stopped without writing a guide or saying why.",
    });
  });

  test("only guide runs get the guide tool; it refuses other threads and unknown paths, and a second call replaces the first", async () => {
    const { world, harness } = await opened(1);
    const tools = async (pluginMetadata: Record<string, string>) =>
      (
        await harness.behavior.resolveAgentConfiguration(
          makePluginAgentConfigurationContext({ pluginMetadata }),
        )
      ).tools.map((tool) => tool.name);
    expect(await tools({ kind: "guide", changeKey: keyOf(1) })).toEqual([
      "source_control_write_guide",
      "source_control_reply",
    ]);
    expect(await tools({ kind: "review", changeKey: keyOf(1) })).not.toContain(
      "source_control_write_guide",
    );
    // An author thread, once code-review is gone, also watches and lands its pull requests.
    expect(await tools({})).toEqual([
      "source_control_share_change",
      "source_control_worktree_base",
      "source_control_reply",
      "source_control_watch_pr",
      "source_control_share_landed",
    ]);
    await expect(write(harness, "t1", [{ title: "All", files: ["src/a.ts"] }])).rejects.toThrow(
      /not a Source Control guide run/,
    );

    await harness.behavior.callRpc("openGuide", { key: keyOf(1) });
    await vi.waitFor(() => expect(world.spawned).toHaveLength(1));
    const run = world.spawned![0]!.id;
    await expect(
      write(harness, run, [{ title: "All", files: ["src/a.ts", "src/nope.ts"] }]),
    ).rejects.toThrow(/not in the change: src\/nope\.ts/);
    expect(await guideOf(harness, keyOf(1))).toMatchObject({ state: "running", guide: null });

    await write(harness, run, [{ title: "Everything", files: ["src/b.ts", "src/a.ts"] }]);
    await write(harness, run, [
      { title: "Client", files: ["src/a.ts"] },
      { title: "Host", files: ["src/b.ts"] },
    ]);
    const view = await guideOf(harness, keyOf(1));
    expect(view).toMatchObject({ state: "done", phase: "done", revision: "c0ffee" });
    expect(view.guide!.groups.map((group) => [group.title, group.files])).toEqual([
      ["Client", [{ path: "src/a.ts", blob: blob("a"), note: null }]],
      ["Host", [{ path: "src/b.ts", blob: blob("b"), note: null }]],
    ]);
  });

  describe("slots", () => {
    test("a Change no run can start for says why and holds no slot", async () => {
      const world = changes(1);
      world.pullRequests["fix/retry"] = [INBOX_PR];
      world.rest = {
        "repos/acme/api/pulls/77/files?per_page=100": [
          [
            {
              filename: "src/retry.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              sha: blob("e"),
            },
          ],
        ],
      };
      const { harness } = await start(world);
      await harness.behavior.callRpc("refreshThread", { threadId: "t1" });
      const forgeOnly = "gh:acme/api:acme:fix/retry";
      const stop = harness.behavior.experimental_watchRpc("changeDetail", { key: forgeOnly });
      await vi.waitFor(async () =>
        expect(
          (
            (await harness.behavior.callRpc("changeDetail", { keys: [forgeOnly] })) as Record<
              string,
              { state: string }
            >
          )[forgeOnly],
        ).toMatchObject({ state: "change" }),
      );
      stop();
      await harness.behavior.callRpc("openGuide", { key: forgeOnly });
      await harness.behavior.callRpc("openGuide", { key: keyOf(1) });
      await vi.waitFor(async () =>
        expect(await guideOf(harness, forgeOnly)).toMatchObject({
          state: "failed",
          problem: { kind: "unavailable", detail: "Add acme/api as a bb project first." },
        }),
      );
      await vi.waitFor(() => expect(world.spawned).toHaveLength(1));
      // Viewed marks need no run and no checkout.
      await harness.behavior.callRpc("setViewed", {
        key: forgeOnly,
        path: "src/retry.ts",
        blob: blob("e"),
        viewed: true,
      });
      expect((await guideOf(harness, forgeOnly)).viewed).toEqual([
        { path: "src/retry.ts", blob: blob("e") },
      ]);
    });
  });

  test("a new head starts no run: unchanged files keep their group and viewed mark, changed ones regroup", async () => {
    const { world, harness } = await opened(1);
    const key = keyOf(1);
    await harness.behavior.callRpc("openGuide", { key });
    await vi.waitFor(() => expect(world.spawned).toHaveLength(1));
    await write(harness, world.spawned![0]!.id, [
      { title: "Client", files: ["src/a.ts"] },
      { title: "Host", files: ["src/b.ts"] },
    ]);
    for (const tag of ["a", "b"]) {
      const path = `src/${tag}.ts`;
      await harness.behavior.callRpc("setViewed", { key, path, blob: blob(tag), viewed: true });
      // Convergent: a retry changes nothing.
      await harness.behavior.callRpc("setViewed", { key, path, blob: blob(tag), viewed: true });
    }
    expect((await guideOf(harness, key)).viewed).toHaveLength(2);

    // A commit changes a.ts and adds c.ts.
    pushHead(world, "d00d1e", [
      file("src/a.ts", "c"),
      file("src/b.ts", "b"),
      file("src/c.ts", "d"),
    ]);
    await refresh(harness, "t1");
    const detail = await detailOf<{ revision: ReviewRevision }>(harness, key);
    expect(detail.revision.head).toBe("d00d1e");
    await harness.behavior.callRpc("openGuide", { key });
    expect(world.spawned).toHaveLength(1);

    const listed = (await harness.behavior.callRpc("changeFiles", {
      key,
      revision: detail.revision,
    })) as { ok: true; files: ChangeFile[] };
    const view = await guideOf(harness, key);
    const resolved = resolveGuide(view.guide, listed.files, detail.revision.head);
    expect(resolved.source).toBe("carried");
    expect(resolved.groups.map((group) => [group.title, group.files.map((f) => f.path)])).toEqual([
      ["Host", ["src/b.ts"]],
      ["Changed since the guide", ["src/a.ts", "src/c.ts"]],
    ]);
    expect([...viewedAtHead(listed.files, view.viewed)]).toEqual(["src/b.ts"]);
  });
});

describe("ask agent", () => {
  const KEY = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";
  type Harness = Awaited<ReturnType<typeof start>>["harness"];
  const askOf = async (harness: Harness, key: string) =>
    ((await harness.behavior.callRpc("askForChange", { keys: [key] })) as Record<string, any>)[key]!
      .threadId as string | null;

  /** One thread on `scott/route-gh`, read once: the Change's owning thread. */
  async function owned() {
    const world = twoHosts();
    delete world.threads["thread-b"];
    const started = await start(world);
    await started.harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    return { world, ...started };
  }

  test("reopening reuses the Ask thread, from a line too, after a restart; Open as full thread unhides it", async () => {
    const { world, harness, restart } = await owned();
    await harness.behavior.callRpc("ask", { key: KEY, text: "First?" });
    const after = await restart();
    // Another client, or the same page after a restart, finds the stored thread.
    expect(await askOf(after, KEY)).toBe("ask-1");
    expect(
      await after.behavior.callRpc("ask", {
        key: KEY,
        text: "Why optional?",
        path: "src/host/client.ts",
        line: 42,
      }),
    ).toEqual({ ok: true, threadId: "ask-1" });
    expect(world.forked).toHaveLength(1);
    expect(world.messages?.["ask-1"]).toEqual(["About `src/host/client.ts:42`:\n\nWhy optional?"]);

    expect(await after.behavior.callRpc("openAskAsThread", { key: KEY })).toEqual({
      ok: true,
      threadId: "ask-1",
    });
    expect(world.updated).toEqual([{ threadId: "ask-1", visibility: "visible" }]);
  });

  test("a pull request with no checkout gets a hidden thread in a new worktree of its project", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    world.pullRequests["fix/retry"] = [INBOX_PR];
    world.rest = { "repos/acme/api/pulls/77/files?per_page=100": [[]] };
    world.projects = [
      {
        id: "proj-acme",
        gitRemoteUrl: "https://github.com/acme/api.git",
        sources: [{ hostId: "host-b", isDefault: true }],
      },
    ];
    const { harness } = await start(world);
    const key = "gh:acme/api:acme:fix/retry";
    const stop = harness.behavior.experimental_watchRpc("changeDetail", { key });
    await vi.advanceTimersByTimeAsync(1_000);
    const asked = harness.behavior.callRpc("ask", { key, text: "What does it retry?" });
    await vi.advanceTimersByTimeAsync(10);
    expect(await asked).toMatchObject({ ok: true });
    stop();
    expect(world.forked ?? []).toEqual([]);
    expect(world.spawned![0]).toMatchObject({
      projectId: "proj-acme",
      visibility: "hidden",
      environment: { type: "host", hostId: "host-b", workspace: { type: "managed-worktree" } },
    });
    const [seed] = (world.spawned![0] as unknown as { input: { text: string }[] }).input;
    expect(seed!.text).toContain("Pull request: #77");
  });

  test("Ask agent to fix on a checkout without git starts a visible thread on that host with the install prompt", async () => {
    const world = twoHosts();
    world.hosts["host-b"]!.failure = {
      code: "git-missing",
      message: "git: command not found",
    };
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-b" });
    expect(await harness.behavior.callRpc("askToFix", { threadId: "thread-a" })).toEqual({
      ok: false,
      message: "No tool is missing from this checkout.",
    });
    expect(await harness.behavior.callRpc("askToFix", { threadId: "thread-b" })).toMatchObject({
      ok: true,
    });
    expect(world.spawned).toHaveLength(1);
    const run = world.spawned![0]!;
    expect(run).toMatchObject({
      visibility: "visible",
      environment: { type: "reuse", environmentId: "env-thread-b" },
      pluginMetadata: { kind: "install", tool: "git", hostId: "host-b" },
    });
    expect(run.prompt).toContain("`git` is not installed here");
    expect(run.prompt).toContain("git: command not found");
    expect(run.prompt).toContain("/home/scott/bb-plugins");
  });
});

/** The checkouts and branches the server had the host point at their own names before an agent published. */
function tracked(calls: readonly { input: unknown }[]): { path: string; branch: string }[] {
  return calls.flatMap(({ input }) => {
    const { path, action, expected } = input as {
      path: string;
      action: { kind: string; branch: string };
      expected: { head: string | null };
    };
    if (action.kind !== "track") return [];
    // Config only: no head is pinned.
    expect(expected.head).toBeNull();
    return [{ path, branch: action.branch }];
  });
}

describe("create PR", () => {
  test("Create PR starts one visible child with the checkout's own prompt, pinned to the head seen", async () => {
    const world = twoHosts();
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-b" });
    const head = branch().head!;

    expect(
      await harness.behavior.callRpc("createPullRequest", {
        threadId: "thread-a",
        branch: "scott/route-gh",
        head: "0ld0ld",
      }),
    ).toEqual({
      ok: false,
      message: "The branch changed since you looked. Review it and try again.",
    });
    expect(world.spawned ?? []).toHaveLength(0);

    const git = await harness.behavior.callRpc("createPullRequest", {
      threadId: "thread-a",
      branch: "scott/route-gh",
      head,
    });
    expect(git).toMatchObject({ ok: true });
    expect(world.spawned).toHaveLength(1);
    expect(world.spawned![0]).toMatchObject({
      visibility: "visible",
      parentThreadId: "thread-a",
      title: "Create PR for scott/route-gh",
      environment: { type: "reuse", environmentId: "env-thread-a" },
    });
    expect(world.spawned![0]!.prompt).toContain(
      "git push -- <remote> <source-ref>:<destination-ref>",
    );
    expect(world.spawned![0]!.prompt).toContain(
      "git config --get 'branch.scott/route-gh.pushRemote'",
    );

    // While it runs, asking again returns the same child.
    expect(
      await harness.behavior.callRpc("createPullRequest", {
        threadId: "thread-a",
        branch: "scott/route-gh",
        head,
      }),
    ).toEqual(git);
    expect(world.spawned).toHaveLength(1);
    expect(await harness.behavior.callRpc("publishRequests", { threadId: "thread-a" })).toEqual({
      requests: [
        {
          branch: "scott/route-gh",
          threadId: (git as { threadId: string }).threadId,
          running: true,
        },
      ],
    });
  });

  test("Create PR first has the host point the branch at its own name, and a refusal starts nothing (BBP-198)", async () => {
    const world = twoHosts();
    const { harness, hostCalls } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    const input = { threadId: "thread-a", branch: "scott/route-gh", head: branch().head! };
    const refusal = "scott/route-gh is no longer in this checkout.";
    world.hosts["host-a"]!.action = { status: "conflict", detail: refusal };
    expect(await harness.behavior.callRpc("createPullRequest", input)).toEqual({
      ok: false,
      message: refusal,
    });
    expect(world.spawned ?? []).toHaveLength(0);
    world.hosts["host-a"]!.action = { status: "done" };
    expect(await harness.behavior.callRpc("createPullRequest", input)).toMatchObject({ ok: true });
    expect(world.spawned).toHaveLength(1);
    expect(tracked(hostCalls("vcsAction"))).toContainEqual({
      path: "/Users/scott/bb-plugins",
      branch: "scott/route-gh",
    });
  });

  test("a stopped child no longer counts, so Create PR starts a new one", async () => {
    const world = twoHosts();
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    const input = { threadId: "thread-a", branch: "scott/route-gh", head: branch().head! };
    await harness.behavior.callRpc("createPullRequest", input);
    world.idle = [world.spawned![0]!.id];
    expect(
      await harness.behavior.callRpc("publishRequests", { threadId: "thread-a" }),
    ).toMatchObject({
      requests: [{ running: false }],
    });
    await harness.behavior.callRpc("createPullRequest", input);
    expect(world.spawned).toHaveLength(2);
  });
});

describe("pull request links", () => {
  test("a cold thread-routed miss leaves unrelated checkout hosts alone", async () => {
    const world = twoHosts();
    world.serverAccounts = [];
    world.hosts["host-a"]!.ghAccounts = ["smsunarto"];
    world.hosts["host-a"]!.forgeLive = true;
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-b" });
    world.hostForge = [];
    const key = "pr:acme/web#8";
    const result = await harness.behavior.callRpc("legacyChange", {
      keys: [key],
      threadId: "thread-b",
    });
    expect(result).toMatchObject({ [key]: { key: null, problem: expect.any(String) } });
    expect(world.hostForge).not.toContain("host-a:prHead");
  });

  test("a cold read of a linked pull request asks the clicking thread's host first", async () => {
    const world = twoHosts();
    world.serverAccounts = [];
    for (const id of ["host-a", "host-b"]) {
      world.hosts[id]!.ghAccounts = ["smsunarto"];
      world.hosts[id]!.forgeLive = true;
    }
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-b" });
    // A repository no account has read yet, so no remembered account answers first.
    const firstHost = async (key: string, threadId?: string) => {
      world.hostForge = [];
      await harness.behavior.callRpc("legacyChange", { keys: [key], threadId });
      return world.hostForge.find((each) => each.endsWith(":prHead"));
    };
    expect(await firstHost("pr:acme/api#7")).toBe("host-a:prHead");
    expect(await firstHost("pr:acme/web#8", "thread-b")).toBe("host-b:prHead");
    expect(world.hostForge?.filter((each) => each.endsWith(":prHead"))).toEqual(["host-b:prHead"]);
  });
});

test("validating the link from B stays within B", async () => {
  const world = twoHosts();
  world.serverAccounts = [];
  world.hosts["host-a"]!.ghAccounts = ["smsunarto"];
  world.hosts["host-a"]!.forgeLive = true;
  world.pullRequests["scott/route-gh"] = [PR];
  const { harness } = await start(world);
  await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
  await harness.behavior.callRpc("refreshThread", { threadId: "thread-b" });
  const lookup = "pr:smsunarto/bb-plugins#482";
  await harness.behavior.callRpc("legacyChange", { keys: [lookup], threadId: "thread-a" });
  const result = await harness.behavior.callRpc("legacyChange", {
    keys: [lookup],
    threadId: "thread-b",
  });
  const key = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";
  expect(result).toMatchObject({ [lookup]: { key, problem: null } });
  world.hostForge = [];
  const validate = (threadId: string) =>
    harness.behavior.callRpc("changeDetail", { keys: [key], prNumber: 482, threadId });
  const [onA, onB] = await Promise.all([validate("thread-a"), validate("thread-b")]);
  expect(onA).toMatchObject({ [key]: { state: "change", row: { number: 482 } } });
  expect(onB).toMatchObject({ [key]: { state: "missing", problem: { kind: "no-site" } } });
  expect(world.hostForge.filter((entry) => entry === "host-a:pr")).toHaveLength(1);
  expect(await validate("thread-b")).toEqual(onB);
  expect(world.hostForge.filter((entry) => entry === "host-a:pr")).toHaveLength(1);
});

test("late evidence of ambiguity retires an inferred fork", async () => {
  const { world, harness, restart, invalidations } = await startForkAmbiguity();
  expect(await statusOf(harness, "thread-c")).toMatchObject({ pullRequest: { number: 482 } });
  const told = invalidations().length;
  await refresh(harness, "thread-b");
  expect(invalidations().slice(told)).toContain("thread:thread-c");
  expect(await statusOf(harness, "thread-c")).toEqual({ state: "none" });
  expect(await statusOf(harness, "thread-b")).toMatchObject({ line: "Pushed, no pull request" });
  world.threads["thread-a"]!.removed = true;
  await refresh(harness, "thread-a");

  const next = await restart();
  expect(await statusOf(next, "thread-c")).toEqual({ state: "none" });
  await refresh(next, "thread-c");
  expect(await statusOf(next, "thread-c")).toEqual({ state: "none" });
  expect(await statusOf(next, "thread-a")).toMatchObject({
    source: "remembered",
    pullRequest: { number: 482 },
  });
});

test("transient project lookup preserves inferred PR", async () => {
  const { world, harness, restart } = await startForkAmbiguity();
  expect(await statusOf(harness, "thread-c")).toMatchObject({ pullRequest: { number: 482 } });
  const next = await restart();
  world.failProjectLookup = true;
  await refresh(next, "thread-c");
  expect(await statusOf(next, "thread-c")).toMatchObject({ pullRequest: { number: 482 } });

  // A positive read with no PR still identifies Alice as the branch's only known owner.
  world.pullRequests["scott/route-gh"] = [];
  await refresh(next, "thread-a", "thread-c");
  expect(await statusOf(next, "thread-c")).toMatchObject({ source: "remembered" });
  await refresh(next, "thread-b");
  expect(await statusOf(next, "thread-c")).toEqual({ state: "none" });
});

test("a newer failure stays with the host that made the request", async () => {
  const world = twoHosts();
  const key = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";
  world.pullRequests["scott/route-gh"] = [PR];
  const { harness, restart } = await start(world);
  await refresh(harness, "thread-b");
  world.threads["thread-b"]!.removed = true;
  world.serverAccounts = [];
  world.hosts["host-a"]!.ghAccounts = ["smsunarto"];
  world.hosts["host-a"]!.forgeLive = true;
  const next = await restart();
  const pending = deferred();
  const blocked = deferred();
  world.delayResponse = () => {
    pending.resolve();
    return blocked.promise;
  };
  const onA = next.behavior.callRpc("changeDetail", {
    keys: [key],
    prNumber: 482,
    threadId: "thread-a",
  });
  await pending.promise;
  try {
    await refresh(next, "thread-b");
  } finally {
    blocked.resolve();
  }
  expect(await onA).toMatchObject({ [key]: { row: { number: 482 }, problem: null } });
  expect(await detailOf(next, key)).toMatchObject({ row: { number: 482 }, problem: null });
  expect(await next.behavior.callRpc("checksForChange", { keys: [key] })).toMatchObject({
    [key]: { problem: null },
  });
  expect(await statusOf(next, "thread-b")).toMatchObject({
    pullRequest: { number: 482 },
    forge: { state: "failed" },
  });
});

test("Ship all refuses a branch no listed checkout has, and ships a pull request with none (BBP-198)", async () => {
  const world = twoHosts();
  delete world.threads["thread-b"];
  world.pullRequests["scott/elsewhere"] = [
    {
      ...PR,
      number: 501,
      headRefName: "scott/elsewhere",
      url: "https://github.com/smsunarto/bb-plugins/pull/501",
    },
  ];
  world.events = {
    "thread-a": [
      publication(1, "gh pr create", "https://github.com/smsunarto/bb-plugins/pull/501"),
    ],
  };
  const { harness } = await start(world);
  await refresh(harness, "thread-a");
  const pr = "gh:smsunarto/bb-plugins:smsunarto:scott/elsewhere";
  await detailOf(harness, pr, { prNumber: 501 });
  const orphan = "local:host-b:/gone/.git:scott/orphan";
  expect(
    await harness.behavior.callRpc("shipGroup", {
      threadId: "thread-a",
      changes: [
        { key: pr, revision: null },
        { key: orphan, revision: null },
      ],
    }),
  ).toMatchObject({
    ok: false,
    message: expect.stringContaining("no checkout of this thread's has this branch"),
  });
  expect(world.messages?.["thread-a"] ?? []).toHaveLength(0);
  expect(
    await harness.behavior.callRpc("shipGroup", {
      threadId: "thread-a",
      changes: [
        { key: pr, revision: null },
        { key: "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh", revision: null },
      ],
    }),
  ).toEqual({ ok: true });
  expect(world.messages!["thread-a"]![0]).toContain("only to the remote branch of its own name");
});

describe("a thread whose checkout is on a leftover GitButler branch", () => {
  const PATH = "/Users/scott/bb-plugins";
  const REASON = "This checkout is on an old GitButler branch.";
  const NONE = { state: "none", reason: REASON };
  const leave = (host: Host): void => {
    const name = "gitbutler/workspace";
    host.workspace = workspace(PATH, {
      checkedOut: name,
      uncommitted: [{ path: "q11.sql", kind: "added" }],
      stacks: [{ key: name, branches: [branch({ name })] }],
    });
  };
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  /** The answer to `asked`, letting the fake clock run until it comes. */
  const answer = async <T>(asked: Promise<T>): Promise<T> => {
    const state = { open: true };
    const done = asked.finally(() => (state.open = false));
    done.catch(() => undefined);
    while (state.open) await wait(5);
    return done;
  };

  /** thread-a read its branch, with a pull request, before the checkout was left on GitButler's. */
  async function left() {
    vi.useFakeTimers();
    const world = twoHosts();
    const host = world.hosts["host-a"]!;
    world.pullRequests["scott/route-gh"] = [PR];
    const started = await start(world);
    await answer(refresh(started.harness, "thread-a"));
    leave(host);
    await answer(refresh(started.harness, "thread-a"));
    expect(await started.read("thread-a")).toEqual(NONE);
    return { world, host, ...started };
  }

  const surfaces = async (instance: Harness) => ({
    thread: (
      (await instance.behavior.callRpc("changeForThread", { keys: ["thread-a"] })) as Record<
        string,
        ThreadChange
      >
    )["thread-a"],
    rows: (await hostRowsOf(instance, "host-a")).read?.rows ?? [],
    hosts: (
      (await instance.behavior.callRpc("pageSources", {})) as { hosts: { hostId: string }[] }
    ).hosts.map((each) => each.hostId),
  });
  const NOTHING = { thread: NONE, rows: [], hosts: [] };

  test("its old branch stays off every surface while each look is on its way, and a look that finds nothing new tells no one", async () => {
    const { host, harness, hostCalls, invalidations } = await left();
    host.delayMs = 300;
    const stops = [
      harness.behavior.experimental_watchRpc("changeForThread", { key: "thread-a" }),
      openList(harness).stop,
    ];
    await wait(1_000);
    const reads = hostCalls("workspace").length;
    const told = invalidations().length;
    for (let at = 0; at < 45_000; at += 1_000) {
      expect(await answer(surfaces(harness))).toEqual(NOTHING);
      await wait(1_000);
    }
    expect(hostCalls("workspace").length - reads).toBeGreaterThanOrEqual(2);
    const about = new Set([PAGE_SOURCES_TAG, hostTag("host-a"), "thread:thread-a"]);
    expect(
      invalidations()
        .slice(told)
        .filter((tag) => about.has(tag)),
    ).toEqual([]);
    for (const stop of stops) stop();
  });

  test("a card for other work on its machine still shows, opens and ships; only its own says why it can't", async () => {
    const world = elsewhere();
    const zsh = world.hosts["host-a"]!.checkouts![DOTFILES]!;
    zsh.target = { ref: "origin/main", head: "def4567", behind: 0, base: null, lastFetched: null };
    leave(world.hosts["host-a"]!);
    const key = at(DOTFILES, "scott/zsh");
    const { harness, read, stop } = await shown(world, key);
    await answer(refresh(harness, "thread-a"));
    await wait(1_000);
    expect(await read()).toMatchObject({ row: { state: "checkout", branch: "scott/zsh" } });
    expect(await detailOf(harness, PATH_KEY)).toMatchObject({ state: "change" });
    const own = (await harness.behavior.callRpc("workAtCheckout", {
      keys: [at(null, "scott/route-gh")],
    })) as Record<string, { row: ThreadChange }>;
    expect(own[at(null, "scott/route-gh")]!.row).toEqual(NONE);
    expect(
      await answer(
        harness.behavior.callRpc("shipThread", {
          threadId: "thread-a",
          at: key,
          mode: "ship-to-main",
          expected: { hostId: "host-a", path: DOTFILES, branch: "scott/zsh", head: "abc123" },
        }),
      ),
    ).toEqual({ ok: true });
    stop();
  });

  test("the pull request it opened earlier follows GitHub, and a second look at the sidebar reads no checkout", async () => {
    const { world, harness, hostCalls } = await left();
    const look = async () => {
      const stop = harness.behavior.experimental_watchRpc("statusForThread", { key: "thread-a" });
      await wait(1_000);
      stop();
      return statusOf(harness, "thread-a");
    };
    expect(await look()).toMatchObject({ pullRequest: { number: 482, state: "draft" } });
    const reads = hostCalls("workspace").length;
    world.pullRequests["scott/route-gh"] = [{ ...PR, state: "MERGED" }];
    await wait(2 * 60_000);
    await look();
    expect(await statusOf(harness, "thread-a")).toMatchObject({
      pullRequest: { number: 482, state: "merged" },
    });
    expect(hostCalls("workspace")).toHaveLength(reads);
    // Past the sidebar's five minutes the checkout is looked at again, once.
    await wait(5 * 60_000);
    await look();
    await look();
    expect(hostCalls("workspace")).toHaveLength(reads + 1);
  });

  test.each([["on a leftover GitButler branch", leave, REASON]] as const)(
    "a checkout %s is neither written nor read for its files or history: its machine is not asked",
    async (_, turn, detail) => {
      const world = twoHosts();
      const { harness, read, hostCalls } = await start(world);
      const threadId = "thread-a";
      const call = (method: "vcsAction" | "patches" | "baseHistory") =>
        harness.behavior.callRpc(
          method,
          {
            vcsAction: {
              threadId,
              action: { kind: "pull", accepted: null },
              expected: { head: null, target: "aaa111" },
            },
            patches: { threadId, source: { kind: "uncommitted" } },
            baseHistory: { threadId, from: "aaa1111", limit: 5 },
          }[method],
        );
      const asked = () =>
        (["vcsAction", "patches", "baseHistory"] as const).map((each) => hostCalls(each).length);
      await refresh(harness, threadId);
      // On its branch the machine is asked, so the counts below mean something.
      await call("vcsAction");
      await call("patches");
      await call("baseHistory");
      expect(asked()).toEqual([1, 1, 1]);

      turn(world.hosts["host-a"]!);
      await refresh(harness, threadId);
      expect(await read(threadId)).toEqual({ state: "none", reason: detail });
      const problem = { kind: "unavailable", detail };
      expect(await call("vcsAction")).toEqual({ status: "failed", problem });
      expect(await call("patches")).toEqual({ ok: false, problem });
      expect(await call("baseHistory")).toEqual({ ok: false, problem });
      expect(asked()).toEqual([1, 1, 1]);
    },
  );

  test("shipping, opening a pull request, installing a tool and closing its pull request are refused on it", async () => {
    const { world, harness } = await left();
    const threadId = "thread-a";
    const expected = { number: 482, head: "c0ffee" };
    const refused = await answer(
      Promise.all([
        harness.behavior.callRpc("shipThread", {
          threadId,
          mode: "ship-to-main",
          expected: { ...routeTarget, branch: "gitbutler/workspace" },
        }),
        harness.behavior.callRpc("createPullRequest", {
          threadId,
          branch: "gitbutler/workspace",
          head: "c0ffee",
        }),
        harness.behavior.callRpc("askToFix", { threadId }),
        harness.behavior.callRpc("forgeAction", { threadId, action: { kind: "close" }, expected }),
      ]),
    );
    expect(refused).toMatchObject([
      { ok: false, message: REASON },
      { ok: false, message: "This checkout is on an old GitButler branch." },
      { ok: false, message: REASON },
      { status: "failed", problem: { kind: "unavailable" } },
    ]);
    expect(world.writes ?? []).toEqual([]);
  });
});

test("a worktree follows the remote default, the unpublished local parent, or the user's exact ref", async () => {
  const world = twoHosts();
  const workspace = world.hosts["host-a"]!.workspace;
  workspace.target!.ref = "origin/trunk";
  const { harness } = await start(world);
  const choose = (work: string, base?: string) =>
    harness.behavior.callAgentTool(
      "source_control_worktree_base",
      { work, base },
      { threadId: "thread-a" },
    );
  expect(await choose("independent")).toBe('{"kind":"default","ref":"origin/trunk"}');
  expect(await choose("dependent")).toBe('{"kind":"named","name":"refs/heads/scott/route-gh"}');
  expect(await choose("dependent", "origin/release")).toBe(
    '{"kind":"named","name":"origin/release"}',
  );
  workspace.target = null;
  expect(await choose("independent")).toBe('{"kind":"default","ref":null}');
});

function publication(seq: number, command: string, aggregatedOutput: string) {
  return {
    seq,
    createdAt: seq,
    type: "item/completed",
    data: {
      item: { type: "commandExecution", status: "completed", command, aggregatedOutput },
    },
  };
}

test("a stack keeps the PRs created and pushed, excludes review and only accepts explicit takeover", async () => {
  const world = twoHosts();
  const url = (number: number) => "https://github.com/smsunarto/bb-plugins/pull/" + number;
  world.pullRequests["scott/route-gh"] = [PR];
  world.pullRequests["scott/second"] = [
    { ...PR, number: 483, url: url(483), headRefOid: "beef011" },
  ];
  world.pullRequests["review"] = [{ ...PR, number: 484, url: url(484) }];
  world.events = {
    "thread-a": [
      publication(1, "gh pr create", PR.url),
      publication(
        2,
        "git push origin scott/second",
        "To github.com:smsunarto/bb-plugins.git\n   aaaaaaa..beef011  scott/second -> scott/second",
      ),
      publication(3, "gh pr review 484 --comment", url(484)),
    ],
  };
  const { harness, hostCalls } = await start(world);
  const threadId = "thread-a";
  const share = (input: object) =>
    harness.behavior.callAgentTool("source_control_share_change", input, { threadId });
  const first = { pullRequest: PR.url };
  const second = { pullRequest: url(483) };
  const reviewed = { pullRequest: url(484) };
  await expect(share({ targets: [reviewed] })).rejects.toThrow(/no write/);
  const recovered = await share({ owned: true });
  const card = await share({ targets: [first, second] });
  expect(recovered).toEqual(card);
  expect(decodeURIComponent(String(card))).toContain(
    '[["gh:smsunarto/bb-plugins:smsunarto:scott/route-gh",null],["gh:smsunarto/bb-plugins:smsunarto:scott/second",null]]',
  );
  expect(await share({ owned: true })).toEqual(card);
  const reviewKey = "gh:smsunarto/bb-plugins:smsunarto:review";
  await detailOf(harness, reviewKey, { prNumber: 484 });
  expect(
    await harness.behavior.callRpc("shipGroup", {
      threadId,
      changes: [{ key: reviewKey, revision: null }],
    }),
  ).toMatchObject({ ok: false, message: expect.stringContaining("no write") });
  expect(tracked(hostCalls("vcsAction"))).toEqual([]);
  await expect(
    harness.behavior.callAgentTool(
      "source_control_share_landed",
      { pullRequests: [url(484)] },
      { threadId },
    ),
  ).rejects.toThrow(/no write/);
  await share({ targets: [{ ...reviewed, takeOver: true }] });
  expect(decodeURIComponent(String(await share({ owned: true })))).toContain(":review");
});

test("author handoff accepts a PR opened on the web and keeps it after the checkout moves", async () => {
  const world = twoHosts();
  world.pullRequests["scott/route-gh"] = [PR];
  const { harness } = await start(world);
  const share = (input: object) =>
    harness.behavior.callAgentTool("source_control_share_change", input, { threadId: "thread-a" });
  expect(decodeURIComponent(String(await share({})))).toContain(":scott/route-gh");
  expect(
    decodeURIComponent(String(await share({ targets: [{ branch: branch().name }] }))),
  ).toContain(":scott/route-gh");
  const other = branch({ name: "scott/other" });
  world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", {
    checkedOut: other.name,
    stacks: [{ key: other.name, branches: [other] }],
  });
  expect(decodeURIComponent(String(await share({ owned: true })))).toContain(":scott/route-gh");
});
