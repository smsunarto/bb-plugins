import { afterEach, describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import {
  createFakePluginHost,
  makeHostResponse,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { deferred, makeBranch, makeChangeFile, makeWorkspace } from "../../test/builders.ts";
import type {
  Branch,
  PullRequest,
  ThreadChange,
  VcsResult,
  WorkspaceValue,
} from "../core/change.ts";
import { resolveGuide, viewedAtHead, type GuideView } from "../core/guide.ts";
import type { ChangeFile, HostRows, ReviewRevision } from "../core/review.ts";
import { WORKSPACE_DEADLINE_MS } from "./host-calls.ts";
import { readPullRequest, type Exec } from "../forge/github.ts";
import { runReviewRead } from "../forge/review.ts";
import { reviewAnswerSchema, reviewReadSchema } from "../contract/host.ts";
import { createSourceControl } from "./server.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { groupDirective } from "../core/directive.ts";
import {
  changeKeySchema,
  changeTag,
  guideTag,
  hostTag,
  PAGE_SOURCES_TAG,
  reviewTag,
  type ChangeKey,
} from "../core/ids.ts";
import { PATH_READ_MS } from "./path-changes.ts";
import { SETTLE_BACKOFF_MAX_MS } from "./settle-gates.ts";
import { openStore } from "./store.ts";
import { RETRY_MS } from "./review.ts";
import {
  changeThreadsTag,
  checkoutThreadsTag,
  checkoutWorkKey,
  checkoutWorkTag,
  parsePathChangeKey,
  pathChangeKey,
} from "../core/checkout-work.ts";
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

describe("identity", () => {
  test("one branch on two hosts is one Change, before and after its pull request exists", async () => {
    const world = twoHosts();
    const { harness, checkout } = await start(world);

    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-b" });
    const [a1, b1] = [await checkout("thread-a"), await checkout("thread-b")];
    expect(a1.key).toBe("gh:smsunarto/bb-plugins:smsunarto:scott/route-gh");
    expect(b1.key).toBe(a1.key);
    expect(a1.forge.read?.value).toBeNull();

    world.pullRequests["scott/route-gh"] = [PR];
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-b" });
    const [a2, b2] = [await checkout("thread-a"), await checkout("thread-b")];
    expect(a2.key).toBe(a1.key);
    // The pull request read for B is the same Change's, so A shows it without reading again.
    const pr = a2.forge.read?.value as PullRequest;
    expect(pr).toMatchObject({
      number: 482,
      state: "open",
      isDraft: true,
      checks: { passed: 1, failed: 0, pending: 0 },
    });
    expect(b2.forge.read?.value).toEqual(pr);
  });

  test("a branch is its own name's Change: an upstream naming another branch, or its pull request, never matches (BBP-198)", async () => {
    const world = twoHosts();
    // A read from before the host kept to its own name: cut from origin/main, upstream origin/main.
    const cut = branch({ name: "route", remote: { ref: "origin/main", name: "main" } });
    world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", {
      checkedOut: "route",
      stacks: [{ key: "route", branches: [cut] }],
    });
    // `main` into a release branch, merged long ago.
    world.pullRequests["main"] = [
      { ...PR, number: 299, state: "MERGED", headRefName: "main", baseRefName: "gitops" },
    ];
    const { harness, checkout } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    const a = await checkout("thread-a");
    expect(a.branch).toBe("route");
    expect(a.key).toBe("gh:smsunarto/bb-plugins:smsunarto:route");
    expect(a.forge.read?.value).toBeNull();
    expect(world.ghCalls).not.toContain("main");
  });

  test("a thread on its repository's own default branch reads no pull request; a fork's default branch keeps its own (BBP-198)", async () => {
    const world = twoHosts();
    const main = branch({ name: "main", remote: { ref: "origin/main", name: "main" } });
    world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", {
      checkedOut: "main",
      stacks: [{ key: "main", branches: [main] }],
    });
    world.hosts["host-b"]!.workspace = workspace("/home/scott/bb-plugins", {
      checkedOut: "main",
      github: { repo: { owner: "smsunarto", name: "bb-plugins" }, headOwner: "contributor" },
      stacks: [{ key: "main", branches: [main] }],
    });
    world.pullRequests["main"] = [
      { ...PR, number: 299, state: "MERGED", headRefName: "main", baseRefName: "gitops" },
      { ...PR, number: 300, headRefName: "main", headRepositoryOwner: { login: "contributor" } },
    ];
    const { harness, checkout } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    const own = await checkout("thread-a");
    expect(own.key).toMatch(/^local:host-a:/);
    expect(own.forge.read).toBeNull();
    expect(world.ghCalls).not.toContain("main");
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-b" });
    const fork = await checkout("thread-b");
    expect(fork.key).toBe("gh:smsunarto/bb-plugins:contributor:main");
    expect(fork.forge.read?.value).toMatchObject({ number: 300 });
  });
});

describe("offline", () => {
  test("a disconnected host is served from the last read without a call, while GitHub stays live", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const world = twoHosts();
    world.pullRequests["scott/route-gh"] = [PR];
    const { harness, checkout, hostCalls } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    const before = await checkout("thread-a");

    world.hosts["host-a"]!.online = false;
    // Past the short host-lookup TTL so the next refresh asks bb for host connectivity.
    vi.setSystemTime(Date.now() + 6_000);
    world.pullRequests["scott/route-gh"] = [{ ...PR, title: "Renamed on GitHub" }];
    const calls = hostCalls().length;
    const started = performance.now();
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(hostCalls()).toHaveLength(calls);

    const after = await checkout("thread-a");
    expect(after.key).toBe(before.key);
    expect(after.local.problem).toEqual({ kind: "host-offline", host: "studio-mac" });
    expect(after.local.read).toEqual(before.local.read);
    expect(after.forge.problem).toBeNull();
    expect(after.forge.read?.value).toMatchObject({ title: "Renamed on GitHub" });
  });

  test("while the host hangs, GitHub's answer lands without waiting for the host deadline", async () => {
    // Every timer is fake, the scheduler's setImmediate included, so only 100 ms pass.
    vi.useFakeTimers();
    const world = twoHosts();
    world.pullRequests["scott/route-gh"] = [PR];
    const { harness, checkout } = await start(world);
    const first = harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await vi.advanceTimersByTimeAsync(100);
    await first;
    world.hosts["host-a"]!.hung = true;
    world.pullRequests["scott/route-gh"] = [{ ...PR, title: "Seen while the host hangs" }];
    const done = harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await vi.advanceTimersByTimeAsync(100);
    // GitHub's answer is stored before the host's deadline.
    expect((await checkout("thread-a")).forge.read?.value).toMatchObject({
      title: "Seen while the host hangs",
    });
    // Still waiting on the hung host; disposing the fake host after the test rejects it.
    done.catch(() => undefined);
  });
});

describe("a slow host", () => {
  const HOME = "/Users/scott/bb-plugins";
  const slowWarnings = (harness: {
    inspection: { logEntries: { level: string; message: string }[] };
  }) =>
    harness.inspection.logEntries.filter(
      (entry) => entry.level === "warn" && entry.message.includes("deadline"),
    );

  test("a connected host past the workspace deadline is slow on that checkout, keeps its last read, and is logged once", async () => {
    const world = twoHosts();
    const { harness, checkout } = await start(world, { workspaceDeadlineMs: 50 });
    await refresh(harness, "thread-a");
    const before = await checkout("thread-a");
    world.hosts["host-a"]!.hung = true;
    const started = performance.now();
    await refresh(harness, "thread-a");
    expect(performance.now() - started).toBeLessThan(1_000);
    // A second read while it stays slow says nothing new to the log.
    await refresh(harness, "thread-a");
    const after = await checkout("thread-a");
    expect(after.local.problem).toEqual({
      kind: "host-slow",
      host: "studio-mac",
      path: HOME,
      seconds: 1,
    });
    expect(after.local.read).toEqual(before.local.read);
    const warnings = slowWarnings(harness);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toContain(HOME);
    expect(warnings[0]!.message).toContain("studio-mac");
    expect(warnings[0]!.message).toMatch(/took \d+ ms, past its 50 ms deadline/);
    // The host's list keeps its rows and names the slow checkout, not the host, as the problem.
    const hostA = await hostRowsOf(harness, "host-a");
    expect(hostA.problem).toBeNull();
    expect(hostA.read?.rows.length).toBeGreaterThan(0);
    expect(hostA.checkouts).toEqual([
      { path: HOME, problem: after.local.problem, at: before.local.read!.at },
    ]);
  });

  test("bb's host daemon running out of time is slow too, and is logged once", async () => {
    const world = twoHosts();
    const { harness, checkout } = await start(world);
    await refresh(harness, "thread-a");
    const before = await checkout("thread-a");
    world.hosts["host-a"]!.daemonDeadline = true;
    await refresh(harness, "thread-a", "thread-a");
    const after = await checkout("thread-a");
    expect(after.local.problem).toMatchObject({ kind: "host-slow", path: HOME });
    expect(after.local.read).toEqual(before.local.read);
    expect(slowWarnings(harness)).toHaveLength(1);
  });

  test("a host bb reconnected is not offline for a read stored while it was away", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const world = twoHosts();
    const { harness } = await start(world);
    await refresh(harness, "thread-a");
    world.hosts["host-a"]!.online = false;
    vi.setSystemTime(Date.now() + 6_000);
    await refresh(harness, "thread-a");
    expect((await hostRowsOf(harness, "host-a")).problem).toEqual({
      kind: "host-offline",
      host: "studio-mac",
    });
    // Back before any read of the checkout: bb's word is what counts once the lookup TTL expires.
    world.hosts["host-a"]!.online = true;
    vi.setSystemTime(Date.now() + 6_000);
    const back = await hostRowsOf(harness, "host-a");
    expect(back.problem).toBeNull();
    expect(back.checkouts).toEqual([]);
    expect(back.read?.rows.length).toBeGreaterThan(0);
  });

  test("a watched checkout that stays slow is read again on a back-off, not every tick", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    const { harness, checkout, hostCalls } = await start(world, { workspaceDeadlineMs: 50 });
    const stop = harness.behavior.experimental_watchRpc("changeForThread", { key: "thread-a" });
    await vi.advanceTimersByTimeAsync(1_000);
    world.hosts["host-a"]!.hungPaths = [HOME];
    const signal = () =>
      harness.behavior.experimental_emitHostSignal("host-a", "checkoutChanged", { paths: [HOME] });
    // The signal's read waits on the fake clock for its deadline.
    const first = signal();
    await vi.advanceTimersByTimeAsync(1_000);
    await first;
    expect((await checkout("thread-a")).local.problem).toMatchObject({ kind: "host-slow" });
    const slowSince = hostCalls("workspace").length;
    // Fifteen watch ticks; the back-off allows a read at 1 min and 3 min.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(hostCalls("workspace").length - slowSince).toBe(2);
    // A change signal still reads at once.
    const again = signal();
    await vi.advanceTimersByTimeAsync(100);
    await again;
    expect(hostCalls("workspace").length - slowSince).toBe(3);
    stop();
  });

  test("a slow range read does not back off the checkout's own reads: the next tick clears it", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    world.hosts["host-a"]!.workspace = workspace(HOME, {
      target: { ref: "origin/main", head: "aaa1111", behind: 0, base: null, lastFetched: null },
    });
    world.pullRequests["scott/route-gh"] = [PR];
    const { harness, checkout, hostCalls } = await start(world, { hostDeadlineMs: 50 });
    const stop = harness.behavior.experimental_watchRpc("changeForThread", { key: "thread-a" });
    await vi.advanceTimersByTimeAsync(1_000);
    const key = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";
    const detailCall = harness.behavior.callRpc("changeDetail", { keys: [key] });
    await vi.advanceTimersByTimeAsync(100);
    const revision = ((await detailCall) as Record<string, any>)[key].revision;
    expect(revision.source.kind).toBe("host");
    world.hosts["host-a"]!.rangeHung = true;
    const files = harness.behavior.callRpc("changeFiles", { key, revision });
    await vi.advanceTimersByTimeAsync(100);
    expect(await files).toMatchObject({ ok: false, problem: { kind: "host-slow" } });
    expect((await checkout("thread-a")).local.problem).toMatchObject({ kind: "host-slow" });
    const before = hostCalls("workspace").length;
    // Git status is fast: the next watch tick reads the checkout and clears it.
    await vi.advanceTimersByTimeAsync(21_000);
    expect(hostCalls("workspace").length).toBeGreaterThan(before);
    expect((await checkout("thread-a")).local.problem).toBeNull();
    stop();
  });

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

  test("a list row glancing at a checkout that is backing off reads its pull request, not the checkout", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    world.pullRequests["scott/route-gh"] = [PR];
    const { harness, hostCalls } = await start(world, { workspaceDeadlineMs: 50 });
    const tickRefresh = async () => {
      const done = refresh(harness, "thread-a");
      await vi.advanceTimersByTimeAsync(100);
      await done;
    };
    await tickRefresh();
    world.hosts["host-a"]!.hungPaths = [HOME];
    // Slow twice: the next background read of the checkout waits two minutes.
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    await tickRefresh();
    await vi.advanceTimersByTimeAsync(60_000);
    await tickRefresh();
    world.pullRequests["scott/route-gh"] = [{ ...PR, title: "Renamed while the host is slow" }];
    // A minute on, the pull request is due again and the checkout is not.
    await vi.advanceTimersByTimeAsync(61_000);
    const reads = hostCalls("workspace").length;
    const gh = world.ghCalls.length;
    const stop = harness.behavior.experimental_watchRpc("statusForThread", { key: "thread-a" });
    await vi.advanceTimersByTimeAsync(100);
    stop();
    expect(hostCalls("workspace")).toHaveLength(reads);
    expect(world.ghCalls.length - gh).toBe(1);
    expect(await statusOf(harness, "thread-a")).toMatchObject({
      pullRequest: { title: "Renamed while the host is slow" },
    });
  });

  test("a work card on a checkout that stays slow reads it on its back-off, not every minute", async () => {
    vi.useFakeTimers();
    const world = elsewhere();
    const { harness } = await start(world, { workspaceDeadlineMs: 50 });
    const stop = harness.behavior.experimental_watchRpc("workAtCheckout", { key: at(DOTFILES) });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(workspaceReadCount(harness, DOTFILES)).toBe(1);
    world.hosts["host-a"]!.hungPaths = [DOTFILES];
    await vi.advanceTimersByTimeAsync(60_000);
    const slowSince = workspaceReadCount(harness, DOTFILES);
    // Fifteen minute passes; the back-off allows a read at about +2, +4, +8 and +16 min.
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(workspaceReadCount(harness, DOTFILES) - slowSince).toBeLessThanOrEqual(4);
    // …and does read it again once each wait ends.
    expect(workspaceReadCount(harness, DOTFILES) - slowSince).toBeGreaterThanOrEqual(3);
    stop();
  });

  test("an open path review of a checkout that stays slow reads it on its back-off, not every minute", async () => {
    const { world, harness } = await namedOnce();
    const stop = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1_000);
    world.hosts["host-a"]!.hungPaths = [DOTFILES];
    // The next minute's read waits out its 30 s deadline and finds the checkout slow.
    await vi.advanceTimersByTimeAsync(PATH_READ_MS + 31_000);
    const slowSince = workspaceReadCount(harness, DOTFILES);
    // Every pass would read about ten times in fifteen minutes; the back-off allows four.
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(workspaceReadCount(harness, DOTFILES) - slowSince).toBeLessThanOrEqual(4);
    // …and does read it again once each wait ends.
    expect(workspaceReadCount(harness, DOTFILES) - slowSince).toBeGreaterThanOrEqual(3);
    stop();
  });

  test("Retry asks the checkout afresh: it joins no slow read still running, and that read cannot undo it", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    const { harness, checkout, hostCalls } = await start(world, { workspaceDeadlineMs: 5_000 });
    const placed = harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await vi.advanceTimersByTimeAsync(100);
    await placed;
    world.hosts["host-a"]!.hungPaths = [HOME];
    const first = harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await vi.advanceTimersByTimeAsync(6_000);
    await first;
    expect((await checkout("thread-a")).local.problem).toMatchObject({ kind: "host-slow" });
    // Another read starts and hangs too.
    const slow = harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await vi.advanceTimersByTimeAsync(100);
    const before = hostCalls("workspace").length;
    // The checkout recovers while that read still waits; Retry asks again at once.
    world.hosts["host-a"]!.hungPaths = [];
    const retry = harness.behavior.callRpc("retryHost", { hostId: "host-a" });
    await vi.advanceTimersByTimeAsync(100);
    await retry;
    const calls = hostCalls("workspace").slice(before);
    expect(calls).toHaveLength(1);
    expect((calls[0]!.input as { fresh?: string }).fresh).toEqual(expect.any(String));
    const recovered = await checkout("thread-a");
    expect(recovered.local.problem).toBeNull();
    // The hung read times out afterwards: it is older than Retry's, so it is dropped.
    await vi.advanceTimersByTimeAsync(6_000);
    await slow;
    expect((await checkout("thread-a")).local).toEqual(recovered.local);
  });

  test("Retries that find the checkout still slow do not lengthen its back-off", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    const { harness, checkout, hostCalls } = await start(world, { workspaceDeadlineMs: 50 });
    const placed = harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await vi.advanceTimersByTimeAsync(100);
    await placed;
    const list = openList(harness);
    await vi.advanceTimersByTimeAsync(1_000);
    world.hosts["host-a"]!.hungPaths = [HOME];
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await checkout("thread-a")).local.problem).toMatchObject({ kind: "host-slow" });
    for (let press = 0; press < 3; press += 1) {
      const retry = harness.behavior.callRpc("retryHost", { hostId: "host-a" });
      await vi.advanceTimersByTimeAsync(100);
      await retry;
    }
    const afterRetries = hostCalls("workspace").length;
    // Still the first back-off: the list reads it again within two minutes, not eight.
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(hostCalls("workspace").length).toBeGreaterThan(afterRetries);
    list.stop();
  });
});

describe("a slow host: Retries and lease renewals", () => {
  const HOME = "/Users/scott/bb-plugins";

  const tickRefresh = async (harness: Harness, ...threadIds: string[]) => {
    for (const threadId of threadIds) {
      const done = refresh(harness, threadId);
      await vi.advanceTimersByTimeAsync(100);
      await done;
    }
  };
  const tickRetry = async (harness: Harness, hostId = "host-a") => {
    const retry = harness.behavior.callRpc("retryHost", { hostId });
    await vi.advanceTimersByTimeAsync(100);
    await retry;
  };
  const troubledCheckouts = async (paths: readonly string[]) => {
    const world = twoHosts();
    const host = world.hosts["host-a"]!;
    host.checkouts = Object.fromEntries(paths.map((path) => [path, workspace(path)]));
    const threadIds = paths.map((path, index) => {
      const id = `thread-w${index}`;
      world.threads[id] = { hostId: "host-a", path };
      return id;
    });
    const started = await start(world, { workspaceDeadlineMs: 5_000 });
    host.failure = { code: "failed", message: "git crashed" };
    await tickRefresh(started.harness, ...threadIds);
    host.failure = undefined;
    return { world, host, threadIds, ...started };
  };

  test("a Retry that fails at once leaves a slower background read that succeeds to land", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    const host = world.hosts["host-a"]!;
    const { harness, checkout } = await start(world, { workspaceDeadlineMs: 5_000 });
    await tickRefresh(harness, "thread-a");
    host.failure = { code: "failed", message: "git crashed" };
    await tickRefresh(harness, "thread-a");
    const before = (await checkout("thread-a")).local;
    expect(before.problem).toMatchObject({ kind: "failed" });
    // A background read starts that answers in 2 s…
    host.failure = undefined;
    host.delayMs = 2_000;
    const background = refresh(harness, "thread-a");
    await vi.advanceTimersByTimeAsync(100);
    // …and a Retry pressed after it fails at once.
    host.delayMs = undefined;
    host.failure = { code: "failed", message: "git crashed again" };
    await tickRetry(harness);
    expect((await checkout("thread-a")).local.problem).toMatchObject({ kind: "failed" });
    await vi.advanceTimersByTimeAsync(2_000);
    await background;
    const after = (await checkout("thread-a")).local;
    expect(after.problem).toBeNull();
    expect(after.read!.at).toBeGreaterThan(before.read!.at);
  });

  test("a slow read that times out after a Retry failed does not replace the Retry's answer", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    const host = world.hosts["host-a"]!;
    const { harness, checkout } = await start(world, { workspaceDeadlineMs: 5_000 });
    await tickRefresh(harness, "thread-a");
    host.failure = { code: "failed", message: "git crashed" };
    await tickRefresh(harness, "thread-a");
    // A background read hangs; the Retry after it fails at once.
    host.hungPaths = [HOME];
    const slow = refresh(harness, "thread-a");
    await vi.advanceTimersByTimeAsync(100);
    host.hungPaths = [];
    await tickRetry(harness);
    const retried = (await checkout("thread-a")).local;
    expect(retried.problem).toMatchObject({ kind: "failed" });
    // The older read times out later: its slow answer is older news, so the checkout stays as Retry left it.
    await vi.advanceTimersByTimeAsync(6_000);
    await slow;
    expect((await checkout("thread-a")).local).toEqual(retried);
  });

  test("Retry reads a host's troubled checkouts at once, within the shared permits", async () => {
    vi.useFakeTimers();
    const { world, host, harness } = await troubledCheckouts([
      "/w/one",
      "/w/two",
      "/w/three",
      "/w/four",
    ]);
    host.delayMs = 1_000;
    world.maxInFlight = 0;
    const retry = harness.behavior.callRpc("retryHost", { hostId: "host-a" });
    // Three at once, then the fourth: two seconds, not four.
    await vi.advanceTimersByTimeAsync(2_100);
    await retry;
    expect(world.maxInFlight).toBe(3);
    expect((await hostRowsOf(harness, "host-a")).checkouts).toEqual([]);
  });

  test("a watch tick reads the pull request while its lease renewal hangs", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    world.pullRequests["scott/route-gh"] = [PR];
    const { harness, hostCalls } = await start(world);
    const stop = harness.behavior.experimental_watchRpc("changeForThread", { key: "thread-a" });
    await vi.advanceTimersByTimeAsync(1_000);
    // The renewal comes due a minute after the read, and hangs from then on.
    world.hosts["host-a"]!.renewHung = true;
    await vi.advanceTimersByTimeAsync(58_000);
    const renewals = hostCalls("renewWatch").length;
    const gh = world.ghCalls.length;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(hostCalls("renewWatch").length).toBeGreaterThan(renewals);
    expect(world.ghCalls.length).toBeGreaterThan(gh);
    stop();
  });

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

  test("a Retry of a host with many troubled checkouts leaves another host's Retry a permit between its waves", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    const { harness, hostCalls } = await start(world, { workspaceDeadlineMs: 5_000 });
    for (const [hostId, count] of [
      ["host-a", 9],
      ["host-b", 1],
    ] as const) {
      const host = world.hosts[hostId]!;
      host.failure = { code: "failed", message: "unavailable" };
      for (let index = 0; index < count; index += 1) {
        const path = `/work/${index}`;
        (host.checkouts ??= {})[path] = workspace(path);
        world.threads[`${hostId}-${index}`] = { hostId, path };
        const done = refresh(harness, `${hostId}-${index}`);
        await vi.advanceTimersByTimeAsync(50);
        await done;
      }
      host.failure = undefined;
    }
    world.hosts["host-a"]!.delayMs = 1_000;
    const onB = () => hostCalls("workspace").filter((call) => call.hostId === "host-b").length;
    const before = onB();
    const a = harness.behavior.callRpc("retryHost", { hostId: "host-a" });
    await vi.advanceTimersByTimeAsync(10);
    const b = harness.behavior.callRpc("retryHost", { hostId: "host-b" });
    // host-a's first wave of three ends at 1 s; host-b's read goes before its second.
    await vi.advanceTimersByTimeAsync(1_100);
    expect(onB() - before).toBe(1);
    await vi.advanceTimersByTimeAsync(3_000);
    await Promise.all([a, b]);
  });

  test("a Retry pressed while the host's Retry runs joins it: each checkout is read once", async () => {
    vi.useFakeTimers();
    const { host, harness, hostCalls } = await troubledCheckouts(["/w/one", "/w/two", "/w/three"]);
    host.delayMs = 1_000;
    const before = hostCalls("workspace").length;
    const retry = harness.behavior.callRpc("retryHost", { hostId: "host-a" });
    await vi.advanceTimersByTimeAsync(100);
    const again = harness.behavior.callRpc("retryHost", { hostId: "host-a" });
    await vi.advanceTimersByTimeAsync(2_000);
    await Promise.all([retry, again]);
    expect(hostCalls("workspace").length - before).toBe(3);
    expect((await hostRowsOf(harness, "host-a")).checkouts).toEqual([]);
  });
});

describe("forge sites", () => {
  test("without gh on the server, the pull request is read on the checkout's host", async () => {
    const world = twoHosts();
    world.serverAccounts = [];
    world.hosts["host-a"]!.ghAccounts = ["smsunarto"];
    const { harness, checkout, hostCalls } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect((await checkout("thread-a")).forge).toMatchObject({
      read: { value: null },
      problem: null,
    });
    expect(hostCalls("forgeCall").length).toBeGreaterThan(0);
  });

  test("with no signed-in gh anywhere, the forge facet says so and the local facet is unaffected", async () => {
    const world = twoHosts();
    world.serverAccounts = [];
    const { harness, checkout } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    const row = await checkout("thread-a");
    expect(row.forge).toEqual({ read: null, problem: { kind: "no-site", host: "studio-mac" } });
    expect(row.local.problem).toBeNull();
    expect(row.branch).toBe("scott/route-gh");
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

  test("a watched thread calls only its own host, is read again on a change signal and never on a timer", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    const { harness, checkout, hostCalls } = await start(world);
    const stop = harness.behavior.experimental_watchRpc("changeForThread", { key: "thread-a" });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(hostCalls("workspace")).toHaveLength(1);
    expect(hostCalls("renewWatch").length).toBeGreaterThanOrEqual(4);
    expect(new Set(hostCalls().map((call) => call.hostId))).toEqual(new Set(["host-a"]));

    world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", {
      uncommitted: [
        { path: "src/a.ts", kind: "modified" },
        { path: "src/b.ts", kind: "added" },
      ],
    });
    await harness.behavior.experimental_emitHostSignal("host-a", "checkoutChanged", {
      paths: ["/Users/scott/bb-plugins"],
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(hostCalls("workspace")).toHaveLength(2);
    expect((await checkout("thread-a")).local.read?.value.uncommitted).toHaveLength(2);

    stop();
    await vi.advanceTimersByTimeAsync(1);
    const after = hostCalls().length;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(hostCalls()).toHaveLength(after);
  });

  test("two threads on one checkout share one host read", async () => {
    const world = twoHosts();
    world.threads["thread-a2"] = { hostId: "host-a", path: "/Users/scott/bb-plugins" };
    const { harness, checkout, hostCalls } = await start(world);
    await Promise.all([
      harness.behavior.callRpc("refreshThread", { threadId: "thread-a" }),
      harness.behavior.callRpc("refreshThread", { threadId: "thread-a2" }),
    ]);
    expect(hostCalls("workspace")).toHaveLength(1);
    expect((await checkout("thread-a2")).local.read?.value.path).toBe("/Users/scott/bb-plugins");
  });

  describe("a checkout that moved since another thread read it", () => {
    const PATH = "/Users/scott/bb-plugins";
    const NOW_ON = {
      detached: (host: Host) => void (host.detachedPaths = [PATH]),
      "not-git": (host: Host) => void (host.checkouts = { [PATH]: null }),
      gitbutler: (host: Host) =>
        void (host.checkouts = { [PATH]: onBranch("gitbutler/workspace") }),
      main: (host: Host) => void (host.workspace = onBranch("main")),
    } as const;
    const onBranch = (name: string) =>
      workspace(PATH, { checkedOut: name, stacks: [{ key: name, branches: [branch({ name })] }] });

    /** thread-a read the checkout on scott/route-gh, which has a pull request; the host answers after 40 ms. */
    async function readByAnother() {
      const world = twoHosts();
      const host = world.hosts["host-a"]!;
      world.threads["thread-a2"] = { hostId: "host-a", path: PATH };
      world.pullRequests["scott/route-gh"] = [PR];
      const started = await start(world);
      const run = async (threadId: string) => {
        const done = refresh(started.harness, threadId);
        await vi.advanceTimersByTimeAsync(200);
        await done;
      };
      host.delayMs = 40;
      await run("thread-a");
      expect((await started.checkout("thread-a")).forge.read?.value?.number).toBe(482);
      return { world, host, run, ...started };
    }

    /** The thread's row every `every` ms: its branch, or its state without one. */
    async function rows(
      read: (threadId: string) => Promise<ThreadChange>,
      id: string,
      ms: number,
      every: number,
    ) {
      const seen: string[] = [];
      for (let at = 0; at < ms; at += every) {
        const row = await read(id);
        const shown = row.state === "checkout" ? (row.branch ?? "unrecorded") : row.state;
        if (seen.at(-1) !== shown) seen.push(shown);
        await vi.advanceTimersByTimeAsync(every);
      }
      return seen;
    }

    for (const now of ["detached", "not-git", "gitbutler", "main"] as const)
      test(`a thread first opened there never shows or keeps the old branch: ${now}`, async () => {
        vi.useFakeTimers();
        const { bb, world, host, harness, read, invalidations } = await readByAnother();
        NOW_ON[now](host);
        const published = invalidations().length;
        const opening = refresh(harness, "thread-a2");
        // The host has 40 ms to answer: until then the thread is told at most once.
        const before = await rows(read, "thread-a2", 30, 5);
        const own = () =>
          invalidations()
            .slice(published)
            .filter((tag) => tag === "thread:thread-a2");
        expect(own().length).toBeLessThanOrEqual(1);
        const after = await rows(read, "thread-a2", 300, 5);
        await opening;
        const seen = [...before, ...after];
        expect(seen).not.toContain("scott/route-gh");
        expect(seen.at(-1)).toBe(now === "main" ? "main" : "none");
        expect(openStore(bb).branch("thread-a2")).toBe(now === "main" ? "main" : null);

        // Nor is the pull request remembered as the thread's once its checkout goes.
        expect(openStore(bb).lastChange("thread-a2")).toBeNull();
        world.threads["thread-a2"]!.removed = true;
        const gone = refresh(harness, "thread-a2");
        await vi.advanceTimersByTimeAsync(300);
        await gone;
        const status = (await harness.behavior.callRpc("statusForThread", {
          keys: ["thread-a2"],
        })) as Record<string, unknown>;
        expect(JSON.stringify(status["thread-a2"])).not.toContain("482");
      });

    for (const now of ["detached", "not-git", "gitbutler"] as const)
      test(`a watched thread whose checkout is ${now} never leaves none between ticks, until a branch is back`, async () => {
        vi.useFakeTimers();
        const { host, harness, read, hostCalls } = await readByAnother();
        host.delayMs = 300;
        NOW_ON[now](host);
        const stop = harness.behavior.experimental_watchRpc("changeForThread", { key: "thread-a" });
        await vi.advanceTimersByTimeAsync(1_000);
        const reads = hostCalls("workspace").length;
        expect(await rows(read, "thread-a", 70_000, 100)).toEqual(["none"]);
        // It did look, several times.
        expect(hostCalls("workspace").length - reads).toBeGreaterThanOrEqual(3);

        // The same branch again reads exactly as before, and still reaches the thread.
        host.detachedPaths = [];
        host.checkouts = {};
        const told = await rows(read, "thread-a", 25_000, 100);
        expect(told).toEqual(["none", "scott/route-gh"]);
        stop();
      });

    for (const now of ["detached", "not-git", "gitbutler"] as const)
      test(`a thread that joins a read already in flight is told when it finds the checkout ${now}`, async () => {
        vi.useFakeTimers();
        const { host, harness, read, invalidations } = await readByAnother();
        NOW_ON[now](host);
        const first = refresh(harness, "thread-a");
        await vi.advanceTimersByTimeAsync(10);
        const stop = harness.behavior.experimental_watchRpc("changeForThread", {
          key: "thread-a2",
        });
        await vi.advanceTimersByTimeAsync(10);
        expect((await read("thread-a2")).state).toBe("pending");
        const published = invalidations().length;
        // The shared read lands 40 ms after it began.
        await vi.advanceTimersByTimeAsync(25);
        await first;
        expect(invalidations().slice(published)).toContain("thread:thread-a2");
        expect((await read("thread-a2")).state).toBe("none");

        host.detachedPaths = [];
        host.checkouts = {};
        await vi.advanceTimersByTimeAsync(21_000);
        expect(await read("thread-a2")).toMatchObject({ branch: "scott/route-gh" });
        stop();
      });

    test("a thread that joins the read that finds the branch back is told, and shows it", async () => {
      vi.useFakeTimers();
      const { host, run, harness, read, invalidations } = await readByAnother();
      // Its branch is already recorded, so only the read itself can tell it.
      await run("thread-a2");
      NOW_ON.detached(host);
      await run("thread-a");
      host.detachedPaths = [];
      const first = refresh(harness, "thread-a");
      await vi.advanceTimersByTimeAsync(10);
      const stop = harness.behavior.experimental_watchRpc("changeForThread", { key: "thread-a2" });
      await vi.advanceTimersByTimeAsync(10);
      expect((await read("thread-a2")).state).toBe("none");
      const published = invalidations().length;
      await vi.advanceTimersByTimeAsync(25);
      await first;
      expect(invalidations().slice(published)).toContain("thread:thread-a2");
      await vi.advanceTimersByTimeAsync(21_000);
      expect(await read("thread-a2")).toMatchObject({ branch: "scott/route-gh" });
      stop();
    });

    for (const now of ["detached", "not-git", "gitbutler"] as const)
      test(`a watched checkout that is ${now} keeps its last pull request read, then reads the branch that returns once`, async () => {
        vi.useFakeTimers();
        const { world, host, run, harness, checkout, hostCalls } = await readByAnother();
        NOW_ON[now](host);
        await run("thread-a");
        const asked = world.ghCalls.length;
        const reads = hostCalls("workspace").length;
        const stop = harness.behavior.experimental_watchRpc("changeForThread", { key: "thread-a" });
        await vi.advanceTimersByTimeAsync(65_000);
        expect(hostCalls("workspace").length - reads).toBeGreaterThanOrEqual(3);
        // The sidebar still shows it, so it is read when due: not on every look.
        const kept = world.ghCalls.slice(asked);
        expect(new Set(kept)).toEqual(new Set(["scott/route-gh"]));
        expect(kept.length).toBeLessThan(hostCalls("workspace").length - reads);

        host.detachedPaths = [];
        host.checkouts = {};
        const back = world.ghCalls.length;
        await vi.advanceTimersByTimeAsync(20_000);
        expect(world.ghCalls.slice(back)).toEqual(["scott/route-gh"]);
        expect((await checkout("thread-a")).forge.read?.value?.number).toBe(482);
        stop();
      });

    test("a branch back on the checkout is announced after the read that found it", async () => {
      vi.useFakeTimers();
      const { host, run, harness, read, invalidations } = await readByAnother();
      NOW_ON.detached(host);
      await run("thread-a");
      host.detachedPaths = [];
      const opening = refresh(harness, "thread-a");
      await vi.advanceTimersByTimeAsync(20);
      expect((await read("thread-a")).state).toBe("none");
      const published = invalidations().length;
      await vi.advanceTimersByTimeAsync(200);
      await opening;
      expect((await read("thread-a")).state).toBe("checkout");
      expect(invalidations().slice(published)).toContain("thread:thread-a");
    });

    test("a watched thread takes the new branch within a tick when another read finds it first", async () => {
      vi.useFakeTimers();
      const { host, run, harness, read } = await readByAnother();
      const stop = harness.behavior.experimental_watchRpc("changeForThread", { key: "thread-a2" });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await read("thread-a2")).toMatchObject({ branch: "scott/route-gh" });
      host.workspace = onBranch("scott/next");
      await run("thread-a");
      // Its first read has ended: it takes the branch at once, and never goes back to loading.
      expect(await read("thread-a2")).toMatchObject({ branch: "scott/next" });
      await vi.advanceTimersByTimeAsync(21_000);
      expect(await read("thread-a2")).toMatchObject({ branch: "scott/next" });
      stop();
    });

    test("a watched thread whose host returns takes the new branch within a tick of a retry", async () => {
      vi.useFakeTimers();
      const { host, harness, read } = await readByAnother();
      const stop = harness.behavior.experimental_watchRpc("changeForThread", { key: "thread-a2" });
      await vi.advanceTimersByTimeAsync(1_000);
      host.online = false;
      await vi.advanceTimersByTimeAsync(45_000);
      host.workspace = onBranch("scott/next");
      host.online = true;
      const retry = harness.behavior.callRpc("retryHost", { hostId: "host-a" });
      await vi.advanceTimersByTimeAsync(200);
      await retry;
      await vi.advanceTimersByTimeAsync(21_000);
      expect(await read("thread-a2")).toMatchObject({ branch: "scott/next" });
      stop();
    });

    test("a thread whose first look failed takes the checkout's branch from its last read", async () => {
      vi.useFakeTimers();
      const { world, host, run, harness, read } = await readByAnother();
      await run("thread-a2");
      host.workspace = onBranch("scott/next");
      await run("thread-a");
      expect(await read("thread-a2")).toEqual({ state: "pending" });
      world.failThreadLookups = 1;
      const stop = harness.behavior.experimental_watchRpc("changeForThread", { key: "thread-a2" });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(world.failThreadLookups).toBe(0);
      expect(await read("thread-a2")).toMatchObject({ branch: "scott/next" });
      stop();
    });
  });
});

describe("publishing", () => {
  test("an unchanged refresh publishes nothing; a changed checkout publishes its threads, its host's list and its Changes", async () => {
    const world = twoHosts();
    world.threads["thread-a2"] = { hostId: "host-a", path: "/Users/scott/bb-plugins" };
    world.pullRequests["scott/route-gh"] = [PR];
    const { harness, invalidations, hostCalls } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a2" });
    const published = invalidations().length;
    const reads = hostCalls("workspace").length;

    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(hostCalls("workspace").length).toBeGreaterThan(reads);
    expect(invalidations()).toHaveLength(published);

    world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", { uncommitted: [] });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(new Set(invalidations().slice(published))).toEqual(
      new Set([
        "thread:thread-a",
        "thread:thread-a2",
        "host:host-a",
        "change:gh:smsunarto/bb-plugins:smsunarto:scott/route-gh",
      ]),
    );
  });
});

describe("forge budget", () => {
  const RUNNING = {
    ...PR,
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              contexts: {
                nodes: [{ __typename: "CheckRun", status: "IN_PROGRESS", conclusion: null }],
              },
            },
          },
        },
      ],
    },
  };

  /** The most `gh` runs any minute saw, by the fake clock. */
  function busiestMinute(runs: readonly number[]): number {
    return Math.max(
      0,
      ...runs.map((at) => runs.filter((other) => other >= at && other < at + 60_000).length),
    );
  }

  test("nothing calls GitHub while no surface watches", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    world.pullRequests["scott/route-gh"] = [RUNNING];
    const { harness, hostCalls } = await start(world);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await harness.behavior.experimental_emitHostSignal("host-a", "checkoutChanged", {
      paths: ["/Users/scott/bb-plugins"],
    });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(world.ghRuns ?? []).toHaveLength(0);
    expect(hostCalls("forgeCall")).toHaveLength(0);
  });

  test.each([
    ["an idle change", PR, 1],
    ["a change whose checks run", RUNNING, 3],
  ])("%s stays within 5 gh runs a minute while watched", async (_name, pr, perMinute) => {
    vi.useFakeTimers();
    const world = twoHosts();
    world.pullRequests["scott/route-gh"] = [pr];
    const { harness } = await start(world);
    const stop = harness.behavior.experimental_watchRpc("changeForThread", { key: "thread-a" });
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    stop();
    const runs = world.ghRuns ?? [];
    expect(busiestMinute(runs)).toBeLessThanOrEqual(5);
    // Pull request reads alone, once the first read is past.
    const reads = world.ghCalls.length;
    expect(reads).toBeGreaterThanOrEqual(perMinute * 29);
    expect(reads).toBeLessThanOrEqual(perMinute * 31 + 1);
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

  test("a repository is read with the account that can see it, and then with that one only", async () => {
    const world = twoAccounts();
    const { harness, checkout } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    // The branch lookup as each account, then the full read as the one that sees it.
    expect(world.readAs).toEqual(["smsunarto", "sms-yui", "sms-yui"]);
    expect((await checkout("thread-a")).forge.read?.value).toMatchObject({ number: 482 });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(world.readAs).toEqual(["smsunarto", "sms-yui", "sms-yui", "sms-yui"]);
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

  test("Mark ready on a pull request already ready is up to date, so a retry is safe", async () => {
    const world = twoAccounts();
    world.pullRequests["scott/route-gh"] = [{ ...PR, isDraft: false }];
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(await harness.behavior.callRpc("forgeAction", markReady("c0ffee"))).toEqual({
      status: "upToDate",
    });
    expect(world.writes ?? []).toEqual([]);
  });

  const close = (head: string) => ({
    threadId: "thread-a",
    action: { kind: "close" as const },
    expected: { number: 482, head },
  });

  test("Close runs as the account that read the pull request, at the head the reader saw", async () => {
    const world = twoAccounts();
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(await harness.behavior.callRpc("forgeAction", close("0ld"))).toEqual({
      status: "conflict",
      detail: "#482 moved to c0ffee since you looked.",
    });
    expect(world.writes ?? []).toEqual([]);
    expect(await harness.behavior.callRpc("forgeAction", close("c0ffee"))).toEqual({
      status: "done",
    });
    expect(world.writes).toEqual([
      { login: "sms-yui", args: ["pr", "close", "482", "--repo", "smsunarto/bb-plugins"] },
    ]);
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

  test("a thread's merge is refused once its checkout is on another Change, or names none", async () => {
    const world = ready();
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    const elsewhere = {
      ...merge("c0ffee"),
      expected: { number: 482, head: "c0ffee", key: "gh:second/fork:second:scott/route-gh" },
    };
    expect(await harness.behavior.callRpc("forgeAction", elsewhere)).toEqual({
      status: "conflict",
      detail: "The thread moved to another branch since you looked, so nothing was merged.",
    });
    const unnamed = { ...merge("c0ffee"), expected: { number: 482, head: "c0ffee" } };
    expect(await harness.behavior.callRpc("forgeAction", unnamed)).toMatchObject({
      status: "conflict",
    });
    expect(world.merged ?? []).toEqual([]);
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
    expect(await harness.behavior.callRpc("forgeAction", merge("c0ffee"))).toEqual({
      status: "done",
    });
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

  test("GitHub refusing at merge time (the head moved under it) fails and is not retried", async () => {
    const world = ready();
    world.merge = { answer: "refused" };
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(await harness.behavior.callRpc("forgeAction", merge("c0ffee"))).toMatchObject({
      status: "failed",
      problem: { detail: expect.stringContaining("Head branch was modified") },
    });
    expect(world.merged).toHaveLength(1);
  });

  test("the review page merges a Change by its key", async () => {
    const world = ready();
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(
      await harness.behavior.callRpc("changeForgeAction", {
        key: KEY,
        action: { kind: "merge", method: "merge", base: "main" },
        expected: { number: 482, head: "c0ffee" },
      }),
    ).toEqual({ status: "done" });
    expect(world.merged).toMatchObject([{ body: { merge_method: "merge" } }]);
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

describe("status for other surfaces", () => {
  test("a list row reads a thread once, stays quiet while fresh, and is small", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    world.pullRequests["scott/route-gh"] = [PR];
    const { harness, hostCalls } = await start(world);
    const stop = harness.behavior.experimental_watchRpc("statusForThread", { key: "thread-a" });
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    stop();
    expect(hostCalls("workspace")).toHaveLength(1);
    expect(world.ghCalls).toHaveLength(2); // the branch lookup, then the full read
    const rows = (await harness.behavior.callRpc("statusForThread", {
      keys: ["thread-a"],
    })) as Record<string, unknown>;
    expect(rows["thread-a"]).toMatchObject({
      state: "change",
      pullRequest: { number: 482, state: "draft" },
      line: "Draft",
      chips: [{ label: "Passed" }],
    });
    expect(JSON.stringify(rows["thread-a"]).length).toBeLessThan(2_048);

    // Mounted again within five minutes of the read: nothing more.
    const again = harness.behavior.experimental_watchRpc("statusForThread", { key: "thread-a" });
    await vi.advanceTimersByTimeAsync(10);
    again();
    expect(hostCalls("workspace")).toHaveLength(1);
    // Past five minutes: read once more.
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    const later = harness.behavior.experimental_watchRpc("statusForThread", { key: "thread-a" });
    await vi.advanceTimersByTimeAsync(10);
    later();
    expect(hostCalls("workspace")).toHaveLength(2);
  });
});

describe("a thread whose worktree is gone", () => {
  const status = statusOf;
  const KEY = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";

  test("keeps its last Change's pull request, read by branch with no checkout, until it merges", async () => {
    // Only the clock is fake: GitHub and the hosts answer on real timers.
    vi.useFakeTimers({ toFake: ["Date"] });
    const world = twoHosts();
    world.pullRequests["scott/route-gh"] = [PR];
    const { harness, hostCalls, restart } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(await status(harness, "thread-a")).toMatchObject({
      source: "checkout",
      pullRequest: { number: 482 },
    });
    // A handoff detaches HEAD: the last read before the worktree goes is on no branch.
    world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", { checkedOut: null });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    world.threads["thread-a"]!.removed = true;
    const workspaceReads = hostCalls("workspace").length;
    const ghCalls = world.ghCalls.length;

    vi.setSystemTime(Date.now() + 61_000);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(await status(harness, "thread-a")).toMatchObject({
      state: "change",
      key: KEY,
      branch: "scott/route-gh",
      pullRequest: {
        number: 482,
        title: "Route gh through the checkout host",
        url: "https://github.com/smsunarto/bb-plugins/pull/482",
        state: "draft",
      },
      line: "Draft",
      source: "remembered",
      forge: { state: "read" },
    });
    // GitHub was asked; no host read a checkout.
    expect(world.ghCalls.length).toBeGreaterThan(ghCalls);
    expect(hostCalls("workspace")).toHaveLength(workspaceReads);

    // It merges: the next due read says so.
    world.pullRequests["scott/route-gh"] = [{ ...PR, state: "MERGED", isDraft: false }];
    vi.setSystemTime(Date.now() + 61_000);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(await status(harness, "thread-a")).toMatchObject({
      pullRequest: { number: 482, state: "merged" },
      line: "Merged",
      source: "remembered",
    });
    // A merged pull request is not read again.
    const afterMerge = world.ghCalls.length;
    vi.setSystemTime(Date.now() + 61_000);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(world.ghCalls).toHaveLength(afterMerge);

    // A restart keeps it.
    const next = await restart();
    expect(await status(next, "thread-a")).toMatchObject({
      key: KEY,
      pullRequest: { number: 482, state: "merged" },
      source: "remembered",
    });
  });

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

  test("one recorded on its repository's default branch never takes a pull request from it (BBP-198)", async () => {
    const world = twoHosts();
    world.pullRequests["main"] = [
      { ...PR, number: 299, state: "MERGED", headRefName: "main", baseRefName: "gitops" },
    ];
    world.projects = [
      { id: "proj-1", gitRemoteUrl: "https://github.com/smsunarto/bb-plugins.git" },
    ];
    world.threads["thread-c"] = {
      hostId: "host-a",
      path: "/Users/scott/gone",
      removed: true,
      branchName: "main",
    };
    const { harness } = await start(world);
    // Someone opened #299's link, so its read is stored under main's key.
    const main = "gh:smsunarto/bb-plugins:smsunarto:main";
    await harness.behavior.callRpc("changeDetail", { keys: [main], prNumber: 299 });
    expect(
      JSON.stringify(await harness.behavior.callRpc("changeDetail", { keys: [main] })),
    ).toContain("gitops");
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-c" });
    const reads = world.ghCalls.length;
    expect(await status(harness, "thread-c")).toEqual({ state: "none" });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-c" });
    expect(world.ghCalls.length).toBe(reads);
  });

  test.each([false, true])(
    "backfills a fork PR only when its repository and branch match uniquely (ambiguous: %s)",
    async (ambiguous) => {
      const world = twoHosts();
      const repo = { owner: "smsunarto", name: "bb-plugins" };
      const branch = "scott/route-gh";
      world.projects = [
        { id: "proj-1", gitRemoteUrl: "https://github.com/smsunarto/bb-plugins.git" },
      ];
      world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", {
        github: { repo, headOwner: "contributor" },
      });
      world.pullRequests[branch] = [{ ...PR, headRepositoryOwner: { login: "contributor" } }];
      world.threads["thread-c"] = {
        hostId: "host-a",
        path: "/gone",
        removed: true,
        branchName: branch,
      };
      const { harness } = await start(world);
      const key = "gh:smsunarto/bb-plugins:contributor:scott/route-gh";
      await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
      expect(await status(harness, "thread-a")).toMatchObject({
        key,
        pullRequest: { number: 482 },
      });
      if (ambiguous) {
        world.pullRequests[branch].push({
          ...PR,
          number: 483,
          url: "https://github.com/smsunarto/bb-plugins/pull/483",
        });
        await harness.behavior.callRpc("refreshThread", { threadId: "thread-b" });
        expect(await status(harness, "thread-b")).toMatchObject({
          key: KEY,
          pullRequest: { number: 483 },
        });
      }
      await harness.behavior.callRpc("refreshThread", { threadId: "thread-c" });
      if (ambiguous) expect(await status(harness, "thread-c")).toEqual({ state: "none" });
      else
        expect(await status(harness, "thread-c")).toMatchObject({
          source: "remembered",
          key,
          pullRequest: { number: 482 },
        });
    },
  );

  test("a second fork without a PR makes recovery ambiguous", async () => {
    const { harness } = await start(forkAmbiguityWorld());
    await refresh(harness, "thread-a", "thread-b");
    expect(await status(harness, "thread-a")).toMatchObject({ pullRequest: { number: 482 } });
    expect(await status(harness, "thread-b")).toMatchObject({ line: "Pushed, no pull request" });
    await refresh(harness, "thread-c");
    expect(await status(harness, "thread-c")).toEqual({ state: "none" });
  });

  test("a known same-owner branch with no PR is remembered after checkout removal", async () => {
    const world = twoHosts();
    world.pullRequests["scott/route-gh"] = [];
    world.projects = [
      { id: "proj-1", gitRemoteUrl: "https://github.com/smsunarto/bb-plugins.git" },
    ];
    world.threads["thread-c"] = {
      hostId: "host-a",
      path: "/gone",
      removed: true,
      branchName: "scott/route-gh",
    };
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-b" });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-c" });
    expect(await status(harness, "thread-c")).toMatchObject({
      key: "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh",
      source: "remembered",
      line: "No pull request",
    });
  });

  test("another repository's pull request on the same branch name is never taken", async () => {
    const world = twoHosts();
    world.pullRequests["scott/route-gh"] = [
      {
        ...PR,
        number: 9,
        url: "https://github.com/acme/api/pull/9",
        headRepositoryOwner: { login: "acme" },
      },
    ];
    // host-b's checkout is another repository with a branch of the same name.
    world.hosts["host-b"]!.workspace = workspace("/home/scott/api", {
      github: { repo: { owner: "acme", name: "api" }, headOwner: "acme" },
    });
    world.threads["thread-b"] = { hostId: "host-b", path: "/home/scott/api" };
    world.projects = [
      { id: "proj-1", gitRemoteUrl: "https://github.com/smsunarto/bb-plugins.git" },
      { id: "proj-2", gitRemoteUrl: null },
    ];
    world.threads["thread-c"] = {
      hostId: "host-a",
      path: "/Users/scott/gone",
      removed: true,
      branchName: "scott/route-gh",
    };
    // A project with no remote: no repository to match, so nothing is taken.
    world.threads["thread-e"] = {
      hostId: "host-a",
      path: "/Users/scott/gone-local",
      removed: true,
      branchName: "scott/route-gh",
      projectId: "proj-2",
    };
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-b" });
    expect(await status(harness, "thread-b")).toMatchObject({
      key: "gh:acme/api:acme:scott/route-gh",
      pullRequest: { number: 9 },
    });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-c" });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-e" });
    expect(await status(harness, "thread-c")).toEqual({ state: "none" });
    expect(await status(harness, "thread-e")).toEqual({ state: "none" });
  });

  test("a pull request only the thread's host can read stays current after its checkout goes and the server restarts", async () => {
    const world = twoHosts();
    world.serverAccounts = [];
    delete world.hosts["host-b"];
    delete world.threads["thread-b"];
    world.hosts["host-a"]!.ghAccounts = ["smsunarto"];
    world.hosts["host-a"]!.forgeLive = true;
    world.pullRequests["scott/route-gh"] = [PR];
    const { harness, restart } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(await status(harness, "thread-a")).toMatchObject({
      pullRequest: { number: 482, state: "draft" },
      forge: { state: "read" },
    });
    world.threads["thread-a"]!.removed = true;
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(await status(harness, "thread-a")).toMatchObject({
      source: "remembered",
      forge: { state: "read" },
    });
    world.pullRequests["scott/route-gh"] = [{ ...PR, state: "MERGED", isDraft: false }];
    const next = await restart();
    await next.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(await status(next, "thread-a")).toMatchObject({
      pullRequest: { state: "merged" },
      forge: { state: "read" },
    });
    expect(
      next.inspection.experimental_hostRpcCalls.filter((call) => call.method === "forgeCall"),
    ).not.toHaveLength(0);
  });

  test("a sleeping host elsewhere, even the one that read the repository last, does not hold up the read", async () => {
    const world = twoHosts();
    world.serverAccounts = [];
    for (const id of ["host-a", "host-b"]) {
      world.hosts[id]!.ghAccounts = ["smsunarto"];
      world.hosts[id]!.forgeLive = true;
    }
    world.pullRequests["scott/route-gh"] = [PR];
    const { harness, hostCalls } = await start(world);
    // host-a, first by id among the checkouts, reads the repository first.
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-b" });
    world.threads["thread-b"]!.removed = true;
    world.hosts["host-a"]!.hung = true;
    world.pullRequests["scott/route-gh"] = [{ ...PR, isDraft: false }];
    const before = hostCalls().filter((call) => call.hostId === "host-a").length;

    const started = performance.now();
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-b" });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(await status(harness, "thread-b")).toMatchObject({
      source: "remembered",
      pullRequest: { state: "open" },
      forge: { state: "read" },
    });
    expect(hostCalls().filter((call) => call.hostId === "host-a")).toHaveLength(before);
  });

  test("when the thread's own host sleeps, its row keeps the last pull request and says the read failed", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    world.serverAccounts = [];
    world.hosts["host-a"]!.ghAccounts = ["smsunarto"];
    world.hosts["host-a"]!.forgeLive = true;
    world.pullRequests["scott/route-gh"] = [PR];
    const { harness } = await start(world);
    const first = harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await vi.advanceTimersByTimeAsync(100);
    await first;
    world.threads["thread-a"]!.removed = true;
    world.hosts["host-a"]!.hung = true;
    await vi.advanceTimersByTimeAsync(61_000);
    const done = harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await vi.advanceTimersByTimeAsync(16_000);
    await done;
    expect(await status(harness, "thread-a")).toMatchObject({
      source: "remembered",
      pullRequest: { number: 482, state: "draft" },
      forge: { state: "failed" },
    });
  });
});

describe("writes", () => {
  test("a write the host refuses as stale reports conflict, is not retried, and reloads the checkout", async () => {
    const world = twoHosts();
    world.hosts["host-a"]!.action = { status: "conflict", detail: "scott/route-gh moved." };
    const { harness, hostCalls } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    const reads = hostCalls("workspace").length;
    const result = await harness.behavior.callRpc("vcsAction", {
      threadId: "thread-a",
      action: { kind: "push", branch: "scott/route-gh", force: false, acceptedLoss: [] },
      expected: { head: "0ld", target: "aaa111" },
    });
    expect(result).toEqual({ status: "conflict", detail: "scott/route-gh moved." });
    expect(hostCalls("vcsAction")).toHaveLength(1);
    expect(hostCalls("vcsAction")[0]!.input).toMatchObject({ expected: { head: "0ld" } });
    await vi.waitFor(() => expect(hostCalls("workspace").length).toBeGreaterThan(reads));
  });

  test("a write to a thread whose checkout moved is refused before reaching any host", async () => {
    const world = twoHosts();
    const { harness, hostCalls } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    world.threads["thread-a"] = { hostId: "host-b", path: "/home/scott/bb-plugins" };
    const result = await harness.behavior.callRpc("vcsAction", {
      threadId: "thread-a",
      action: { kind: "pull", accepted: null },
      expected: { head: null, target: "aaa111" },
    });
    expect(result).toMatchObject({ status: "failed", problem: { kind: "moved" } });
    expect(hostCalls("vcsAction")).toHaveLength(0);
  });
});

describe("review page", () => {
  /** Five hosts with a thread's checkout each, and a sixth connected host with none. */
  function sixHosts(): World {
    const world: World = { ...twoHosts(), hosts: {}, threads: {} };
    for (let n = 1; n <= 6; n++) {
      const path = `/srv/h${n}/bb-plugins`;
      world.hosts[`h${n}`] = {
        name: `host-${n}`,
        online: true,
        delayMs: 2_000,
        workspace: workspace(path),
        ghAccounts: [],
      };
      if (n <= 5) world.threads[`t${n}`] = { hostId: `h${n}`, path };
    }
    return world;
  }

  test("opening the page calls only the placement table's hosts, three at a time, and less often once hidden", async () => {
    vi.useFakeTimers();
    const world = sixHosts();
    const { harness, hostCalls } = await start(world);
    // Thread events place each thread; nothing lists hosts.
    for (let n = 1; n <= 5; n++) {
      const read = harness.behavior.callRpc("refreshThread", { threadId: `t${n}` });
      await vi.advanceTimersByTimeAsync(2_500);
      await read;
    }
    const sources = (await harness.behavior.callRpc("pageSources", {})) as {
      hosts: { hostId: string }[];
    };
    expect(sources.hosts.map((host) => host.hostId)).toEqual(["h1", "h2", "h3", "h4", "h5"]);

    world.maxInFlight = 0;
    const before = hostCalls("workspace").length;
    const list = openList(harness);
    // A minute from opening: opening alone moves no row.
    await vi.advanceTimersByTimeAsync(59_000);
    expect(hostCalls("workspace").length).toBe(before);
    await vi.advanceTimersByTimeAsync(15_000);
    const opened = hostCalls("workspace").slice(before);
    expect(new Set(opened.map((call) => call.hostId))).toEqual(
      new Set(["h1", "h2", "h3", "h4", "h5"]),
    );
    expect(world.maxInFlight).toBe(3);

    list.close();
    await vi.advanceTimersByTimeAsync(2_000);
    const hidden = hostCalls("workspace").length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    // Five checkouts, once every five minutes each.
    expect(hostCalls("workspace").length - hidden).toBe(10);
    list.stop();
    expect(hostCalls().some((call) => call.hostId === "h6")).toBe(false);
  });

  test("an account's inbox is read once a minute with the page open, and every other minute without", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    world.inbox = { mine: [], asked: [INBOX_PR] };
    const { harness } = await start(world);
    const list = openList(harness);
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000);
    list.close();
    const reads = world.inboxReads!.length;
    expect(reads).toBeGreaterThanOrEqual(10);
    expect(reads).toBeLessThanOrEqual(12);
    const rows = (await harness.behavior.callRpc("inbox", { keys: ["smsunarto"] })) as Record<
      string,
      { read: { rows: { key: string; asked: boolean; mine: boolean; line: string }[] } }
    >;
    expect(rows.smsunarto!.read.rows).toEqual([
      expect.objectContaining({
        key: "gh:acme/api:acme:fix/retry",
        asked: true,
        mine: false,
        line: "Review requested",
      }),
    ]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(world.inboxReads!.length - reads).toBe(5);
    list.stop();
  });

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
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("an image page from another site is refused; bb's page, same-site pages and curl are not", async () => {
    const world = twoHosts();
    world.pullRequests["scott/route-gh"] = [PR];
    vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
    try {
      const { harness } = await start(world);
      await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
      const key = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";
      const src = "https://github.com/smsunarto/bb-plugins/blob/abc123/docs/a.png?raw=true";
      const path = `/pr-image?${new URLSearchParams({ change: key, src })}`;
      const status = async (site?: string) =>
        (
          await harness.behavior.fetchHttp(
            "GET",
            path,
            site ? { headers: { "sec-fetch-site": site } } : undefined,
          )
        ).status;
      expect(await status("cross-site")).toBe(403);
      expect(world.restReads ?? []).toEqual([]);
      for (const site of [undefined, "same-origin", "same-site", "none"])
        expect(await status(site), site).toBe(302);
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

  test("an image only a second account sees is read as that account, and the repository's reader stays", async () => {
    const world = twoHosts();
    world.serverAccounts = ["smsunarto", "bob"];
    world.pullRequests["scott/route-gh"] = [PR];
    world.fileReaders = ["bob"];
    vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
    try {
      const { harness } = await start(world);
      await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
      expect(world.readAs?.at(-1)).toBe("smsunarto");
      const key = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";
      const src = "https://github.com/smsunarto/bb-plugins/blob/abc123/docs/a.png?raw=true";
      const response = await harness.behavior.fetchHttp(
        "GET",
        `/pr-image?${new URLSearchParams({ change: key, src })}`,
      );
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toContain("raw.githubusercontent.com");
      // The repository is still read as the account that read it, not as the image's.
      world.readAs = [];
      await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
      expect(world.readAs[0]).toBe("smsunarto");
    } finally {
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

  test("a checkout's revision is read from its host once, then served from memory", async () => {
    const world = twoHosts();
    world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", {
      target: { ref: "origin/main", head: "aaa1111", behind: 0, base: null, lastFetched: null },
    });
    world.pullRequests["scott/route-gh"] = [PR];
    const { harness, hostCalls } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    const key = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";
    const detail = (
      (await harness.behavior.callRpc("changeDetail", { keys: [key] })) as Record<string, any>
    )[key];
    expect(detail.revision).toEqual({
      head: "c0ffee",
      base: "aaa1111",
      source: { kind: "host", hostId: "host-a", path: "/Users/scott/bb-plugins" },
    });
    const ask = () => harness.behavior.callRpc("changeFiles", { key, revision: detail.revision });
    expect(await ask()).toMatchObject({ ok: true, files: [{ path: "src/a.ts" }] });
    expect(await ask()).toMatchObject({ ok: true });
    expect(hostCalls("range")).toHaveLength(1);
  });

  test("a connected host that misses the deadline on a range read is slow, and moves the Change to the forge's revision at once", async () => {
    const world = twoHosts();
    world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", {
      target: { ref: "origin/main", head: "aaa1111", behind: 0, base: null, lastFetched: null },
    });
    world.pullRequests["scott/route-gh"] = [PR];
    const { harness } = await start(world, { hostDeadlineMs: 50 });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    const key = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";
    const detail = async () =>
      ((await harness.behavior.callRpc("changeDetail", { keys: [key] })) as Record<string, any>)[
        key
      ];
    const atHost = (await detail()).revision;
    expect(atHost.source.kind).toBe("host");
    world.hosts["host-a"]!.rangeHung = true;
    expect(await harness.behavior.callRpc("changeFiles", { key, revision: atHost })).toMatchObject({
      ok: false,
      problem: { kind: "host-slow", host: "studio-mac", path: "/Users/scott/bb-plugins" },
    });
    expect((await detail()).revision).toEqual({
      head: "c0ffee",
      base: "main",
      source: { kind: "forge", number: 482 },
    });
    // The host answers again: its next checkout read brings the Change back to it.
    world.hosts["host-a"]!.rangeHung = false;
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect((await detail()).revision.source.kind).toBe("host");
  });
});

describe("guide runs on a host that misses range deadlines", () => {
  test("a head that flips between the checkout and the pull request on slow reads runs no endless retries", async () => {
    const world = twoHosts();
    world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", {
      target: { ref: "origin/main", head: "aaa1111", behind: 0, base: null, lastFetched: null },
    });
    // Unpushed local commits: the checkout's head is c0ffee, the pull request's f0f0f0.
    world.pullRequests["scott/route-gh"] = [{ ...PR, headRefOid: "f0f0f0" }];
    const { harness, hostCalls } = await start(world, { hostDeadlineMs: 50 });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    const key = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";
    world.hosts["host-a"]!.rangeHung = true;
    await harness.behavior.callRpc("openGuide", { key });
    const guide = async () =>
      ((await harness.behavior.callRpc("guideForChange", { keys: [key] })) as Record<string, any>)[
        key
      ];
    await vi.waitFor(async () => expect((await guide()).state).toBe("failed"), { timeout: 3000 });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect((await guide()).state).toBe("failed");
    expect(hostCalls("range").length).toBeLessThanOrEqual(2);
  });

  test("with a path review open on the checkout, the server's own opens never retry the failed guide", async () => {
    const world = twoHosts();
    world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", {
      target: { ref: "origin/main", head: "aaa1111", behind: 0, base: null, lastFetched: null },
    });
    world.pullRequests["scott/route-gh"] = [{ ...PR, headRefOid: "f0f0f0" }];
    const { harness, hostCalls } = await start(world, { hostDeadlineMs: 50 });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    const key = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";
    // A path review of the same checkout is open: every read of it reaches the server's guide hook.
    const stop = harness.behavior.experimental_watchRpc("changeDetail", {
      key: pathChangeKey({
        hostId: "host-a",
        path: "/Users/scott/bb-plugins",
        branch: "scott/route-gh",
      }),
    });
    world.hosts["host-a"]!.rangeHung = true;
    await harness.behavior.callRpc("openGuide", { key });
    const guide = async () =>
      ((await harness.behavior.callRpc("guideForChange", { keys: [key] })) as Record<string, any>)[
        key
      ];
    await vi.waitFor(async () => expect((await guide()).state).toBe("failed"), { timeout: 3000 });
    const reads = hostCalls("range").length;
    // A new commit lands and the checkout is read again, hung and not, while the path review
    // stays open. Each read reaches pathReviewsMoved at a head the failure was not tried at;
    // the hook starts only a first run, so the failure waits for Try again or the page.
    world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", {
      target: { ref: "origin/main", head: "aaa1111", behind: 0, base: null, lastFetched: null },
      stacks: [{ key: "scott/route-gh", branches: [branch({ head: "d00d1e5" })] }],
    });
    for (const hung of [false, true, false]) {
      world.hosts["host-a"]!.rangeHung = hung;
      await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
    stop();
    expect(await guide()).toMatchObject({ state: "failed", revision: "c0ffee" });
    expect(reads).toBeLessThanOrEqual(2);
    expect(hostCalls("range").length).toBe(reads);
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

  test("GitHub's review threads come with the pull request read, one item per thread, SlopCop's by its marker", async () => {
    const world = twoHosts();
    world.pullRequests["scott/route-gh"] = [REVIEWED];
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    const review = await reviewOf(harness, KEY);
    expect(review.items.map((item) => [item.id, item.origin])).toEqual([
      ["gh:T1", { kind: "forge", author: "octo", bot: false, slopcop: false }],
      ["gh:T2", { kind: "forge", author: "slopcop-dev", bot: true, slopcop: true }],
    ]);
    expect(review.items[0]).toMatchObject({
      anchor: { path: "src/a.ts", line: 12, head: "c0ffee" },
      replies: [{ id: "C2", author: "smsunarto" }],
    });
    // After the branch lookup, one GitHub call brought the pull request, its checks and its threads.
    expect(world.ghCalls).toEqual(["scott/route-gh", "scott/route-gh"]);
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

  test("drafts and the selection survive a restart and read the same from every client", async () => {
    const world = twoHosts();
    world.pullRequests["scott/route-gh"] = [REVIEWED];
    const { harness, restart } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await harness.behavior.callRpc("saveDraft", {
      key: KEY,
      draft: { id: "d-1", anchor: anchor("src/a.ts", 12), body: "Agreed.", replyTo: "gh:T1" },
    });
    await harness.behavior.callRpc("setSelected", {
      key: KEY,
      ids: ["gh:T1", "gh:T2"],
      selected: true,
    });
    await harness.behavior.callRpc("setSelected", { key: KEY, ids: ["gh:T2"], selected: false });
    const before = await reviewOf(harness, KEY);
    expect(before.selected).toEqual(["gh:T1"]);
    expect(before.drafts).toMatchObject([{ id: "d-1", replyTo: "gh:T1" }]);
    // A second client asks the server, which holds the only copy.
    expect(await reviewOf(harness, KEY)).toEqual(before);
    expect(before.viewer).toEqual({
      login: "smsunarto",
      avatarUrl: "https://github.com/smsunarto.png?size=48",
    });
    const after = await restart();
    // All of it is stored, "You" included, before GitHub is asked again.
    expect(await reviewOf(after, KEY)).toEqual(before);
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

  test("registers the bb review CLI command on startup", async () => {
    const after = (await start(twoHosts())).harness;
    expect(after.inspection.registrations.cli?.name).toBe("review");
  });

  test("author threads get share, reply, watch, and landed tools without report_findings", async () => {
    const world = twoHosts();
    const { harness } = await start(world);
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

    test("two sends with one id reach the agent once, with ids, anchors, bodies, revision and the marker", async () => {
      const { world, harness } = await reviewed();
      await harness.behavior.callRpc("setSelected", { key: KEY, ids: ["gh:T1"], selected: true });
      const [first, second] = await Promise.all([
        send(harness, toAgent("b-1")),
        send(harness, toAgent("b-1")),
      ]);
      expect(first).toMatchObject({ state: "sent", threadId: "thread-a" });
      expect(second).toMatchObject({ state: "sent", threadId: "thread-a" });
      expect(world.messages?.["thread-a"]).toHaveLength(1);
      const text = world.messages!["thread-a"]![0]!;
      expect(text).toContain("gh:T1");
      expect(text).toContain("src/a.ts:12");
      expect(text).toContain("Why not reuse the helper?");
      expect(text).toContain("c0ffee");
      expect(text).toContain("<!-- source-control:batch=b-1 -->");
      expect(text).not.toContain("diff --git");
      // The test checkout's base is its target commit, named as such.
      expect(text).not.toContain("`branch:");
      // A third send with the id is answered from the store.
      expect(await send(harness, toAgent("b-1"))).toMatchObject({ state: "sent" });
      expect(world.messages!["thread-a"]).toHaveLength(1);
      // Sent items leave the selection.
      expect((await reviewOf(harness, KEY)).selected).toEqual([]);
    });

    test("a send whose answer was lost, retried after a restart, finds its marker and sends nothing", async () => {
      const { world, harness, restart } = await reviewed();
      world.sendAs = ["lost"];
      const lost = await send(harness, toAgent("b-2"));
      expect(lost).toMatchObject({ state: "queued", problem: { kind: "failed" } });
      expect(world.messages?.["thread-a"]).toHaveLength(1);
      const after = await restart();
      expect(await send(after, toAgent("b-2"))).toMatchObject({ state: "sent" });
      expect(world.messages!["thread-a"]).toHaveLength(1);
    });

    test("a send cut off mid-call by a restart is found by its marker, not sent again", async () => {
      const { world, harness, restart } = await reviewed();
      world.sendAs = ["hang"];
      void send(harness, toAgent("b-3")).catch(() => undefined);
      await vi.waitFor(() => expect(world.messages?.["thread-a"]).toHaveLength(1));
      // Unloading waits its 5 s grace for the call, then interrupts it.
      const after = await restart();
      const review = (await after.behavior.callRpc("reviewForChange", { keys: [KEY] })) as Record<
        string,
        { batches: View[] }
      >;
      // Startup reconciles stale "sending" batches back to "queued"; retrying finds the marker.
      expect(review[KEY]!.batches[0]).toMatchObject({ id: "b-3", state: "queued" });
      expect(await send(after, toAgent("b-3"))).toMatchObject({ state: "sent" });
      expect(world.messages!["thread-a"]).toHaveLength(1);
    }, 15_000);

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

      test("a reply to a sent comment, sent again, joins its thread before the agent's next answer", async () => {
        const { world, harness } = await reviewed();
        await draft(harness, "d-q");
        await send(harness, toAgent("b-q", [], ["d-q"]));
        await harness.behavior.callAgentTool(
          "source_control_reply",
          { itemId: "you:d-q", body: "It is the shared one." },
          { threadId: "thread-a" },
        );
        await harness.behavior.callRpc("saveDraft", {
          key: KEY,
          draft: {
            id: "d-f",
            anchor: anchor("src/a.ts", 12),
            body: "Which file?",
            replyTo: "you:d-q",
          },
        });
        await send(harness, toAgent("b-f", [], ["d-f"]));
        expect(world.messages!["thread-a"]![1]).toContain("(on `you:d-q`): Which file?");
        const item = (await reviewOf(harness, KEY)).items.find((each) => each.id === "you:d-q")!;
        expect(item.replies.map((each) => [each.body, each.threadId])).toEqual([
          ["It is the shared one.", "thread-a"],
          ["Which file?", null],
        ]);
      });

      test("comments posted to GitHub leave no item behind", async () => {
        const { harness } = await reviewed();
        await draft(harness, "d-g");
        expect(await send(harness, toGitHub("b-g", ["d-g"]))).toMatchObject({ state: "sent" });
        expect((await reviewOf(harness, KEY)).items.map((item) => item.id)).not.toContain(
          "you:d-g",
        );
      });
    });

    test("a refused send stays queued with its problem until an explicit retry sends it", async () => {
      const { world, harness } = await reviewed();
      world.sendAs = ["refuse"];
      expect(await send(harness, toAgent("b-4"))).toMatchObject({
        state: "queued",
        problem: { kind: "failed", detail: "Thread is not reachable" },
      });
      expect(world.messages?.["thread-a"]).toBeUndefined();
      expect(await send(harness, toAgent("b-4"))).toMatchObject({ state: "sent" });
      expect(world.messages!["thread-a"]).toHaveLength(1);
    });

    test("a send to an archived thread unarchives it and reaches the agent", async () => {
      const { world, harness } = await reviewed();
      world.archived = ["thread-a"];
      expect(await send(harness, toAgent("b-arch"))).toMatchObject({
        state: "sent",
        threadId: "thread-a",
      });
      expect(world.archived).toEqual([]);
      expect(world.messages!["thread-a"]).toHaveLength(1);
    });

    test("two GitHub submits with one id post one review pinned to the head, and the drafts go only once it is sent", async () => {
      const { world, harness } = await reviewed();
      await draft(harness, "d-1");
      const [first, second] = await Promise.all([
        send(harness, toGitHub("g-1", ["d-1"])),
        send(harness, toGitHub("g-1", ["d-1"])),
      ]);
      expect(first).toMatchObject({ state: "sent", phase: "posted" });
      expect(second).toMatchObject({ state: "sent" });
      expect(world.reviews?.[REVIEWS]).toHaveLength(1);
      expect(world.reviews![REVIEWS]![0]).toMatchObject({
        commit_id: "c0ffee",
        comments: [{ path: "src/a.ts", line: 12, side: "RIGHT", body: "Use the helper here." }],
      });
      expect(world.reviews![REVIEWS]![0]!.body).toContain("<!-- source-control:batch=g-1 -->");
      expect((await reviewOf(harness, KEY)).drafts).toEqual([]);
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

    test("a pull request that moved since the reader looked takes no review, and the batch fails saying so", async () => {
      const { world, harness } = await reviewed();
      await draft(harness, "d-1");
      world.pullRequests["scott/route-gh"] = [{ ...REVIEWED, headRefOid: "d00d1e" }];
      expect(await send(harness, toGitHub("g-3", ["d-1"]))).toMatchObject({
        state: "failed",
        problem: { kind: "moved", detail: expect.stringContaining("d00d1e") },
      });
      expect(world.reviews?.[REVIEWS] ?? []).toEqual([]);
      expect((await reviewOf(harness, KEY)).drafts).toHaveLength(1);
    });

    test("with no GitHub site the batch stays queued, naming the problem", async () => {
      const world = twoHosts();
      world.serverAccounts = [];
      const { harness } = await start(world);
      await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
      await draft(harness, "d-1");
      const queued = await send(harness, toGitHub("g-4", ["d-1"]));
      expect(queued.state).toBe("queued");
      expect(["no-site", "auth"]).toContain(queued.problem?.kind);
      expect(world.reviews?.[REVIEWS] ?? []).toEqual([]);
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

    test("share_change returns the thread's Change and head as a directive and nothing else", async () => {
      const { harness } = await reviewed();
      expect(
        await harness.behavior.callAgentTool(
          "source_control_share_change",
          {},
          { threadId: "thread-a" },
        ),
      ).toBe(`::source-control{key="${encodeURIComponent(KEY)}" revision="c0ffee"}`);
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

  test("checkoutHosts answers at once while bb's machine list stalls, and the rows carry no icon", async () => {
    const world = twoHosts();
    world.machines = {};
    world.stallMachines = true;
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    const started = performance.now();
    const hosts = (await harness.behavior.callRpc("checkoutHosts", {})) as {
      hosts: { hostId: string; icon?: string }[];
    };
    expect(performance.now() - started).toBeLessThan(500);
    expect(hosts.hosts).toEqual([expect.objectContaining({ hostId: "host-a" })]);
    expect(hosts.hosts[0]).not.toHaveProperty("icon");
  });

  test("checkoutHosts still lists the machines, with no icon, when bb's machine list fails", async () => {
    const world = twoHosts();
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    const hosts = (await harness.behavior.callRpc("checkoutHosts", {})) as {
      hosts: { hostId: string; icon?: string }[];
    };
    expect(hosts.hosts.map(({ hostId }) => hostId)).toEqual(["host-a"]);
    expect(hosts.hosts[0]).not.toHaveProperty("icon");
  });
});

describe("grouped share", () => {
  const ROUTE = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";
  const SECOND = "gh:smsunarto/bb-plugins:smsunarto:scott/second";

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

  test("share_change with targets returns one grouped card at each branch's head", async () => {
    const { harness } = await twoBranches();
    expect(
      await harness.behavior.callAgentTool(
        "source_control_share_change",
        { targets: [{ branch: "scott/route-gh" }, { branch: "scott/second" }] },
        { threadId: "thread-a" },
      ),
    ).toBe(
      groupDirective([
        { key: changeKeySchema.parse(ROUTE), revision: "c0ffee" },
        { key: changeKeySchema.parse(SECOND), revision: "beef01" },
      ]),
    );
  });

  test("share_change with one target returns the single card for it", async () => {
    const { harness } = await twoBranches();
    expect(
      await harness.behavior.callAgentTool(
        "source_control_share_change",
        { targets: [{ branch: "scott/second" }] },
        { threadId: "thread-a" },
      ),
    ).toBe(`::source-control{key="${encodeURIComponent(SECOND)}" revision="beef01"}`);
  });

  test("share_change mid-turn names the branch the thread just committed to, not the answer from before", async () => {
    const { world, harness, checkout } = await twoBranches();
    const host = world.hosts["host-a"]!;
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect((await checkout("thread-a")).branch).not.toBe("scott/second");
    host.workspace.checkedOut = "scott/second";
    expect(
      await harness.behavior.callAgentTool(
        "source_control_share_change",
        {},
        { threadId: "thread-a" },
      ),
    ).toBe(`::source-control{key="${encodeURIComponent(SECOND)}" revision="beef01"}`);
  });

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

  test("Ship all sends the thread one message naming each branch and the head the card showed", async () => {
    const { world, harness } = await twoBranches();
    expect(
      await harness.behavior.callRpc("shipGroup", {
        threadId: "thread-a",
        changes: [
          { key: ROUTE, revision: "c0ffee" },
          { key: SECOND, revision: "beef01" },
        ],
      }),
    ).toEqual({ ok: true });
    const [text] = world.messages!["thread-a"]!;
    expect(text).toContain("ship all\n\nThis came from Ship all");
    expect(text).toContain('"branch": "scott/second"');
    expect(text).toContain('"head": "beef01"');
    expect(text).toContain("source_control_share_change");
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

function addGitBranch(world: World): Branch {
  const git = branch({
    name: "scott/git",
    head: "abc456",
    remote: null,
    status: "unpushed",
    push: "push",
    ahead: 1,
  });
  world.hosts["host-a"]!.checkouts![DOTFILES]!.stacks.push({
    key: git.name,
    branches: [git],
  });
  return git;
}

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
  test("a path is read on the thread's own host and shown as a branch to ship", async () => {
    const world = elsewhere();
    const key = at(DOTFILES);
    const { harness, read, stop, hostCalls, invalidations } = await shown(world, key);
    expect(await read()).toMatchObject({
      reviewable: false,
      row: {
        state: "checkout",
        branch: "scott/zsh",
        key: KEY,
        placement: { hostId: "host-a", hostName: "studio-mac", path: DOTFILES },
      },
    });
    // Placement and local work arrive first, then GitHub confirms Create PR is available.
    expect((await read()).row.forge.read?.value).toBeNull();
    expect(invalidations().filter((tag) => tag === checkoutWorkTag(key))).toHaveLength(3);
    // Only the thread's host was asked, and only for the named path.
    expect(hostCalls("workspace").map((call) => [call.hostId, (call.input as any).path])).toEqual([
      ["host-a", DOTFILES],
    ]);
    // The path joins no list: bb still lists only the checkouts threads are placed on.
    const hosts = (await harness.behavior.callRpc("checkoutHosts", {})) as any;
    expect(JSON.stringify(hosts)).not.toContain(DOTFILES);
    // An unchanged read a minute later announces nothing more.
    const announced = invalidations().length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hostCalls("workspace")).toHaveLength(2);
    expect(invalidations()).toHaveLength(announced);
    stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(hostCalls("workspace")).toHaveLength(2);
  });

  test("once its pull request exists the branch opens as that Change, and a turn's end reads it at once", async () => {
    const world = elsewhere();
    const key = at(DOTFILES, "scott/zsh");
    const { harness, read, stop, hostCalls } = await shown(world, key);
    expect((await read()).reviewable).toBe(false);
    world.pullRequests["scott/zsh"] = [{ ...PR, headRefName: "scott/zsh", headRefOid: "abc123" }];
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thread-a" }),
    } as never);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(
      hostCalls("workspace").filter((call) => (call.input as any).path === DOTFILES),
    ).toHaveLength(2);
    expect(await read()).toMatchObject({ reviewable: true, row: { key: KEY } });
    stop();
  });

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

  test("a read that failed, then a removed checkout, shows no repository rather than the last read", async () => {
    const { world, harness, detail } = await namedOnce();
    const stop = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1_000);
    const host = world.hosts["host-a"]!;
    host.failure = { kind: "failed", message: "index.lock exists" } as never;
    await vi.advanceTimersByTimeAsync(PATH_READ_MS);
    expect(await detail()).toMatchObject({ state: "change", problem: { kind: "failed" } });
    delete host.failure;
    host.checkouts![DOTFILES] = null;
    await vi.advanceTimersByTimeAsync(PATH_READ_MS);
    expect(await detail()).toMatchObject({
      state: "missing",
      problem: { detail: `No git repository bb can read at ${DOTFILES} on studio-mac.` },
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

  test("with the review open, the card follows its checkout away and back whichever reads it first", async () => {
    const { world, harness, read, invalidations } = await namedOnce();
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    const card = harness.behavior.experimental_watchRpc("workAtCheckout", { key: at(DOTFILES) });
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await read()).row.state).toBe("checkout");
    const told = () =>
      invalidations().filter((tag) => tag === checkoutWorkTag(at(DOTFILES))).length;
    const checkout = world.hosts["host-a"]!.checkouts![DOTFILES]!;
    // The review reads it first, on Try again: the card is told too.
    let before = told();
    world.hosts["host-a"]!.checkouts![DOTFILES] = null;
    await harness.behavior.callRpc("refreshChange", { key: PATH_KEY });
    expect(told()).toBe(before + 1);
    expect((await read()).row).toEqual({
      state: "none",
      reason: `No git repository bb can read at ${DOTFILES} on studio-mac.`,
    });
    // Back: the review's read again tells the card it is there.
    before = told();
    world.hosts["host-a"]!.checkouts![DOTFILES] = checkout;
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    await harness.behavior.callRpc("refreshChange", { key: PATH_KEY });
    expect(told()).toBe(before + 1);
    expect((await read()).row).toMatchObject({ state: "checkout", branch: "scott/zsh" });
    // The card's own next read finds nothing new to tell it.
    before = told();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(told()).toBe(before);
    card();
    review();
  });

  test("a card off screen and a review not open are still told when another reader moves their checkout", async () => {
    const { world, harness, detail, invalidations, read } = await namedOnce();
    // The review was shown once; neither it nor the card is on screen now.
    expect((await detail()).state).toBe("change");
    const count = (tag: string) => invalidations().filter((each) => each === tag).length;
    const card = checkoutWorkTag(at(DOTFILES));
    let before = [count(card), count(changeTag(PATH_KEY))];
    const checkout = world.hosts["host-a"]!.checkouts![DOTFILES]!;
    world.hosts["host-a"]!.checkouts![DOTFILES] = null;
    await harness.behavior.callRpc("refreshChange", { key: PATH_KEY });
    expect([count(card), count(changeTag(PATH_KEY))]).toEqual([before[0]! + 1, before[1]! + 1]);
    // Back, read by the card shown again: the review's cache is told too.
    world.hosts["host-a"]!.checkouts![DOTFILES] = checkout;
    before = [count(card), count(changeTag(PATH_KEY))];
    const shownAgain = harness.behavior.experimental_watchRpc("workAtCheckout", {
      key: at(DOTFILES),
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect([count(card), count(changeTag(PATH_KEY))]).toEqual([before[0]! + 1, before[1]! + 1]);
    expect((await read()).row.state).toBe("checkout");
    expect((await detail()).state).toBe("change");
    shownAgain();
  });

  test("a draft on a branch review moves to the new head once a commit is read", async () => {
    const { world, harness, invalidations } = await namedOnce();
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1_000);
    await harness.behavior.callRpc("saveDraft", {
      key: PATH_KEY,
      draft: {
        id: "d-1",
        anchor: { path: "src/a.ts", line: 5, startLine: null, side: "RIGHT", head: "abc123" },
        body: "Keep it lazy.",
        replyTo: null,
      },
    });
    const checkout = world.hosts["host-a"]!.checkouts![DOTFILES]!;
    checkout.stacks[0]!.branches[0] = { ...checkout.stacks[0]!.branches[0]!, head: "abc999" };
    world.hosts["host-a"]!.patches = {
      "src/a.ts":
        "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,2 @@\n-lazy = false\n+lazy = true\n+eager = false\n",
    };
    const told = () => invalidations().filter((tag) => tag === reviewTag(PATH_KEY)).length;
    const before = told();
    await vi.advanceTimersByTimeAsync(PATH_READ_MS);
    // Settled by the read itself, not by a reader asking for the review.
    expect(told()).toBeGreaterThan(before);
    const after = (
      (await harness.behavior.callRpc("reviewForChange", { keys: [PATH_KEY] })) as any
    )[PATH_KEY];
    expect(
      after.drafts.map((draft: any) => [draft.state, draft.anchor.line, draft.anchor.head]),
    ).toEqual([["pending", 6, "abc999"]]);
    review();
  });

  test("after a restart a path Change reads its checkout before it shows, with no card; Try again reads it now", async () => {
    const { world, restart } = await namedOnce();
    const next = await restart();
    const detail = async () =>
      ((await next.behavior.callRpc("changeDetail", { keys: [PATH_KEY] })) as any)[PATH_KEY];
    // The stored read is from the last lifetime: not shown until the checkout is read again.
    expect(await detail()).toEqual({ state: "pending" });
    const stop = next.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await detail()).toMatchObject({ state: "change", revision: { head: "abc123" } });
    stop();
    // Gone, then back: Try again reads it at once rather than waiting for a watch.
    world.hosts["host-a"]!.checkouts![DOTFILES] = null;
    await next.behavior.callRpc("refreshChange", { key: PATH_KEY });
    expect((await detail()).state).toBe("missing");
    world.hosts["host-a"]!.checkouts![DOTFILES] =
      elsewhere().hosts["host-a"]!.checkouts![DOTFILES]!;
    // Pressed again at once, it reads nothing more: Try again reads a Change at most every RETRY_MS.
    expect(await next.behavior.callRpc("refreshChange", { key: PATH_KEY })).toEqual({ ok: true });
    expect((await detail()).state).toBe("missing");
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(await next.behavior.callRpc("refreshChange", { key: PATH_KEY })).toEqual({ ok: true });
    expect((await detail()).state).toBe("change");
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

  test("a pull request's review never resolves to a checkout a card named by path", async () => {
    const world = elsewhere();
    world.pullRequests["scott/zsh"] = [{ ...PR, headRefName: "scott/zsh", headRefOid: "beef01" }];
    const { harness, stop } = await shown(world, at(DOTFILES));
    stop();
    const detail = ((await harness.behavior.callRpc("changeDetail", { keys: [KEY] })) as any)[KEY];
    expect(detail.revision).toMatchObject({ head: "beef01", source: { kind: "forge" } });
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

  test("Ship to main from the card names that checkout and hands its card line back", async () => {
    const world = elsewhere();
    const key = at(DOTFILES);
    const { harness, stop } = await shown(world, key);
    const sent = harness.behavior.callRpc("shipThread", {
      expected: { ...routeTarget, path: DOTFILES, branch: "scott/zsh", head: "abc123" },
      threadId: "thread-a",
      at: key,
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(await sent).toEqual({ ok: true });
    const [text] = world.messages!["thread-a"]!;
    expect(text).toContain(`"checkout": "${DOTFILES}"`);
    expect(text).toContain('"branch": "scott/zsh"');
    expect(text).toContain(`\`::source-control{path="${DOTFILES}"}\``);
    // A card ships only through the thread it names.
    expect(
      await harness.behavior.callRpc("shipThread", {
        expected: routeTarget,
        threadId: "thread-b",
        at: key,
      }),
    ).toEqual({ ok: false, message: "This card names no checkout of this thread's." });
    stop();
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

  test("opening a thread asks its machine once, and GitHub no more than one read takes", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    world.pullRequests["scott/route-gh"] = [PR];
    const { harness, read, hostCalls } = await start(world);
    expect(await read("thread-a")).toEqual({ state: "pending" });
    const stop = watchThread(harness);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await read("thread-a")).toMatchObject({ forge: { read: { value: { number: 482 } } } });
    expect(hostCalls("workspace")).toHaveLength(1);
    // One read: the branch looked up, then its pull request by number.
    expect(world.ghCalls).toHaveLength(2);
    stop();
  });

  test.each(["starting", "creating", "provisioning"])(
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

  test.each(["starting", "creating", "provisioning"])(
    "a card alone on a thread whose environment is %s shows its checkout within seconds of being ready",
    async (status) => {
      vi.useFakeTimers();
      const world = elsewhere();
      world.threads["thread-a"]!.status = status;
      const { read, stop, invalidations } = await shown(world, at(DOTFILES));
      expect(await read()).toEqual({ row: { state: "pending" }, reviewable: false });
      delete world.threads["thread-a"]!.status;
      const before = invalidations().length;
      await vi.advanceTimersByTimeAsync(2_500);
      expect((await read()).row).toMatchObject({ state: "checkout", branch: "scott/zsh" });
      // The thread's other readers were told it is set up too.
      expect(invalidations().slice(before)).toContain("thread:thread-a");
      stop();
    },
  );

  test("a thread glanced at while bb sets it up is read when its turn ends, or at the next glance", async () => {
    vi.useFakeTimers();
    for (const next of ["turn", "glance"] as const) {
      const world = twoHosts();
      world.threads["thread-a"]!.status = "provisioning";
      const { harness, read, hostCalls } = await start(world);
      const glance = async () => {
        const stop = harness.behavior.experimental_watchRpc("statusForThread", { key: "thread-a" });
        await vi.advanceTimersByTimeAsync(1_000);
        stop();
      };
      await glance();
      expect(await read("thread-a")).toEqual({ state: "pending" });
      delete world.threads["thread-a"]!.status;
      if (next === "turn") await emitIdle(harness, "thread-a");
      else await glance();
      await vi.advanceTimersByTimeAsync(1_000);
      expect([next, hostCalls("workspace").length]).toEqual([next, 1]);
    }
  });

  test("an environment whose setup failed says so", async () => {
    const world = twoHosts();
    world.threads["thread-a"]!.status = "error";
    const { harness, read } = await start(world);
    await refresh(harness, "thread-a");
    expect(await read("thread-a")).toEqual({
      state: "none",
      reason: "This thread's environment is error.",
    });
  });

  test("a problem from an earlier visit is left out until the new read ends, and is told if it still stands", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    const host = world.hosts["host-a"]!;
    const { bb, harness, checkout, invalidations } = await start(world);
    host.failure = { code: "failed", message: "git crashed" };
    await tickRefresh(harness, "thread-a");
    expect((await checkout("thread-a")).local.problem).toMatchObject({ kind: "failed" });
    // Read again over a minute later: until the machine answers, that is all bb knows.
    await vi.advanceTimersByTimeAsync(61_000);
    host.delayMs = 1_000;
    const stop = watchThread(harness);
    await vi.advanceTimersByTimeAsync(100);
    expect((await checkout("thread-a")).local).toEqual({ read: null, problem: null });
    // Other surfaces, which start no read, keep what is stored.
    expect(openStore(bb).local("host-a", HOME).problem).toMatchObject({ kind: "failed" });
    const before = invalidations().length;
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await checkout("thread-a")).local.problem).toMatchObject({ kind: "failed" });
    expect(invalidations().slice(before)).toContain("thread:thread-a");
    // While it is watched, a read again in the background never takes the problem off the screen.
    for (let tick = 0; tick < 30; tick += 1) {
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await checkout("thread-a")).local.problem).toMatchObject({ kind: "failed" });
    }
    stop();
  });

  test("a problem still stands when bb can't say where the thread is", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    const { harness, checkout, invalidations } = await start(world);
    world.hosts["host-a"]!.failure = { code: "failed", message: "git crashed" };
    await tickRefresh(harness, "thread-a");
    await vi.advanceTimersByTimeAsync(61_000);
    world.failThreadLookups = 1;
    const before = invalidations().length;
    const stop = watchThread(harness);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await checkout("thread-a")).local.problem).toMatchObject({ kind: "failed" });
    expect(invalidations().slice(before)).toContain("thread:thread-a");
    stop();
  });

  test("a thread nobody watches keeps its list row while its new branch is not recorded", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    world.threads["thread-a2"] = { hostId: "host-a", path: HOME };
    const { harness, read } = await start(world);
    await tickRefresh(harness, "thread-a2");
    const next = branch({ name: "scott/next" });
    world.hosts["host-a"]!.workspace = workspace(HOME, {
      checkedOut: next.name,
      stacks: [{ key: next.name, branches: [next] }],
    });
    await tickRefresh(harness, "thread-a");
    expect(await read("thread-a2")).toEqual({ state: "pending" });
    expect(
      await harness.behavior.callRpc("statusForThread", { keys: ["thread-a2"] }),
    ).toMatchObject({ "thread-a2": { state: "change" } });
    const stop = watchThread(harness, "thread-a2");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await read("thread-a2")).toMatchObject({ branch: "scott/next" });
    stop();
  });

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

  test("a branch an older read lacks is not called missing until the card's own read ends", async () => {
    vi.useFakeTimers();
    const world = elsewhere();
    const host = world.hosts["host-a"]!;
    const zsh = at(DOTFILES, "scott/zsh");
    const git = at(DOTFILES, "scott/git");
    const { harness, stop, invalidations } = await shown(world, zsh);
    stop();
    const work = async (key: string) =>
      ((await harness.behavior.callRpc("workAtCheckout", { keys: [key] })) as Record<string, any>)[
        key
      ].row;
    const open = (key: string) => harness.behavior.experimental_watchRpc("workAtCheckout", { key });
    host.delayMs = 1_000;
    const missing = { state: "none", reason: `scott/git is not a branch in ${DOTFILES}.` };
    // Twice: a card back on screen is told again, though it hears what it heard before.
    for (let visit = 0; visit < 2; visit += 1) {
      const close = open(git);
      await vi.advanceTimersByTimeAsync(100);
      expect(await work(git)).toEqual({ state: "pending" });
      const before = invalidations().length;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await work(git)).toEqual(missing);
      expect(invalidations().slice(before)).toContain(checkoutWorkTag(git));
      close();
      await vi.advanceTimersByTimeAsync(61_000);
    }
    addGitBranch(world);
    const close = open(git);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(await work(git)).toMatchObject({ state: "checkout", branch: "scott/git" });
    close();
  });

  test.each([
    ["is slow", 31_000, { kind: "host-slow" }],
    ["fails", 1_000, { kind: "failed" }],
  ])(
    "a branch an older read lacks is not called missing when the machine %s: the card says that",
    async (_, wait, problem) => {
      vi.useFakeTimers();
      const world = elsewhere();
      const host = world.hosts["host-a"]!;
      const { harness, stop } = await shown(world, at(DOTFILES, "scott/zsh"));
      if (problem.kind === "failed") host.failure = { code: "failed", message: "git crashed" };
      else host.hungPaths = [DOTFILES];
      await vi.advanceTimersByTimeAsync(60_000 + wait);
      stop();
      addGitBranch(world);
      const git = at(DOTFILES, "scott/git");
      const work = async () =>
        (
          (await harness.behavior.callRpc("workAtCheckout", { keys: [git] })) as Record<string, any>
        )[git].row;
      const reads = workspaceReadCount(harness, DOTFILES);
      const close = harness.behavior.experimental_watchRpc("workAtCheckout", { key: git });
      await vi.advanceTimersByTimeAsync(1_000);
      // A slow machine is not asked again yet.
      if (problem.kind === "host-slow") expect(workspaceReadCount(harness, DOTFILES)).toBe(reads);
      expect(await work()).toMatchObject({ state: "checkout", local: { read: null, problem } });
      host.hungPaths = [];
      host.failure = undefined;
      const retry = harness.behavior.callRpc("refreshThread", {
        threadId: "thread-a",
        reprobe: true,
        at: git,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await retry;
      expect(await work()).toMatchObject({ branch: "scott/git", local: { problem: null } });
      close();
    },
  );

  test("a card hears of a pull request read another reader had begun", async () => {
    vi.useFakeTimers();
    const world = elsewhere();
    world.pullRequests["scott/zsh"] = [{ ...PR, headRefName: "scott/zsh" }];
    world.ghDelayMs = 2_000;
    const key = at(DOTFILES);
    const { harness, invalidations } = await start(world);
    // A review page open on the Change.
    const review = harness.behavior.callRpc("refreshChange", { key: KEY });
    await vi.advanceTimersByTimeAsync(100);
    const stop = harness.behavior.experimental_watchRpc("workAtCheckout", { key });
    await vi.advanceTimersByTimeAsync(1_000);
    const forge = async () =>
      ((await harness.behavior.callRpc("workAtCheckout", { keys: [key] })) as Record<string, any>)[
        key
      ].row.forge;
    expect(await forge()).toMatchObject({ read: null, problem: null });
    const before = invalidations().length;
    await vi.advanceTimersByTimeAsync(6_000);
    await review;
    expect(await forge()).toMatchObject({ read: { value: { number: 482 } } });
    expect(invalidations().slice(before)).toContain(checkoutWorkTag(key));
    stop();
  });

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

  test("a card's Try again reads the checkout it names now", async () => {
    vi.useFakeTimers();
    const world = elsewhere();
    const host = world.hosts["host-a"]!;
    host.failure = { code: "failed", message: "git crashed" };
    const key = at(DOTFILES);
    const { harness, read, stop } = await shown(world, key);
    expect((await read()).row.local).toMatchObject({ read: null, problem: { kind: "failed" } });
    host.failure = undefined;
    const retry = harness.behavior.callRpc("refreshThread", {
      threadId: "thread-a",
      reprobe: true,
      at: key,
    });
    await vi.advanceTimersByTimeAsync(100);
    await retry;
    expect((await read()).row).toMatchObject({ branch: "scott/zsh", local: { problem: null } });
    stop();
  });

  test("the other machines' list says which checkouts bb has not read, and hears when it has", async () => {
    vi.useFakeTimers();
    const world = twoHosts();
    const host = world.hosts["host-a"]!;
    host.failure = { code: "failed", message: "git crashed" };
    const { harness, invalidations } = await start(world);
    await tickRefresh(harness, "thread-a");
    const listed = async () =>
      ((await harness.behavior.callRpc("checkoutHosts", {})) as any).hosts[0].checkouts;
    expect(await listed()).toEqual([{ path: HOME, repo: null, unread: true }]);
    host.failure = undefined;
    const before = invalidations().length;
    await tickRefresh(harness, "thread-a");
    expect(await listed()).toEqual([{ path: HOME, repo: "smsunarto/bb-plugins" }]);
    expect(invalidations().slice(before)).toContain(PAGE_SOURCES_TAG);
  });
});

describe("a branch review once a thread works in its checkout", () => {
  test("a path Change no thread works in starts no guide and says why; once one works there, the branch has one review", async () => {
    const { world, harness } = await namedOnce();
    const count = (tag: string) => tagCount(harness, tag);
    const noThread = expect.stringContaining(`No thread works in ${DOTFILES}`);
    // As the page reads it, before anything opens it.
    expect(await guideOf(harness, PATH_KEY)).toMatchObject({
      state: "none",
      problem: { kind: "unavailable", detail: noThread },
    });
    // The review is open before any thread works in the checkout.
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await harness.behavior.callRpc("openGuide", { key: PATH_KEY })).toMatchObject({
      state: "none",
      problem: { kind: "unavailable", detail: noThread },
    });
    expect(world.spawned ?? []).toEqual([]);
    expect((await detailOf(harness, PATH_KEY)).listed).toBeUndefined();
    // A thread is placed there, its checkout read already stored by the card.
    vi.useRealTimers();
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    const before = [count(guideTag(PATH_KEY)), count(changeTag(PATH_KEY))];
    await refresh(harness, "thread-d");
    expect([count(guideTag(PATH_KEY)), count(changeTag(PATH_KEY))]).toEqual([
      before[0]! + 1,
      before[1]! + 1,
    ]);
    // The path review links to the listed Change, which the checkout's thread has.
    expect(await detailOf(harness, PATH_KEY)).toMatchObject({ state: "change", listed: KEY });
    expect(await detailOf(harness, KEY)).toMatchObject({
      state: "change",
      revision: { head: "abc123", source: { kind: "host", path: DOTFILES } },
    });
    // The open review's guide started on the thread's arrival: the listed Change's, the branch's one.
    const handedOver = expect.stringContaining(`A thread works in ${DOTFILES} now`);
    expect((await guideOf(harness, KEY)).state).toBe("running");
    expect(await guideOf(harness, PATH_KEY)).toMatchObject({
      state: "none",
      problem: { kind: "unavailable", detail: handedOver },
    });
    // Opening either review again claims no second run.
    await harness.behavior.callRpc("openGuide", { key: PATH_KEY });
    await harness.behavior.callRpc("openGuide", { key: KEY });
    await harness.behavior.callRpc("rewriteGuide", { key: PATH_KEY });
    await vi.waitFor(() =>
      expect(spawnedGuides(world)).toMatchObject([{ pluginMetadata: { changeKey: KEY } }]),
    );
    expect((await guideOf(harness, PATH_KEY)).state).toBe("none");
    review();
  });

  test("a thread leaving the checkout tells the path review and the cards naming it", async () => {
    const { world, harness, read, detail: shownOnce } = await namedOnce();
    // The review was shown once, so its reader's cache is told.
    expect((await shownOnce()).state).toBe("change");
    const tags = [
      guideTag(PATH_KEY),
      changeTag(PATH_KEY),
      // The listed Change a reader opened from the path review is told as well.
      changeTag(KEY as ChangeKey),
      checkoutWorkTag(at(DOTFILES)),
      // The host lists the checkout only while a thread is placed there.
      hostTag("host-a"),
      PAGE_SOURCES_TAG,
      checkoutThreadsTag("host-a", DOTFILES),
    ];
    vi.useRealTimers();
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    let before = tagCounts(harness, tags);
    await refresh(harness, "thread-d");
    // Arriving: the card can open the listed Change's review now.
    expect(tagCounts(harness, tags)).toEqual(before.map((each) => each + 1));
    expect((await read()).reviewable).toBe(true);
    // Leaving: its worktree is removed, with nothing read.
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES, removed: true };
    before = tagCounts(harness, tags);
    await refresh(harness, "thread-d");
    expect(tagCounts(harness, tags)).toEqual(before.map((each) => each + 1));
    // Back, then deleted in bb: it leaves the checkout as well.
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    await refresh(harness, "thread-d");
    expect((await read()).reviewable).toBe(true);
    before = tagCounts(harness, tags);
    await emitDeleted(harness, "thread-d");
    expect(tagCounts(harness, tags)).toEqual(before.map((each) => each + 1));
    expect((await read()).reviewable).toBe(false);
    expect((await guideOf(harness, PATH_KEY)).problem).toMatchObject({
      kind: "unavailable",
      detail: expect.stringContaining(`No thread works in ${DOTFILES}`),
    });
    const detail = await detailOf(harness, PATH_KEY);
    expect(detail.state).toBe("change");
    expect(detail.listed).toBeUndefined();
    // The card's own thread deleted: its card says so, told though its checkout is read the same.
    const card = checkoutWorkTag(at(DOTFILES));
    const told = tagCount(harness, card);
    await emitDeleted(harness, "thread-a");
    expect(tagCount(harness, card)).toBe(told + 1);
    expect((await read()).row).toEqual({ state: "none", reason: "This thread was deleted." });
    // Leaving opened no guide on the path review.
    expect(world.spawned ?? []).toEqual([]);
  });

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

  test("Send to agent on a path Change offers a thread on another lane of its checkout as one in this checkout", async () => {
    const world = elsewhere();
    const checkout = world.hosts["host-a"]!.checkouts![DOTFILES]!;
    const other = branch({ name: "scott/vim", head: "abc777", remote: null, status: "unpushed" });
    checkout.checkedOut = other.name;
    checkout.stacks.push({ key: other.name, branches: [other] });
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    const { harness, stop } = await shown(world, at(DOTFILES, "scott/zsh"));
    stop();
    vi.useRealTimers();
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-d" });
    expect(
      ((await harness.behavior.callRpc("changeDetail", { keys: [PATH_KEY] })) as any)[PATH_KEY],
    ).toMatchObject({ state: "change", listed: KEY });
    const { targets } = (await harness.behavior.callRpc("agentTargets", {
      key: PATH_KEY,
      opener: "thread-a",
    })) as { targets: { threadId: string; relation: string | null }[] };
    expect(targets.map(({ threadId, relation }) => [threadId, relation])).toEqual([
      ["thread-d", "checkout"],
    ]);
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

  test("after a restart, a thread arriving while the checkout's read is in flight starts the branch's guide once, on the listed Change", async () => {
    const { world, harness: before, restart } = await namedOnce();
    void before;
    const harness = await restart();
    const host = world.hosts["host-a"]!;
    host.delayMs = 60;
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(10);
    // Read but not seen this lifetime: still being read, so nothing runs yet.
    expect(await harness.behavior.callRpc("openGuide", { key: PATH_KEY })).toMatchObject({
      state: "none",
      problem: { kind: "unavailable", detail: `bb is still reading ${DOTFILES}.` },
    });
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    const refreshed = refresh(harness, "thread-d");
    await vi.advanceTimersByTimeAsync(500);
    await refreshed;
    await vi.advanceTimersByTimeAsync(500);
    expect((await guideOf(harness, KEY)).state).toBe("running");
    expect((await guideOf(harness, PATH_KEY)).state).toBe("none");
    await harness.behavior.callRpc("openGuide", { key: KEY });
    expect(
      (world.spawned ?? []).filter((each: any) => each.pluginMetadata?.kind === "guide"),
    ).toMatchObject([{ pluginMetadata: { changeKey: KEY } }]);
    review();
  });

  test("the last thread on a host leaving an open path review opens no guide there", async () => {
    const { world, harness } = await namedOnce();
    vi.useRealTimers();
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-d" });
    await harness.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "thread-a" }),
    } as never);
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await harness.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "thread-d" }),
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(world.spawned ?? []).toEqual([]);
    expect(
      ((await harness.behavior.callRpc("guideForChange", { keys: [PATH_KEY] })) as any)[PATH_KEY],
    ).toMatchObject({ state: "none", problem: { kind: "unavailable" } });
    review();
  });

  test("a second thread in a listed checkout tells only the send tray; a thread bb deletes that was never placed tells nobody", async () => {
    const { world, harness, invalidations } = await namedOnce();
    vi.useRealTimers();
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-d" });
    const count = (tag: string) => invalidations().filter((each) => each === tag).length;
    const wide = [
      hostTag("host-a"),
      PAGE_SOURCES_TAG,
      changeTag(KEY as ChangeKey),
      changeTag(PATH_KEY),
    ];
    const tray = checkoutThreadsTag("host-a", DOTFILES);
    const before = [...wide.map(count), count(tray)];
    world.threads["thread-e"] = { hostId: "host-a", path: DOTFILES };
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-e" });
    expect([...wide.map(count), count(tray)]).toEqual([...before.slice(0, -1), before.at(-1)! + 1]);
    // The tray of a path review reads again on that tag.
    expect(
      sourceControlContract.agentTargets.tags!({ key: PATH_KEY } as never, undefined as never),
    ).toContain(tray);
    const told = invalidations().length;
    for (const id of ["guide-1", "review-2", "elsewhere-3"])
      await harness.behavior.emitThreadEvent("thread.deleted", {
        thread: makeThreadResponse({ id }),
      } as never);
    // Only their PR watches are forgotten: no placement is stored or announced for them.
    expect(
      invalidations()
        .slice(told)
        .filter((tag) => tag.startsWith("thread:")),
    ).toEqual([]);
  });

  test("Send to agent on a path review offers only threads in its checkout, and an opener only on its host and not hidden", async () => {
    const COPY = "/Users/scott/git/dotfiles-copy";
    const world = elsewhere();
    const original = world.hosts["host-a"]!.checkouts![DOTFILES]!;
    world.hosts["host-a"]!.checkouts![COPY] = {
      ...structuredClone(original),
      path: COPY,
      commonDir: `${COPY}/.git`,
    };
    const { harness } = await namedOnce(world);
    vi.useRealTimers();
    const targets = async (opener: string) =>
      (
        (await harness.behavior.callRpc("agentTargets", { key: PATH_KEY, opener })) as {
          targets: { threadId: string; relation: string | null }[];
        }
      ).targets.map(({ threadId, relation }) => [threadId, relation]);
    // No thread in the checkout: the opener answers only from the checkout's host, and only if shown.
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-b" });
    expect(await targets("thread-a")).toEqual([["thread-a", "opener"]]);
    expect(await targets("thread-b")).toEqual([]);
    world.hidden = ["thread-a"];
    expect(await targets("thread-a")).toEqual([]);
    world.hidden = [];
    // A thread on the branch in another checkout is not this checkout's; the one in it is first.
    world.threads["thread-e"] = { hostId: "host-a", path: COPY };
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-e" });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-d" });
    expect(await targets("thread-a")).toEqual([["thread-d", "branch"]]);
    // On the listed Change itself, every thread on the branch is offered.
    const listed = (
      (await harness.behavior.callRpc("agentTargets", { key: KEY })) as {
        targets: { threadId: string }[];
      }
    ).targets.map((each) => each.threadId);
    expect(listed.sort()).toEqual(["thread-d", "thread-e"]);
    // A thread that left the branch since it was read showing it is not offered as on it.
    world.threads["thread-e"] = { hostId: "host-a", path: COPY, removed: true };
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-e" });
    const after = (
      (await harness.behavior.callRpc("agentTargets", { key: KEY })) as {
        targets: { threadId: string; relation: string | null }[];
      }
    ).targets.map(({ threadId, relation }) => [threadId, relation]);
    expect(after).toEqual([["thread-d", "branch"]]);
  });

  test("a checkout's Changes behind their heads ask its host for one range at a time and back off once per wave", async () => {
    const world = elsewhere();
    const checkout = world.hosts["host-a"]!.checkouts![DOTFILES]!;
    const names = ["scott/vim", "scott/tmux", "scott/git"];
    for (const name of names)
      checkout.stacks.push({
        key: name,
        branches: [branch({ name, head: "abc123", remote: null, status: "unpushed" })],
      });
    const { harness, hostCalls } = await namedOnce(world);
    const keys = ["scott/zsh", ...names].map((name) =>
      pathChangeKey({ hostId: "host-a", path: DOTFILES, branch: name }),
    );
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: keys[0]! });
    await vi.advanceTimersByTimeAsync(1_000);
    for (const [index, key] of keys.entries())
      await harness.behavior.callRpc("saveDraft", {
        key,
        draft: {
          id: `d-${index}`,
          anchor: { path: "src/a.ts", line: 1, startLine: null, side: "RIGHT", head: "abc123" },
          body: "Keep it lazy.",
          replyTo: null,
        },
      });
    const host = world.hosts["host-a"]!;
    host.rangeHung = true;
    for (const stack of checkout.stacks)
      stack.branches = stack.branches.map((each) => Object.assign({}, each, { head: "abc999" }));
    const ranges = hostCalls("range").length;
    // The next minute's read finds four Changes behind: one range read goes, and times out.
    await vi.advanceTimersByTimeAsync(90_000);
    expect(hostCalls("range").length - ranges).toBe(1);
    // The review closes, so nothing reads the checkout again: the retry needs no reader.
    review();
    // One wave, one minute's wait: the next try goes in the background a minute later.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hostCalls("range").length - ranges).toBe(2);
  });

  test("a plugin reload stops a checkout's background retries", async () => {
    const { world, harness, hostCalls, restart } = await namedOnce();
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1_000);
    await savePathDraft(harness, "d-1", 1);
    const host = world.hosts["host-a"]!;
    const checkout = host.checkouts![DOTFILES]!;
    host.rangeHung = true;
    checkout.stacks[0]!.branches[0] = { ...checkout.stacks[0]!.branches[0]!, head: "abc999" };
    const ranges = hostCalls("range").length;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(hostCalls("range").length - ranges).toBe(1);
    review();
    await restart();
    // The old instance's host calls are refused once it is gone: only its pending try would be left.
    expect(vi.getTimerCount()).toBe(0);
    // The old instance's retry was due a minute later; the new one has no reader asking.
    await vi.advanceTimersByTimeAsync(SETTLE_BACKOFF_MAX_MS);
    expect(hostCalls("range").length - ranges).toBe(1);
  });

  test("a thread in another checkout of the same branch does not take over a path review", async () => {
    const COPY = "/Users/scott/git/dotfiles-copy";
    const world = elsewhere();
    const original = world.hosts["host-a"]!.checkouts![DOTFILES]!;
    world.hosts["host-a"]!.checkouts![COPY] = {
      ...structuredClone(original),
      path: COPY,
      commonDir: `${COPY}/.git`,
    };
    world.threads["thread-e"] = { hostId: "host-a", path: COPY };
    const { harness, detail } = await namedOnce(world);
    vi.useRealTimers();
    await refresh(harness, "thread-e");
    // The branch's pull request key resolves through the copy...
    expect(await detailOf(harness, KEY)).toMatchObject({
      state: "change",
      revision: { source: { kind: "host", path: COPY } },
    });
    // ...but no thread works in the checkout the path review names.
    expect((await detail()).listed).toBeUndefined();
    const noThread = expect.stringContaining(`No thread works in ${DOTFILES}`);
    expect((await guideOf(harness, PATH_KEY)).problem).toMatchObject({
      kind: "unavailable",
      detail: noThread,
    });
  });

  test("a review open before its checkout was read this lifetime is told when a card reads it", async () => {
    vi.useFakeTimers();
    const { harness } = await start(elsewhere());
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await detailOf(harness, PATH_KEY)).toMatchObject({
      state: "missing",
      problem: { detail: expect.stringContaining(`bb has no read of ${DOTFILES}`) },
    });
    const before = tagCount(harness, changeTag(PATH_KEY));
    const card = harness.behavior.experimental_watchRpc("workAtCheckout", { key: at(DOTFILES) });
    await vi.advanceTimersByTimeAsync(1_000);
    // Told as the host's first thread arrives, and again as the card's read stores the checkout.
    expect(tagCount(harness, changeTag(PATH_KEY))).toBe(before + 2);
    expect((await detailOf(harness, PATH_KEY)).state).toBe("change");
    card();
    review();
  });

  test("a card mounting on a read another reader stored is not told it moved", async () => {
    const { harness, invalidations } = await namedOnce();
    const key = at(DOTFILES, "scott/zsh");
    const card = harness.behavior.experimental_watchRpc("workAtCheckout", { key });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(invalidations().filter((tag) => tag === checkoutWorkTag(key))).toEqual([]);
    card();
  });

  test("a listed checkout's key whose git directory a card also named is that checkout's Change, not a path", async () => {
    const BARE = "/srv/bb.git";
    const WORKTREE = "/srv/bb/wt";
    const world = twoHosts();
    const bare = branch({
      name: "scott/bare",
      head: "bee123",
      remote: null,
      status: "unpushed",
      push: "push",
      ahead: 1,
    });
    world.hosts["host-a"]!.checkouts = {
      [WORKTREE]: workspace(WORKTREE, {
        commonDir: BARE,
        github: null,
        checkedOut: bare.name,
        uncommitted: [],
        stacks: [{ key: bare.name, branches: [bare] }],
      }),
      // A bare repository a card named by its path: read, with no branch of its own.
      [BARE]: workspace(BARE, {
        commonDir: BARE,
        github: null,
        checkedOut: null,
        uncommitted: [],
        stacks: [],
      }),
    };
    world.threads["thread-w"] = { hostId: "host-a", path: WORKTREE };
    const { harness, stop } = await shown(world, at(BARE));
    stop();
    vi.useRealTimers();
    await refresh(harness, "thread-w");
    const key = pathChangeKey({ hostId: "host-a", path: BARE, branch: "scott/bare" });
    // It reads as a path key, but the placement table resolves it.
    expect(parsePathChangeKey(key)).not.toBeNull();
    expect(await detailOf(harness, key)).toMatchObject({
      state: "change",
      revision: { source: { kind: "host", path: WORKTREE } },
    });
    // The worktree's thread writes its guide: nothing says no thread works at the bare path.
    expect(await harness.behavior.callRpc("openGuide", { key })).toMatchObject({
      state: "running",
      problem: null,
    });
  });

  test("the Checkout path a batch names is written as inline code whatever it contains", async () => {
    const odd = "/Users/scott/git/dot`files";
    const world = elsewhere(odd);
    const { harness, stop } = await shown(world, at(odd));
    stop();
    vi.useRealTimers();
    const key = pathChangeKey({ hostId: "host-a", path: odd, branch: "scott/zsh" });
    await savePathDraft(harness, "d-1", 1, "Keep it lazy.", "abc123", key);
    expect(
      await harness.behavior.callRpc("sendBatch", {
        key,
        batch: {
          id: "b-1",
          head: "abc123",
          itemIds: [],
          draftIds: ["d-1"],
          destination: "agent",
          target: { kind: "thread", threadId: "thread-a" },
        },
      }),
    ).toMatchObject({ state: "sent" });
    expect(world.messages!["thread-a"]!.at(-1)).toContain(
      "checked out at ``/Users/scott/git/dot`files`` on `studio-mac`",
    );
  });
});

describe("who hears a thread arrive at a path review's checkout or leave it", () => {
  test("a guide an earlier version stored on a path Change stays hidden behind the hand-over, and never runs there", async () => {
    const { world, harness, restart, bb } = await namedOnce();
    vi.useRealTimers();
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    await refresh(harness, "thread-d");
    const guideKeys = () => spawnedGuides(world).map((each: any) => each.pluginMetadata.changeKey);
    // A failed row, as BBP-189 stored one on the path key while a thread worked there.
    openStore(bb).putGuide(PATH_KEY, {
      state: "failed",
      threadId: null,
      revision: null,
      guide: null,
      problem: { kind: "moved", detail: "The guide run ended without writing a guide." },
      queuedAt: 1,
      startedAt: null,
      files: null,
    });
    // Files marked viewed there stay marked behind the hand-over.
    openStore(bb).setViewed(PATH_KEY, "src/a.ts", "blob-a", true);
    const handedOver = {
      state: "none",
      problem: { kind: "unavailable", detail: expect.stringContaining("A thread works in") },
    };
    expect(await guideOf(harness, PATH_KEY)).toMatchObject(handedOver);
    expect((await guideOf(harness, PATH_KEY)).viewed).toHaveLength(1);
    // Try again from the path review runs the listed Change's guide and still shows the hand-over.
    expect(await harness.behavior.callRpc("rewriteGuide", { key: PATH_KEY })).toMatchObject(
      handedOver,
    );
    expect((await guideOf(harness, KEY)).state).toBe("running");
    await vi.waitFor(() => expect(guideKeys()).toEqual([KEY]));
    // A run left waiting on the path key: after a restart the listed Change's runs instead.
    const store = openStore(bb);
    store.putGuide(KEY as ChangeKey, {
      ...store.guide(KEY as ChangeKey)!,
      state: "done",
      threadId: null,
    });
    expect(store.claimGuide(PATH_KEY, Date.now(), true, null)).toBe(true);
    const next = await restart();
    next.runService("guides");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(guideKeys()).not.toContain(PATH_KEY);
    // Still being read after the restart: no guide of its own either way.
    expect(await guideOf(next, PATH_KEY)).toMatchObject({
      state: "none",
      problem: { kind: "unavailable" },
    });
  });

  test("a run left waiting on a path Change, met unread after a restart, reads the checkout and starts the listed Change's", async () => {
    const { world, harness, restart, bb } = await namedOnce();
    vi.useRealTimers();
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    await refresh(harness, "thread-d");
    expect(openStore(bb).claimGuide(PATH_KEY, Date.now(), false, null)).toBe(true);
    const next = await restart();
    next.runService("guides");
    await vi.waitFor(() =>
      expect(spawnedGuides(world).map((each: any) => each.pluginMetadata.changeKey)).toEqual([KEY]),
    );
    expect(await guideOf(next, PATH_KEY)).toMatchObject({
      state: "none",
      problem: { kind: "unavailable", detail: expect.stringContaining("A thread works in") },
    });
  });

  test("a path review hears when its host's first thread arrives or its last leaves, wherever on the host", async () => {
    const { world, harness, detail } = await namedOnce();
    vi.useRealTimers();
    // A path review on the other host hears none of host-a's moves.
    await refresh(harness, "thread-b");
    const OTHER = pathChangeKey({
      hostId: "host-b",
      path: "/home/scott/bb-plugins",
      branch: "scott/route-gh",
    });
    await detailOf(harness, OTHER);
    const tags = [changeTag(PATH_KEY), guideTag(PATH_KEY), changeTag(OTHER)];
    const count = () => tagCounts(harness, tags);
    expect((await detail()).state).toBe("change");
    let before = count();
    // A second thread at the host's checkout, then the host's one thread moving within it: not told.
    world.threads["thread-e"] = { hostId: "host-a", path: "/Users/scott/bb-plugins" };
    await refresh(harness, "thread-e");
    world.threads["thread-e"] = {
      hostId: "host-a",
      path: "/Users/scott/bb-plugins",
      removed: true,
    };
    await refresh(harness, "thread-e");
    world.threads["thread-a"] = { hostId: "host-a", path: "/Users/scott/elsewhere" };
    await refresh(harness, "thread-a");
    expect(count()).toEqual(before);
    world.threads["thread-a"] = { hostId: "host-a", path: "/Users/scott/bb-plugins" };
    await refresh(harness, "thread-a");
    // thread-a, host-a's only thread, works in another checkout.
    await emitDeleted(harness, "thread-a");
    expect((await detail()).state).not.toBe("change");
    expect(count()).toEqual([before[0]! + 1, before[1]! + 1, before[2]]);
    before = count();
    world.threads["thread-f"] = { hostId: "host-a", path: "/Users/scott/bb-plugins" };
    await refresh(harness, "thread-f");
    expect((await detail()).state).toBe("change");
    expect(count()).toEqual([before[0]! + 1, before[1]! + 1, before[2]]);
    // The host's first thread at the path review's own checkout: told once, as bb lists it.
    await emitDeleted(harness, "thread-f");
    before = count();
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    await refresh(harness, "thread-d");
    expect(count()).toEqual([before[0]! + 1, before[1]! + 1, before[2]]);
  });

  test("a thread arriving with a path review open and the checkout moved reads it once; the host's list hears at the move and from the read, each other reader once", async () => {
    const { world, harness } = await namedOnce();
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    const checkout = world.hosts["host-a"]!.checkouts![DOTFILES]!;
    checkout.uncommitted = [{ path: "notes.txt", kind: "added", staged: false } as never];
    const count = () => tagCounts(harness, ARRIVAL_TAGS);
    const reads = () => workspaceReadCount(harness, DOTFILES);
    const before = [count(), reads()] as const;
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    await refresh(harness, "thread-d");
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The host's list hears twice: as bb lists the checkout, then from the read that moved it.
    expect(count()).toEqual(before[0].map((each, index) => each + (index === 1 ? 2 : 1)));
    expect(reads() - before[1]).toBe(1);
    expect((await guideOf(harness, KEY)).state).toBe("running");
    review();
  });

  test("a thread arriving with a path review open and the checkout unchanged tells each reader once the read ends, and starts the listed guide", async () => {
    const { world, harness } = await namedOnce();
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    world.hosts["host-a"]!.delayMs = 200;
    const tags = [changeTag(PATH_KEY), guideTag(PATH_KEY)];
    const before = tagCounts(harness, tags);
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    await refresh(harness, "thread-d");
    // The read found nothing new, so told nobody: the arrival tells the review once.
    await vi.waitFor(() =>
      expect(tagCounts(harness, tags)).toEqual(before.map((each) => each + 1)),
    );
    await vi.waitFor(() =>
      expect(spawnedGuides(world).map((each: any) => each.pluginMetadata.changeKey)).toEqual([KEY]),
    );
    review();
  });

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

  test("a thread leaving tells its readers at once, without waiting on a read of the checkout", async () => {
    const { world, harness } = await namedOnce();
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    await refresh(harness, "thread-d");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const before = tagCount(harness, changeTag(PATH_KEY));
    world.hosts["host-a"]!.hung = true;
    await emitDeleted(harness, "thread-d");
    expect(tagCount(harness, changeTag(PATH_KEY))).toBe(before + 1);
    review();
  });

  test("a listed Change's send tray hears a second thread leave its checkout", async () => {
    const { world, harness } = await namedOnce();
    vi.useRealTimers();
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    world.threads["thread-e"] = { hostId: "host-a", path: DOTFILES };
    await refresh(harness, "thread-d");
    await refresh(harness, "thread-e");
    const targets = async () =>
      (
        (await harness.behavior.callRpc("agentTargets", { key: KEY })) as {
          targets: { threadId: string }[];
        }
      ).targets
        .map((each) => each.threadId)
        .sort();
    expect(await targets()).toEqual(["thread-d", "thread-e"]);
    const tag = changeThreadsTag(KEY);
    expect(
      sourceControlContract.agentTargets.tags!({ key: KEY } as never, undefined as never),
    ).toContain(tag);
    const before = tagCount(harness, tag);
    world.threads["thread-e"] = { hostId: "host-a", path: DOTFILES, removed: true };
    await refresh(harness, "thread-e");
    expect(tagCount(harness, tag)).toBe(before + 1);
    expect(await targets()).toEqual(["thread-d"]);
  });

  test("a deleted thread's card says it was deleted, though it had no checkout left", async () => {
    const { world, harness, read } = await namedOnce();
    vi.useRealTimers();
    const card = checkoutWorkTag(at(DOTFILES));
    const moved = tagCount(harness, card);
    world.threads["thread-a"] = {
      hostId: "host-a",
      path: "/Users/scott/bb-plugins",
      removed: true,
    };
    await refresh(harness, "thread-a");
    // The card names the thread, not its checkout: told as the thread leaves its own.
    expect((await read()).row.state).toBe("none");
    expect(tagCount(harness, card)).toBe(moved + 1);
    const before = tagCount(harness, card);
    await emitDeleted(harness, "thread-a");
    expect((await read()).row).toEqual({ state: "none", reason: "This thread was deleted." });
    expect(tagCount(harness, card)).toBe(before + 1);
  });

  const seedPendingPathDraft = (
    store: ReturnType<typeof openStore>,
    id: string,
    head: string,
    side: "LEFT" | "RIGHT" = "RIGHT",
  ) =>
    store.putDraft(PATH_KEY, {
      id,
      anchor: { path: "src/a.ts", line: 1, startLine: null, side, head },
      body: `Comment ${id}.`,
      replyTo: null,
      state: "pending",
      createdAt: 1,
      updatedAt: 1,
    });

  const hangRangeAtHead = (world: World, head = "abc999") => {
    const host = world.hosts["host-a"]!;
    host.rangeHung = true;
    const checkout = host.checkouts![DOTFILES]!;
    checkout.stacks[0]!.branches[0] = { ...checkout.stacks[0]!.branches[0]!, head };
  };

  test("a settle stops at the first head it cannot read: one range read per try", async () => {
    const { world, harness, hostCalls, bb } = await namedOnce();
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1_000);
    // Two drafts, at two heads behind the Change's, stored as they were written then.
    const store = openStore(bb);
    seedPendingPathDraft(store, "d-1", "abc000");
    seedPendingPathDraft(store, "d-2", "abc111");
    hangRangeAtHead(world);
    const ranges = hostCalls("range").length;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(hostCalls("range").length - ranges).toBe(1);
    review();
  });

  test("Try again while a settle runs settles right after it, and starts the checkout's back-off over", async () => {
    const { world, harness, hostCalls, bb } = await namedOnce();
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1_000);
    seedPendingPathDraft(openStore(bb), "d-1", "abc000");
    hangRangeAtHead(world);
    const ranges = () => hostCalls("range").length;
    const start = ranges();
    for (let tick = 0; tick < 70 && ranges() === start; tick++)
      await vi.advanceTimersByTimeAsync(1_000);
    // Each range read hangs to its 10s deadline. Away at 10s: the second try at 70s.
    await vi.advanceTimersByTimeAsync(70_500);
    expect(ranges()).toBe(start + 2);
    const retried = harness.behavior.callRpc("refreshChange", { key: PATH_KEY });
    // The second gives up at 80s, and Try again's settle follows at once.
    await vi.advanceTimersByTimeAsync(10_000);
    await retried;
    expect(ranges()).toBe(start + 3);
    // Away at 90s with the back-off started over: the next try two minutes on, not four.
    await vi.advanceTimersByTimeAsync(115_000);
    expect(ranges()).toBe(start + 3);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ranges()).toBe(start + 4);
    review();
  });

  test("a settle with no line to read leaves the checkout's back-off as it was", async () => {
    const { world, harness, hostCalls, bb } = await namedOnce();
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1_000);
    const store = openStore(bb);
    hangRangeAtHead(world);
    seedPendingPathDraft(store, "d-1", "abc000", "RIGHT");
    const ranges = () => hostCalls("range").length;
    const start = ranges();
    // The next minute's read finds d-1 behind: one range read, away; the checkout waits a minute.
    for (let tick = 0; tick < 70 && ranges() === start; tick++)
      await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(11_000);
    // A draft on the old side only settles with nothing read; then a line on the new side is away again.
    store.dropDraft(PATH_KEY, "d-1");
    seedPendingPathDraft(store, "d-2", "abc000", "LEFT");
    await savePathDraft(harness, "d-3", 2, "Now.", "abc999");
    await vi.advanceTimersByTimeAsync(1);
    seedPendingPathDraft(store, "d-4", "abc000", "RIGHT");
    await savePathDraft(harness, "d-5", 2, "Again.", "abc999");
    await vi.advanceTimersByTimeAsync(11_000);
    const away = ranges();
    // Not reset by the settle with nothing to read: the wait doubled to two minutes.
    await vi.advanceTimersByTimeAsync(90_000);
    expect(ranges()).toBe(away);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(ranges()).toBe(away + 1);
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
  for (const open of [1, 2])
    test(`a thread arriving at an unchanged checkout with ${open} path review(s) open reads it once, and their guides start from that read`, async () => {
      const world = elsewhere();
      const git = addGitBranch(world);
      const { harness } = await namedOnce(world);
      const paths = [
        PATH_KEY,
        pathChangeKey({ hostId: "host-a", path: DOTFILES, branch: git.name }),
      ];
      const listed = [KEY, "gh:smsunarto/dotfiles:smsunarto:scott/git"].slice(0, open).toSorted();
      const reviews = paths
        .slice(0, open)
        .map((key) => harness.behavior.experimental_watchRpc("changeDetail", { key }));
      await vi.advanceTimersByTimeAsync(1_000);
      vi.useRealTimers();
      world.hosts["host-a"]!.delayMs = 200;
      const before = workspaceReadCount(harness, DOTFILES);
      world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
      await refresh(harness, "thread-d");
      await vi.waitFor(() =>
        expect(
          spawnedGuides(world)
            .map((each: any) => each.pluginMetadata.changeKey)
            .toSorted(),
        ).toEqual(listed),
      );
      expect(workspaceReadCount(harness, DOTFILES) - before).toBe(1);
      for (const stop of reviews) stop();
    });

  test("a run claimed on arrival while both slots are taken reads the checkout when a slot frees, at the head it has then", async () => {
    const { world, harness, bb } = await namedOnce();
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    const { store, claimed } = seedBusyGuides(bb, ["busy-1", "busy-2"]);
    expect(claimed).toEqual(["busy-1", "busy-2"]);
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    await refresh(harness, "thread-d");
    await vi.waitFor(() => expect(store.guide(KEY as ChangeKey)?.state).toBe("running"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(world.spawned ?? []).toEqual([]);
    // A commit lands while the run waits; no reader has read it yet.
    const checkout = world.hosts["host-a"]!.checkouts![DOTFILES]!;
    checkout.stacks[0]!.branches[0] = { ...checkout.stacks[0]!.branches[0]!, head: "abc999" };
    await emitIdle(harness, "busy-1", "Done.");
    await vi.waitFor(() =>
      expect(world.spawned ?? []).toMatchObject([
        { pluginMetadata: { kind: "guide", changeKey: KEY, revision: "abc999" } },
      ]),
    );
    review();
  });

  test("an arrival that claims runs for several path reviews while both slots are taken resolves the waiting runs once", async () => {
    const world = elsewhere();
    const git = addGitBranch(world);
    const { harness, bb } = await namedOnce(world);
    const reviews = [
      PATH_KEY,
      pathChangeKey({ hostId: "host-a", path: DOTFILES, branch: git.name }),
    ].map((key) => harness.behavior.experimental_watchRpc("changeDetail", { key }));
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    const { store, claimed } = seedBusyGuides(bb, ["busy-1", "busy-2"]);
    expect(claimed).toEqual(["busy-1", "busy-2"]);
    const waiting = Array.from({ length: 4 }, (_, n) => `gh:acme/api:acme:wait-${n}` as ChangeKey);
    for (const key of waiting) expect(store.claimGuide(key, Date.now(), false, null)).toBe(true);
    const asked = runsAtCalls.length;
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    await refresh(harness, "thread-d");
    const listed = [KEY, "gh:smsunarto/dotfiles:smsunarto:scott/git"];
    await vi.waitFor(() =>
      expect(listed.map((key) => store.guide(key as ChangeKey)?.state)).toEqual([
        "running",
        "running",
      ]),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Both claims from the arrival's read are scanned together: each older run is resolved once.
    const resolved = runsAtCalls.slice(asked).filter((key) => waiting.includes(key as ChangeKey));
    expect(resolved.toSorted()).toEqual(waiting.toSorted());
    for (const stop of reviews) stop();
  });

  test.each([
    {
      label: "having no branch checked out",
      breakCheckout: (world: World) => {
        world.hosts["host-a"]!.detachedPaths = [DOTFILES];
      },
      reason: "has no branch checked out",
    },
    {
      label: "no repository",
      breakCheckout: (world: World) => {
        world.hosts["host-a"]!.checkouts![DOTFILES] = null;
      },
      reason: "No git repository",
    },
  ])(
    "a second thread arriving at a checkout already read as $label tells no reader, as nothing they show moved",
    async ({ breakCheckout, reason }) => {
      const { world, harness } = await namedOnce();
      const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
      await vi.advanceTimersByTimeAsync(1_000);
      vi.useRealTimers();
      breakCheckout(world);
      world.threads["thread-x"] = { hostId: "host-a", path: DOTFILES };
      await refresh(harness, "thread-x");
      await new Promise((resolve) => setTimeout(resolve, 100));
      // The first arrival's read found it gone, and the open review says so.
      expect(JSON.stringify(await detailOf(harness, PATH_KEY))).toContain(reason);
      const before = tagCounts(harness, ARRIVAL_TAGS);
      world.threads["thread-e"] = { hostId: "host-a", path: DOTFILES };
      await refresh(harness, "thread-e");
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(tagCounts(harness, ARRIVAL_TAGS)).toEqual(before);
      review();
    },
  );

  test("a thread arriving, deleted, and another arriving within one read tells each reader once per move", async () => {
    const { world, harness } = await namedOnce();
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    world.hosts["host-a"]!.delayMs = 200;
    const before = tagCounts(harness, ARRIVAL_TAGS);
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    const first = refresh(harness, "thread-d");
    await new Promise((resolve) => setTimeout(resolve, 30));
    await emitDeleted(harness, "thread-d");
    await new Promise((resolve) => setTimeout(resolve, 30));
    world.threads["thread-e"] = { hostId: "host-a", path: DOTFILES };
    const second = refresh(harness, "thread-e");
    await Promise.all([first, second]);
    await new Promise((resolve) => setTimeout(resolve, 400));
    // Three moves. The page's hosts hear each at once; the checkout's Changes hear the departure
    // at once and the last arrival once the read ends, and not the first arrival, which left.
    expect(tagCounts(harness, ARRIVAL_TAGS).map((each, index) => each - before[index]!)).toEqual([
      3, 3, 2, 2, 2,
    ]);
    review();
  });

  test("a deleted thread that worked in a checkout tells its cards once", async () => {
    const { harness, read } = await namedOnce();
    vi.useRealTimers();
    await refresh(harness, "thread-a");
    const card = checkoutWorkTag(at(DOTFILES));
    const before = tagCount(harness, card);
    const lookups = cardLookups.length;
    await emitDeleted(harness, "thread-a");
    expect((await read()).row).toEqual({ state: "none", reason: "This thread was deleted." });
    expect(tagCount(harness, card)).toBe(before + 1);
    // Its cards are looked up once: leaving the checkout finds them, and the delete adds no scan.
    expect(cardLookups.slice(lookups)).toEqual(["thread-a"]);
  });

  test("a guide starts from a read of the checkout it reads, not another clone of the branch just read", async () => {
    const { world, harness } = await namedOnce();
    vi.useRealTimers();
    // Clone A of the branch is listed first, so the listed Change reads from it.
    const first = "/A/dotfiles";
    const host = world.hosts["host-a"]!;
    const copy = structuredClone(host.checkouts![DOTFILES]!);
    copy.path = first;
    host.checkouts![first] = copy;
    world.threads["thread-first"] = { hostId: "host-a", path: first };
    await refresh(harness, "thread-first");
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // A commits; then a thread arrives at clone B, whose read says nothing of A.
    copy.stacks[0]!.branches[0]!.head = "abc999";
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    await refresh(harness, "thread-d");
    await vi.waitFor(() => expect(world.spawned ?? []).toHaveLength(1));
    expect(world.spawned![0]!.pluginMetadata).toMatchObject({ changeKey: KEY, revision: "abc999" });
    review();
  });

  test("a run claimed on arrival takes a free slot at once, from the arrival's read, while another run's start is slow", async () => {
    const { world, harness, bb, checkout } = await namedOnce();
    vi.useRealTimers();
    await refresh(harness, "thread-b");
    const prior = (await checkout("thread-b")).key!;
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(openStore(bb).claimGuide(prior, Date.now(), false, null)).toBe(true);
    // The earlier run's start reads a slow host; a slot stays free behind it.
    world.hosts["host-b"]!.delayMs = 800;
    harness.runService("guides");
    await new Promise((resolve) => setTimeout(resolve, 70));
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    await refresh(harness, "thread-d");
    // It waits on nothing: it spawns at the read's head while the earlier start still reads.
    await vi.waitFor(() =>
      expect(
        (world.spawned ?? []).map((each: any) => [
          each.pluginMetadata?.changeKey,
          each.pluginMetadata?.revision,
        ]),
      ).toEqual([[KEY, "abc123"]]),
    );
    await vi.waitFor(() => expect(world.spawned).toHaveLength(2), { timeout: 4_000 });
    review();
  });

  test("a run claimed on arrival starts alongside an older waiting run, not behind its slow start", async () => {
    const { world, harness, bb, checkout } = await namedOnce();
    vi.useRealTimers();
    await refresh(harness, "thread-b");
    const prior = (await checkout("thread-b")).key!;
    const review = harness.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
    await new Promise((resolve) => setTimeout(resolve, 100));
    // An older run waits with no pass running yet; its start reads a slow host.
    expect(openStore(bb).claimGuide(prior, Date.now(), false, null)).toBe(true);
    world.hosts["host-b"]!.delayMs = 800;
    const before = workspaceReadCount(harness, DOTFILES);
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    await refresh(harness, "thread-d");
    // Both take a slot in one pass and start together: the arrival's run spawns first.
    await vi.waitFor(() =>
      expect((world.spawned ?? []).map((each: any) => each.pluginMetadata?.changeKey)).toEqual([
        KEY,
      ]),
    );
    expect(world.spawned![0]!.pluginMetadata).toMatchObject({ revision: "abc123" });
    expect(workspaceReadCount(harness, DOTFILES) - before).toBe(1);
    await vi.waitFor(() => expect(world.spawned).toHaveLength(2), { timeout: 4_000 });
    review();
  });

  test("two guides from one arrival start together, so a slow first spawn holds up neither the other nor its read", async () => {
    const world = elsewhere();
    world.firstSpawnMs = 1_000;
    const git = addGitBranch(world);
    const { harness } = await namedOnce(world);
    const keys = [PATH_KEY, pathChangeKey({ hostId: "host-a", path: DOTFILES, branch: git.name })];
    const reviews = keys.map((key) =>
      harness.behavior.experimental_watchRpc("changeDetail", { key }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const before = workspaceReadCount(harness, DOTFILES);
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    const arrived = refresh(harness, "thread-d");
    await vi.advanceTimersByTimeAsync(100);
    await arrived;
    // Both spawned within 100 ms, though the first spawn answers only after a second.
    expect(
      (world.spawned ?? [])
        .map((each: any) => [each.pluginMetadata.changeKey, each.pluginMetadata.revision])
        .toSorted(),
    ).toEqual([
      ["gh:smsunarto/dotfiles:smsunarto:scott/git", "abc456"],
      [KEY, "abc123"],
    ]);
    expect(workspaceReadCount(harness, DOTFILES) - before).toBe(1);
    for (const stop of reviews) stop();
  });

  test("of two guides from one arrival, the one that waits for a slot reads its checkout when it starts", async () => {
    const world = elsewhere();
    const checkout = world.hosts["host-a"]!.checkouts![DOTFILES]!;
    const git = addGitBranch(world);
    const { harness, bb } = await namedOnce(world);
    const keys = [PATH_KEY, pathChangeKey({ hostId: "host-a", path: DOTFILES, branch: git.name })];
    const reviews = keys.map((key) =>
      harness.behavior.experimental_watchRpc("changeDetail", { key }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    // One slot held by another run.
    expect(seedBusyGuides(bb, ["busy-1"]).claimed).toEqual(["busy-1"]);
    world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
    await refresh(harness, "thread-d");
    await vi.waitFor(() => expect(world.spawned ?? []).toHaveLength(1));
    const first = (world.spawned![0]!.pluginMetadata as { changeKey: string }).changeKey;
    const waiting = first === KEY ? git : checkout.stacks[0]!.branches[0]!;
    // The waiting run's branch moves; then the slot frees.
    waiting.head = "abc999";
    await emitIdle(harness, "busy-1", "Done.");
    await vi.waitFor(() => expect(world.spawned ?? []).toHaveLength(2));
    expect(world.spawned![1]!.pluginMetadata).toMatchObject({ revision: "abc999" });
    for (const stop of reviews) stop();
  });

  test("a host's path reviews hear nothing of a new thread arriving at, or leaving, a second checkout there", async () => {
    const { world, harness, detail } = await namedOnce();
    vi.useRealTimers();
    expect((await detail()).state).toBe("change");
    const tags = [changeTag(PATH_KEY), guideTag(PATH_KEY)];
    const before = tagCounts(harness, tags);
    // thread-a keeps its checkout on host-a; thread-g is the first in another.
    world.threads["thread-g"] = { hostId: "host-a", path: "/Users/scott/elsewhere" };
    await refresh(harness, "thread-g");
    await emitDeleted(harness, "thread-g");
    expect(tagCounts(harness, tags)).toEqual(before);
  });

  describe("runs an earlier version left on path Changes", () => {
    test("a recovery read that returns while a start owns the run leaves the run to that start", async () => {
      const world = elsewhere();
      const { work, leave } = bareWithWorktree(world);
      const { bb, restart } = await namedOnce(world);
      leave(openStore(bb));
      const next = await restart();
      const spawn = deferred<void>();
      let spawns = 0;
      next.sdk.stub("threads.spawn", async (args: any) => {
        if (args.pluginMetadata.changeKey === PATH_KEY) {
          spawns += 1;
          await spawn.promise;
        }
        return makeThreadResponse({ id: `spawned-${spawns}`, status: "active" } as never);
      });
      next.runService("guides");
      await vi.advanceTimersByTimeAsync(100);
      // A thread in the worktree lists the branch; the next scan gives the run a slot.
      world.threads["thread-d"] = { hostId: "host-a", path: work };
      const placed = refresh(next, "thread-d");
      await vi.advanceTimersByTimeAsync(100);
      await placed;
      await next.behavior.callRpc("openGuide", { key: "gh:acme/api:acme:unrelated" });
      await vi.advanceTimersByTimeAsync(100);
      expect(spawns).toBe(1);
      // The thread leaves while the spawn is pending, and the recovery read returns.
      await emitDeleted(next, "thread-d");
      await vi.advanceTimersByTimeAsync(WORKSPACE_DEADLINE_MS + 1_000);
      expect(next.store.guide(PATH_KEY)).toMatchObject({ state: "running", threadId: null });
      spawn.resolve();
      await vi.advanceTimersByTimeAsync(100);
      expect(next.store.guide(PATH_KEY)).toMatchObject({ state: "running", threadId: "spawned-1" });
    });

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

    test("after a restart, runs left on many branches of one checkout settle from one read of it", async () => {
      const { world, restart, bb } = await namedOnce();
      const store = openStore(bb);
      for (let index = 0; index < 24; index += 1)
        expect(
          store.claimGuide(
            pathChangeKey({ hostId: "host-a", path: DOTFILES, branch: `retired-${index}` }),
            Date.now(),
            false,
            null,
          ),
        ).toBe(true);
      world.hosts["host-a"]!.delayMs = 1_000;
      const next = await restart();
      next.runService("guides");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(workspaceReadCount(next, DOTFILES)).toBe(1);
      // Each branch is gone from the checkout, so each run says so rather than waiting.
      expect(
        await guideOf(
          next,
          pathChangeKey({ hostId: "host-a", path: DOTFILES, branch: "retired-0" }),
        ),
      ).toMatchObject({ problem: { kind: "unavailable" } });
      // Every run settled from that read: another restart finds none waiting, so reads nothing.
      const after = await restart();
      after.runService("guides");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(
        after.inspection.experimental_hostRpcCalls.filter((call) => call.method === "workspace"),
      ).toEqual([]);
    });

    test("a run that a pass settles while its recovery read is in flight is not settled again when the read returns", async () => {
      const { world, harness, restart, bb } = await namedOnce();
      vi.useRealTimers();
      world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
      await refresh(harness, "thread-d");
      expect(openStore(bb).claimGuide(PATH_KEY, Date.now(), false, null)).toBe(true);
      world.hosts["host-a"]!.delayMs = 200;
      const next = await restart();
      // The review is open, so the read's landing claims the listed Change's run, and that
      // claim's scan settles the path run before the recovery read's own end.
      const review = next.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
      next.runService("guides");
      await vi.waitFor(() =>
        expect((world.spawned ?? []).map((each: any) => each.pluginMetadata?.changeKey)).toEqual([
          KEY,
        ]),
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      // Told twice: once as the read lands on the review, once as the run hands over. Not a third
      // time when the recovery read ends: the run it was read for is settled already.
      expect(tagCount(next, guideTag(PATH_KEY))).toBe(2);
      review();
    });

    test("a run queued for recovery that another pass settled is dropped: its checkout is not read for it", async () => {
      const { world, restart, bb } = await namedOnce();
      const store = openStore(bb);
      const saved = store.local("host-a", DOTFILES);
      // Two hung checkouts take both of host-a's recovery reads; DOTFILES queues behind them.
      for (const [index, path] of ["/before/1", "/before/2", DOTFILES].entries()) {
        store.setLocal("host-a", path, saved);
        expect(
          store.claimGuide(
            pathChangeKey({ hostId: "host-a", path, branch: "scott/zsh" }),
            10 + index,
            false,
            null,
          ),
        ).toBe(true);
      }
      world.hosts["host-a"]!.hungPaths = ["/before/1", "/before/2"];
      const next = await restart();
      next.runService("guides");
      await vi.advanceTimersByTimeAsync(100);
      expect(workspaceReadCount(next, DOTFILES)).toBe(0);
      // A card reads DOTFILES, and the next pass settles its run: no thread works there.
      const stop = next.behavior.experimental_watchRpc("workAtCheckout", { key: at(DOTFILES) });
      await vi.advanceTimersByTimeAsync(200);
      stop();
      expect(workspaceReadCount(next, DOTFILES)).toBe(1);
      await next.behavior.callRpc("openGuide", { key: "gh:acme/api:acme:another" });
      await vi.advanceTimersByTimeAsync(200);
      const before = tagCount(next, guideTag(PATH_KEY));
      // The hung reads give up and free their turns: the queued checkout is not read, nor told again.
      await vi.advanceTimersByTimeAsync(WORKSPACE_DEADLINE_MS + 1_000);
      expect([
        workspaceReadCount(next, DOTFILES),
        tagCount(next, guideTag(PATH_KEY)) - before,
      ]).toEqual([1, 0]);
    });

    test("a run queued for recovery that another pass settled starts no guide when a thread arrives before its turn", async () => {
      const { world, bb, restart } = await namedOnce();
      const store = openStore(bb);
      const saved = store.local("host-a", DOTFILES);
      const pathKey = (path: string) =>
        pathChangeKey({ hostId: "host-a", path, branch: "scott/zsh" });
      ["/a/hung1", "/a/hung2", DOTFILES].forEach((path, index) => {
        store.setLocal("host-a", path, saved);
        expect(store.claimGuide(pathKey(path), 100 + index, false, null)).toBe(true);
      });
      world.hosts["host-a"]!.hungPaths = ["/a/hung1", "/a/hung2"];
      const next = await restart();
      next.runService("guides");
      await vi.advanceTimersByTimeAsync(300);
      // Read through the review's Try again; the next pass settles the run, as no thread works there.
      await next.behavior.callRpc("refreshChange", { key: PATH_KEY });
      await next.behavior.callRpc("openGuide", { key: "gh:acme/api:acme:unrelated" });
      await vi.advanceTimersByTimeAsync(100);
      // A thread arrives with the review closed, then the hung reads give up.
      world.threads["new-arrival"] = { hostId: "host-a", path: DOTFILES };
      const arrived = refresh(next, "new-arrival");
      await vi.advanceTimersByTimeAsync(1_000);
      await arrived;
      await vi.advanceTimersByTimeAsync(WORKSPACE_DEADLINE_MS + 100);
      expect(world.spawned ?? []).toEqual([]);
    });

    test("after a restart, hung recovery reads on one host hold up neither an ordinary start, another host's recovery, nor the next checkout's turn", async () => {
      const { world, harness, restart, bb, checkout } = await namedOnce();
      vi.useRealTimers();
      await refresh(harness, "thread-b");
      const store = openStore(bb);
      const route = (await checkout("thread-b")).key!;
      const saved = store.local("host-a", DOTFILES);
      const paths = ["/a/hung1", "/a/hung2", "/a/next", "/b/other"];
      paths.forEach((path, index) => {
        const hostId = index < 3 ? "host-a" : "host-b";
        store.setLocal(hostId, path, saved);
        expect(
          store.claimGuide(
            pathChangeKey({ hostId, path, branch: "scott/zsh" }),
            100 + index,
            false,
            null,
          ),
        ).toBe(true);
      });
      expect(store.claimGuide(route, 105, false, null)).toBe(true);
      world.hosts["host-a"]!.hungPaths = paths.slice(0, 2);
      vi.useFakeTimers();
      const next = await restart();
      next.runService("guides");
      const read = () =>
        next.inspection.experimental_hostRpcCalls
          .filter((call) => call.method === "workspace")
          .map((call) => (call.input as { path?: string }).path);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(read()).toEqual(expect.arrayContaining([paths[0], paths[1], paths[3]]));
      expect(read()).not.toContain(paths[2]);
      expect((world.spawned ?? []).map((each: any) => each.pluginMetadata?.changeKey)).toContain(
        route,
      );
      // A hung read gives up at its deadline, and host-a's next checkout takes its turn, once.
      await vi.advanceTimersByTimeAsync(WORKSPACE_DEADLINE_MS + 1_000);
      expect(read().filter((path) => path === paths[2])).toHaveLength(1);
      expect(read().filter((path) => paths.includes(path!))).toHaveLength(paths.length);
    });

    test("after a restart, runs left on many path Changes of one host read their checkouts a few at a time", async () => {
      const { world, restart, bb } = await namedOnce();
      const store = openStore(bb);
      const saved = store.local("host-a", DOTFILES);
      const paths = Array.from({ length: 24 }, (_, index) => `/Users/scott/git/clone${index}`);
      for (const path of paths) {
        store.setLocal("host-a", path, saved);
        const key = pathChangeKey({ hostId: "host-a", path, branch: "scott/zsh" });
        expect(store.claimGuide(key, Date.now(), false, null)).toBe(true);
      }
      world.hosts["host-a"]!.delayMs = 5_000;
      const next = await restart();
      next.runService("guides");
      await vi.advanceTimersByTimeAsync(100);
      // Not all at once: a few at a time.
      expect(world.maxInFlight).toBeGreaterThan(0);
      expect(world.maxInFlight).toBeLessThanOrEqual(2);
      // Each is read once, in its turn: none is left waiting.
      await vi.advanceTimersByTimeAsync((paths.length / 2) * 5_000 + 1_000);
      expect(world.maxInFlight).toBeLessThanOrEqual(2);
      const read = next.inspection.experimental_hostRpcCalls
        .filter((call) => call.method === "workspace")
        .map((call) => (call.input as { path?: string }).path)
        .filter((path) => path?.startsWith("/Users/scott/git/clone"));
      expect(read.toSorted()).toEqual(paths.toSorted());
    });

    test("after a restart, a run left on a path Change whose host hangs holds up neither another host's run nor its own hand-over", async () => {
      const { world, harness, restart, bb, checkout } = await namedOnce();
      vi.useRealTimers();
      world.threads["thread-d"] = { hostId: "host-a", path: DOTFILES };
      await refresh(harness, "thread-d");
      await refresh(harness, "thread-b");
      const store = openStore(bb);
      // The older run, left on the path key; then a run on host-b's Change.
      expect(store.claimGuide(PATH_KEY, Date.now() - 1_000, false, null)).toBe(true);
      const route = (await checkout("thread-b")).key!;
      expect(store.claimGuide(route, Date.now(), false, null)).toBe(true);
      world.hosts["host-a"]!.hungPaths = [DOTFILES];
      vi.useFakeTimers();
      const next = await restart();
      next.runService("guides");
      const guideKeys = () =>
        spawnedGuides(world).map((each: any) => each.pluginMetadata.changeKey);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(guideKeys()).toEqual([route]);
      // More passes of the pump while the path read hangs: the row still settles once.
      const before = tagCount(next, guideTag(PATH_KEY));
      next.runService("guides");
      next.runService("guides");
      await vi.advanceTimersByTimeAsync(1_000);
      // The path read gives up at its deadline; the listed Change's run starts from it, not after another.
      await vi.advanceTimersByTimeAsync(WORKSPACE_DEADLINE_MS);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(guideKeys()).toEqual([route, KEY]);
      // Told once, as the row hands over: no second pass settles it again.
      expect(tagCount(next, guideTag(PATH_KEY)) - before).toBe(1);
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

  test("reads from every other surface start no run; two opens at once start one hidden run", async () => {
    const { world, harness } = await opened(1);
    const key = keyOf(1);
    await harness.behavior.callRpc("guideForChange", { keys: [key] });
    await harness.behavior.callRpc("changeDetail", { keys: [key] });
    await harness.behavior.callRpc("reviewForChange", { keys: [key] });
    await harness.behavior.callRpc("changeForThread", { keys: ["t1"] });
    await harness.behavior.callRpc("statusForThread", { keys: ["t1"] });
    expect(await guideOf(harness, key)).toMatchObject({ state: "none", phase: "none" });
    expect(world.spawned ?? []).toEqual([]);

    const [one, two] = (await Promise.all([
      harness.behavior.callRpc("openGuide", { key }),
      harness.behavior.callRpc("openGuide", { key }),
    ])) as GuideView[];
    expect([one!.state, two!.state]).toEqual(["running", "running"]);
    await vi.waitFor(() => expect(world.spawned).toHaveLength(1));
    await harness.behavior.callRpc("openGuide", { key });
    expect(world.spawned).toHaveLength(1);
    const run = world.spawned![0]!;
    expect(run).toMatchObject({
      visibility: "hidden",
      providerId: "claude-code",
      model: "claude-opus-5-6",
      pluginMetadata: { kind: "guide", changeKey: key, revision: "c0ffee" },
      environment: { type: "reuse", environmentId: "env-t1" },
    });
    // The file list with stats; the agent reads the diff itself.
    expect(run.prompt).toContain("`src/a.ts` (modified, +2 −1)");
    expect(run.prompt).toContain("git diff aaa111...c0ffee");
    expect(run.prompt).not.toContain("@@");
    expect(await guideOf(harness, key)).toMatchObject({
      state: "running",
      phase: "writing",
      threadId: run.id,
      revision: "c0ffee",
    });
  });

  test("three Changes opened at once: two run, the third waits in order until a slot frees", async () => {
    const { world, harness } = await opened(3);
    // The first start's spawn is held: it owns a slot but has no thread yet.
    world.firstSpawnMs = 300;
    for (const n of [1, 2, 3]) await harness.behavior.callRpc("openGuide", { key: keyOf(n) });
    await vi.waitFor(() => expect(world.spawned).toHaveLength(2));
    expect(
      world.spawned!.map((run) => (run.pluginMetadata as { changeKey: string }).changeKey),
    ).toEqual([keyOf(1), keyOf(2)]);
    // Both wait for a thread; only the third waits for a slot.
    expect(await guideOf(harness, keyOf(1))).toMatchObject({ phase: "waiting", queued: false });
    expect(await guideOf(harness, keyOf(3))).toMatchObject({
      state: "running",
      phase: "waiting",
      queued: true,
    });
    await vi.waitFor(async () =>
      expect(await guideOf(harness, keyOf(1))).toMatchObject({ phase: "writing" }),
    );
    expect(await guideOf(harness, keyOf(1))).not.toHaveProperty("queued");
    await write(harness, world.spawned![0]!.id, [
      { title: "All", files: ["src/a.ts", "src/b.ts"] },
    ]);
    await vi.waitFor(() => expect(world.spawned).toHaveLength(3));
    expect(await guideOf(harness, keyOf(3))).toMatchObject({ phase: "writing" });
  });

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

  test("a failure an earlier version stored as a moved checkout reads as a run that stopped", async () => {
    const { harness, bb } = await opened(1);
    openStore(bb).putGuide(keyOf(1) as ChangeKey, {
      state: "failed",
      threadId: "guide-old",
      revision: "c0ffee",
      guide: null,
      problem: { kind: "moved", detail: "The guide run ended without writing a guide." },
      queuedAt: 1,
      startedAt: 1,
      files: [],
    });
    expect((await guideOf(harness, keyOf(1))).problem).toEqual({
      kind: "failed",
      site: "bb",
      detail: "The guide run stopped without writing a guide or saying why.",
    });
  });

  test("a failed guide is tried again once the head moves, and only then", async () => {
    const { world, harness } = await opened(1);
    const key = keyOf(1);
    await harness.behavior.callRpc("openGuide", { key });
    await vi.waitFor(() => expect(world.spawned).toHaveLength(1));
    await emitIdle(harness, world.spawned![0]!.id, "Quota reached.");
    expect(await guideOf(harness, key)).toMatchObject({ state: "failed", revision: "c0ffee" });
    // The same head: opening again does not retry.
    expect(await harness.behavior.callRpc("openGuide", { key })).toMatchObject({
      phase: "failed",
    });
    expect(world.spawned).toHaveLength(1);

    pushHead(world, "d00d1e");
    await refresh(harness, "t1");
    await Promise.all([
      harness.behavior.callRpc("openGuide", { key }),
      harness.behavior.callRpc("openGuide", { key }),
    ]);
    await vi.waitFor(() => expect(world.spawned).toHaveLength(2));
    expect(world.spawned![1]!.pluginMetadata).toMatchObject({ revision: "d00d1e" });
    expect(await guideOf(harness, key)).toMatchObject({
      state: "running",
      phase: "writing",
      problem: null,
    });
    await harness.behavior.callRpc("openGuide", { key });
    expect(world.spawned).toHaveLength(2);
  });

  test("a head that lands while a run is in flight leaves the failure until the page opens again", async () => {
    const { world, harness } = await opened(1);
    const key = keyOf(1);
    await harness.behavior.callRpc("openGuide", { key });
    await vi.waitFor(() => expect(world.spawned).toHaveLength(1));
    // A commit lands while the run reads c0ffee; the claim is held, so the open starts nothing.
    pushHead(world, "d00d1e");
    await refresh(harness, "t1");
    expect(await harness.behavior.callRpc("openGuide", { key })).toMatchObject({
      phase: "writing",
    });
    // The run stops without a guide: it stays failed with its reason; the server starts nothing.
    await emitIdle(harness, world.spawned![0]!.id, "Quota reached.");
    expect(await guideOf(harness, key)).toMatchObject({
      state: "failed",
      revision: "c0ffee",
      problem: { detail: expect.stringContaining("Quota reached.") },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(world.spawned).toHaveLength(1);
    // The page opens again, at d00d1e: a normal claim runs it.
    expect(await harness.behavior.callRpc("openGuide", { key })).toMatchObject({
      state: "running",
    });
    await vi.waitFor(() => expect(world.spawned).toHaveLength(2));
    expect(world.spawned![1]!.pluginMetadata).toMatchObject({ revision: "d00d1e" });
  });

  test("a Change with no files starts no run and shows no failure, until a head with files", async () => {
    const world = changes(1);
    world.hosts.h1!.files = [];
    const { harness } = await start(world);
    await refresh(harness, "t1");
    const key = keyOf(1);
    await harness.behavior.callRpc("openGuide", { key });
    await vi.waitFor(async () =>
      expect(await guideOf(harness, key)).toMatchObject({
        state: "none",
        phase: "none",
        problem: null,
      }),
    );
    // The same head: the settled row is not claimed again.
    expect(await harness.behavior.callRpc("openGuide", { key })).toMatchObject({
      state: "none",
      phase: "none",
      revision: "c0ffee",
    });
    expect(world.spawned ?? []).toEqual([]);

    // A commit with files: the next open writes a guide for it.
    pushHead(world, "d00d1e", [file("src/a.ts", "a")]);
    await refresh(harness, "t1");
    await harness.behavior.callRpc("openGuide", { key });
    await vi.waitFor(() => expect(world.spawned).toHaveLength(1));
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

  test("a run is given the head the checkout has now, not the last one stored", async () => {
    const { world, harness } = await opened(1);
    // The branch moved since the server last read it, and nothing has read it again.
    pushHead(world, "d00d1e");
    await harness.behavior.callRpc("openGuide", { key: keyOf(1) });
    await vi.waitFor(() => expect(world.spawned).toHaveLength(1));
    expect(world.spawned![0]!.pluginMetadata).toMatchObject({ revision: "d00d1e" });
    expect(await guideOf(harness, keyOf(1))).toMatchObject({ revision: "d00d1e" });
  });

  test("with its host away and no pull request, a checkout's Change keeps its last revision, files, guide and marks", async () => {
    const { world, harness } = await opened(1);
    const key = keyOf(1);
    const before = await detailOf<{ revision: ReviewRevision | null; problem: unknown }>(
      harness,
      key,
    );
    await harness.behavior.callRpc("changeFiles", { key, revision: before.revision });
    await harness.behavior.callRpc("openGuide", { key });
    await vi.waitFor(() => expect(world.spawned).toHaveLength(1));
    await write(harness, world.spawned![0]!.id, [
      { title: "All", files: ["src/a.ts", "src/b.ts"] },
    ]);
    await harness.behavior.callRpc("setViewed", {
      key,
      path: "src/a.ts",
      blob: blob("a"),
      viewed: true,
    });

    world.hosts.h1!.online = false;
    await refresh(harness, "t1");
    const after = await detailOf<{ revision: ReviewRevision | null; problem: unknown }>(
      harness,
      key,
    );
    expect(after.problem).toMatchObject({ kind: "host-offline" });
    expect(after.revision).toEqual(before.revision);
    expect(
      await harness.behavior.callRpc("changeFiles", { key, revision: after.revision }),
    ).toMatchObject({ ok: true, files: [{ path: "src/a.ts" }, { path: "src/b.ts" }] });
    expect(await guideOf(harness, key)).toMatchObject({
      state: "done",
      viewed: [{ path: "src/a.ts", blob: blob("a") }],
    });
  });

  describe("slots", () => {
    test("runs that cannot start hand their slots down the list without resolving the rest again", async () => {
      const { harness, bb } = await opened(1);
      const store = openStore(bb);
      // Changes bb has no commits for: each start settles without a thread.
      const keys = Array.from({ length: 24 }, (_, n) => `gh:acme/api:acme:gone-${n}` as ChangeKey);
      for (const [n, key] of keys.entries())
        expect(store.claimGuide(key, n, false, null)).toBe(true);
      const asked = runsAtCalls.length;
      harness.runService("guides");
      await vi.waitFor(() =>
        expect(keys.map((key) => store.guide(key)?.state)).toEqual(keys.map(() => "failed")),
      );
      // One scan resolves each once; freed slots take the next from that scan's list.
      expect(runsAtCalls.length - asked).toBe(keys.length);
    });

    test("a slot freed by a start that took none goes to the next run while another start still spawns", async () => {
      const { world, harness, bb } = await opened(3);
      // The oldest has no files; the second's spawn is held.
      world.hosts.h1!.files = [];
      const store = openStore(bb);
      for (const n of [1, 2, 3])
        expect(store.claimGuide(keyOf(n) as ChangeKey, n, false, null)).toBe(true);
      const gate = deferred();
      const reached = deferred();
      harness.sdk.stub("threads.spawn", async (args: any) => {
        const key = args.pluginMetadata.changeKey;
        if (key === keyOf(2)) {
          reached.resolve();
          await gate.promise;
        }
        (world.spawned ??= []).push({ id: key, ...args });
        return makeThreadResponse({ id: key, status: "active" } as never);
      });
      harness.runService("guides");
      await reached.promise;
      try {
        await vi.waitFor(() => expect(store.guide(keyOf(1) as ChangeKey)?.state).toBe("none"));
        await vi.waitFor(
          () => expect((world.spawned ?? []).map((run) => run.id)).toEqual([keyOf(3)]),
          { timeout: 500 },
        );
      } finally {
        gate.resolve();
      }
      await vi.waitFor(() => expect(world.spawned).toHaveLength(2));
    });

    test("a run given a slot that cannot start hands the slot to the next waiting run at once", async () => {
      const { world, harness, bb } = await opened(3);
      // The oldest Change has no files, so its run settles without a thread.
      world.hosts.h1!.files = [];
      const store = openStore(bb);
      for (const n of [1, 2, 3])
        expect(store.claimGuide(keyOf(n) as ChangeKey, n, false, null)).toBe(true);
      harness.runService("guides");
      await vi.waitFor(() =>
        expect(
          (world.spawned ?? []).map(
            (run) => (run.pluginMetadata as { changeKey: string }).changeKey,
          ),
        ).toEqual([keyOf(2), keyOf(3)]),
      );
      expect(await guideOf(harness, keyOf(1))).toMatchObject({ state: "none" });
    });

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

test("the Change's detail and its thread's row derive one status: pushed with no pull request, then ahead", async () => {
  const { changeState, summarize } = await import("../core/status.ts");
  const world = twoHosts();
  const { harness, read } = await start(world);
  const key = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";
  const both = async () => {
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    const detail = (
      (await harness.behavior.callRpc("changeDetail", { keys: [key] })) as Record<
        string,
        { status: unknown }
      >
    )[key]!;
    return { card: detail.status, strip: changeState(summarize(await read("thread-a"))!) };
  };
  let seen = await both();
  expect(seen.card).toEqual(seen.strip);
  expect(seen.card).toMatchObject({ label: "Pushed", noPullRequest: true });
  world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", {
    stacks: [
      {
        key: "scott/route-gh",
        branches: [branch({ status: "ahead", push: "push", ahead: 1 })],
      },
    ],
  });
  seen = await both();
  expect(seen.card).toEqual(seen.strip);
  expect(seen.card).toMatchObject({ label: "Unpushed" });
});

describe("guide model settings", () => {
  test("guide runs use claude-opus-5-6 on claude-code when guideModel is blank, and respect custom provider/model settings", async () => {
    const file = (path: string, tag: string) => makeChangeFile(path, { blob: tag.repeat(40) });
    const keyOf = (n: number) => `gh:smsunarto/bb-plugins:smsunarto:scott/gm${n}`;
    const world: World = { ...twoHosts(), hosts: {}, threads: {} };
    for (let n = 1; n <= 3; n++) {
      const path = `/srv/gm${n}/bb-plugins`;
      const only = branch({
        name: `scott/gm${n}`,
        remote: { ref: `origin/scott/gm${n}`, name: `scott/gm${n}` },
      });
      world.hosts[`h${n}`] = {
        name: `host-${n}`,
        online: true,
        workspace: workspace(path, {
          checkedOut: only.name,
          stacks: [{ key: only.name, branches: [only] }],
        }),
        ghAccounts: [],
        files: [file("src/a.ts", "a")],
      };
      world.threads[`t${n}`] = { hostId: `h${n}`, path };
    }
    const { harness } = await start(world);
    for (let n = 1; n <= 3; n++)
      await harness.behavior.callRpc("refreshThread", { threadId: `t${n}` });
    const finish = (threadId: string, title: string) =>
      harness.behavior.callAgentTool(
        "source_control_write_guide",
        {
          summary: "Summary.",
          groups: [{ title, intro: "Intro.", files: [{ path: "src/a.ts" }] }],
        },
        { threadId },
      );

    // Saved claude-code with an empty guideModel still defaults to the latest Opus.
    await harness.behavior.setSettings({ guideProvider: "claude-code", guideModel: "" });
    await harness.behavior.callRpc("openGuide", { key: keyOf(1) });
    await vi.waitFor(() => expect(world.spawned).toHaveLength(1));
    expect(world.spawned![0]).toMatchObject({
      providerId: "claude-code",
      model: "claude-opus-5-6",
    });
    await finish(world.spawned![0]!.id, "One");

    // Switching to another provider with an empty model leaves model unset for that provider's default.
    await harness.behavior.setSettings({ guideProvider: "codex", guideModel: "" });
    await harness.behavior.callRpc("openGuide", { key: keyOf(2) });
    await vi.waitFor(() => expect(world.spawned).toHaveLength(2));
    expect(world.spawned![1]).toMatchObject({ providerId: "codex" });
    expect(world.spawned![1]).not.toHaveProperty("model");
    await finish(world.spawned![1]!.id, "Two");

    // An explicit provider and model override both defaults.
    await harness.behavior.setSettings({ guideProvider: "codex", guideModel: "gpt-5.4" });
    await harness.behavior.callRpc("openGuide", { key: keyOf(3) });
    await vi.waitFor(() => expect(world.spawned).toHaveLength(3));
    expect(world.spawned![2]).toMatchObject({ providerId: "codex", model: "gpt-5.4" });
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

  test("opening and reading create nothing; two first questions at once fork the owner once, hidden, told the Change", async () => {
    const { world, harness } = await owned();
    expect(await askOf(harness, KEY)).toBeNull();
    expect(world.forked ?? []).toEqual([]);

    const [one, two] = (await Promise.all([
      harness.behavior.callRpc("ask", { key: KEY, text: "Why is the account in the key?" }),
      harness.behavior.callRpc("ask", { key: KEY, text: "And the timeout?" }),
    ])) as { ok: true; threadId: string }[];
    expect(world.forked).toHaveLength(1);
    expect(one).toEqual({ ok: true, threadId: "ask-1" });
    expect(two).toEqual({ ok: true, threadId: "ask-1" });
    const fork = world.forked![0]! as Record<string, any>;
    expect(fork).toMatchObject({
      sourceThreadId: "thread-a",
      visibility: "hidden",
      permissionMode: "auto",
      pluginMetadata: { kind: "ask", changeKey: KEY },
      input: [{ type: "text", text: "Why is the account in the key?" }],
    });
    const seed = fork.agentContextSeed[0];
    expect(seed.visibility).toBe("agent-only");
    expect(seed.text).toContain("Head: `c0ffee`");
    expect(seed.text).toContain("/Users/scott/bb-plugins");
    expect(seed.text).toContain("git diff aaa111...c0ffee");
    // The second waited for the fork, then went to the same thread.
    expect(world.messages?.["ask-1"]).toEqual(["And the timeout?"]);
    expect(await askOf(harness, KEY)).toBe("ask-1");
  });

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

  test("a first question from a line names it in the forked thread's message", async () => {
    const { world, harness } = await owned();
    await harness.behavior.callRpc("ask", {
      key: KEY,
      text: "Is this right?",
      path: "src/a.ts",
      line: 7,
    });
    expect((world.forked![0] as Record<string, any>).input[0].text).toBe(
      "About `src/a.ts:7`:\n\nIs this right?",
    );
  });

  test("with several threads on the Change, the first question starts a hidden thread in its project instead of forking", async () => {
    const world = twoHosts();
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-b" });
    expect(await harness.behavior.callRpc("ask", { key: KEY, text: "Which one?" })).toMatchObject({
      ok: true,
    });
    expect(world.forked ?? []).toEqual([]);
    expect(world.spawned).toHaveLength(1);
    expect(world.spawned![0]).toMatchObject({
      visibility: "hidden",
      permissionMode: "auto",
      pluginMetadata: { kind: "ask", changeKey: KEY },
      environment: { type: "reuse" },
    });
    const parts = (
      world.spawned![0] as unknown as { input: { text: string; visibility?: string }[] }
    ).input;
    expect(parts.map((part) => part.visibility ?? "visible")).toEqual(["agent-only", "visible"]);
    expect(parts[1]!.text).toBe("Which one?");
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

  test("a linked PR can use the thread's own host before its placement refresh", async () => {
    const world = twoHosts();
    world.serverAccounts = [];
    world.hosts["host-b"]!.ghAccounts = ["smsunarto"];
    world.hosts["host-b"]!.forgeLive = true;
    world.threads["thread-new"] = { ...world.threads["thread-b"]! };
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-b" });
    world.hostForge = [];
    await harness.behavior.callRpc("legacyChange", {
      keys: ["pr:acme/web#8"],
      threadId: "thread-new",
    });
    expect(world.hostForge).toContain("host-b:prHead");
  });
});

test("a working server account resolves a PR without asking for thread metadata", async () => {
  const world = twoHosts();
  world.pullRequests["scott/route-gh"] = [PR];
  world.threads["thread-new"] = { ...world.threads["thread-a"]! };
  const { harness } = await start(world);
  const lookedUp = vi.fn(() => new Promise(() => {}));
  harness.sdk.stub("threads.get", lookedUp);
  const key = "pr:smsunarto/bb-plugins#482";
  const result = await harness.behavior.callRpc("legacyChange", {
    keys: [key],
    threadId: "thread-new",
  });
  expect(result).toMatchObject({
    [key]: { key: "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh", problem: null },
  });
  expect(
    await harness.behavior.callRpc("changeDetail", {
      keys: ["gh:smsunarto/bb-plugins:smsunarto:scott/route-gh"],
      prNumber: 482,
      threadId: "thread-new",
    }),
  ).toMatchObject({ "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh": { row: { number: 482 } } });
  expect(lookedUp).not.toHaveBeenCalled();
});

test("checking a closed PR number finds its replacement even while branch detail is stale", async () => {
  const world = twoHosts();
  const key = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";
  world.pullRequests["scott/route-gh"] = [PR];
  const { harness } = await start(world);
  await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
  const read = () => harness.behavior.callRpc("changeDetail", { keys: [key] });
  const newer = { ...PR, number: 483, url: PR.url.replace(/482$/, "483") };
  world.pullRequests["scott/route-gh"] = [newer, { ...PR, state: "CLOSED" }];
  expect(await read()).toMatchObject({ [key]: { row: { number: 482 } } });
  expect(
    await harness.behavior.callRpc("changeDetail", { keys: [key], prNumber: 482 }),
  ).toMatchObject({ [key]: { row: { number: 483 } } });
  expect(await read()).toMatchObject({ [key]: { row: { number: 483 } } });
  // The original can still open when it is the branch's selected PR.
  world.pullRequests["scott/route-gh"] = [{ ...PR, state: "CLOSED" }];
  expect(
    await harness.behavior.callRpc("changeDetail", { keys: [key], prNumber: 482 }),
  ).toMatchObject({ [key]: { row: { number: 482 } } });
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

test("opening another PR on the same head preserves the current branch PR", async () => {
  const world = twoHosts();
  const key = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";
  const newer = { ...PR, baseRefName: "release", number: 483, url: PR.url.replace(/482$/, "483") };
  world.pullRequests["scott/route-gh"] = [newer, PR];
  const { harness } = await start(world);
  await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
  const read = () => harness.behavior.callRpc("changeDetail", { keys: [key] });
  expect(await read()).toMatchObject({ [key]: { row: { number: 483 } } });
  const verdict = await harness.behavior.callRpc("changeDetail", { keys: [key], prNumber: 482 });
  expect(verdict).toMatchObject({ [key]: { row: { number: 483 } } });
  expect(await read()).toMatchObject({ [key]: { row: { number: 483 } } });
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

test.each(["PR link", "checkout", "Review", "remembered"] as const)(
  "a delayed %s read preserves the newer branch result",
  async (source) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const world = twoHosts();
    world.serverAccounts = [];
    for (const host of Object.values(world.hosts)) {
      host.ghAccounts = ["smsunarto"];
      host.forgeLive = true;
    }
    const branch = "scott/route-gh";
    world.pullRequests[branch] = [PR];
    const { harness } = await start(world);
    const key = "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh";
    const read = (threadId: string, prNumber: number) =>
      harness.behavior.callRpc("changeDetail", { keys: [key], threadId, prNumber });
    await refresh(harness, "thread-a");
    if (source === "remembered") world.threads["thread-a"]!.removed = true;
    vi.setSystemTime(Date.now() + 61_000);
    const arrived = deferred();
    const blocked = deferred();
    world.delayResponse = () => {
      arrived.resolve();
      return blocked.promise;
    };
    const old = (() => {
      if (source === "PR link") return read("thread-a", 482);
      if (source === "Review")
        return harness.behavior.callRpc("changeForgeAction", {
          key,
          action: { kind: "close" },
          expected: { number: 482, head: PR.headRefOid },
        });
      return refresh(harness, "thread-a");
    })();
    await arrived.promise;
    world.pullRequests[branch] = [
      { ...PR, number: 483, headRefOid: "decade", url: PR.url.replace(/482$/, "483") },
    ];
    try {
      expect(await read("thread-b", 483)).toMatchObject({ [key]: { row: { number: 483 } } });
    } finally {
      blocked.resolve();
    }
    const verdict = await old;
    if (source === "PR link") expect(verdict).toMatchObject({ [key]: { row: { number: 483 } } });
    expect(await detailOf(harness, key)).toMatchObject({ row: { number: 483 } });
    expect(await harness.behavior.callRpc("checksForChange", { keys: [key] })).toMatchObject({
      [key]: { read: { value: { head: "decade" } } },
    });
  },
);

test("a confirmed branch change clears an inference even when project lookup fails", async () => {
  const { world, harness, restart } = await startForkAmbiguity();
  expect(await statusOf(harness, "thread-c")).toMatchObject({ pullRequest: { number: 482 } });
  const next = await restart();
  world.threads["thread-c"]!.branchName = "release";
  world.failProjectLookup = true;
  await refresh(next, "thread-c");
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

describe("refresh, signal, and idle efficiency", () => {
  test("background refreshThread keeps the forge account probe cache; reprobe: true resets it", async () => {
    const world = twoHosts();
    world.serverAccounts = [];
    // Initially no gh account on host-a, so the empty probe result is cached.
    world.hosts["host-a"]!.ghAccounts = [];
    const { harness, checkout, hostCalls } = await start(world);

    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(hostCalls("forgeAccounts")).toHaveLength(1);
    expect((await checkout("thread-a")).forge.problem).toMatchObject({ kind: "no-site" });

    // User signs in on host-a. Background refresh (default reprobe=false) keeps the cached probe.
    world.hosts["host-a"]!.ghAccounts = ["smsunarto"];
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });
    expect(hostCalls("forgeAccounts")).toHaveLength(1);

    // Explicit user retry (reprobe: true) resets the probe cache, re-probes host-a, and succeeds.
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a", reprobe: true });
    expect(hostCalls("forgeAccounts")).toHaveLength(2);
    expect((await checkout("thread-a")).forge.problem).toBeNull();
  });

  test("refreshThread aborts promptly when the caller's signal aborts", async () => {
    const world = twoHosts();
    world.hosts["host-a"]!.hung = true;
    const { harness } = await start(world, { hostDeadlineMs: 30_000 });
    const controller = new AbortController();
    const call = harness.behavior.callRpc(
      "refreshThread",
      { threadId: "thread-a" },
      { signal: controller.signal },
    );
    const reason = new Error("caller timed out");
    const started = performance.now();
    controller.abort(reason);
    // Fire-and-observe RPCs settle cleanly on caller disconnect instead of throwing warn-level RPC errors.
    await expect(call).resolves.toEqual({ ok: true });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("thread.idle and thread.failed do not call events.list, and thread.idle uses lastAssistantText", async () => {
    const world = twoHosts();
    const { harness } = await start(world);
    await harness.behavior.callRpc("refreshThread", { threadId: "thread-a" });

    let eventListCalls = 0;
    const eventsProxy = new Proxy(
      {} as Record<string, { seq: number; createdAt: number; data: unknown }[]>,
      {
        get(_target, prop) {
          if (typeof prop === "string") eventListCalls += 1;
          return [];
        },
      },
    );
    world.events = eventsProxy;

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thread-a" }),
      lastAssistantText: "All done.",
    } as never);
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "thread-a" }),
      error: "boom",
    } as never);
    // Allow microtasks from fire-and-forget handlers to flush.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(eventListCalls).toBe(0);
  });
});

function checkoutCardWorld(
  path: string,
  only: Branch,
  overrides: Partial<WorkspaceValue> = {},
): World {
  const world = twoHosts();
  world.hosts["host-a"]!.checkouts = {
    [path]: workspace(path, {
      checkedOut: only.name,
      uncommitted: [],
      stacks: [{ key: only.name, branches: [only] }],
      target: { ref: "origin/main", head: "def4567", behind: 0, base: null, lastFetched: null },
      ...overrides,
    }),
  };
  return world;
}

test("a pull request from the repository's default branch never becomes a checkout's card (BBP-198)", async () => {
  const path = "/Users/scott/git/dotfiles";
  const main = branch({
    name: "main",
    head: "abc123",
    remote: { ref: "origin/main", name: "main" },
    status: "ahead",
    push: "push",
    ahead: 1,
  });
  const world = checkoutCardWorld(path, main, {
    github: { repo: { owner: "smsunarto", name: "dotfiles" }, headOwner: "smsunarto" },
  });
  // `main` into a release branch: its head is `main`, merged long ago.
  world.pullRequests["main"] = [
    { ...PR, number: 299, state: "MERGED", headRefName: "main", baseRefName: "gitops" },
  ];
  const { harness, read, stop } = await shown(world, at(path, "main"));
  const card = await read();
  expect(card).toMatchObject({ reviewable: false, row: { state: "checkout", branch: "main" } });
  expect(card.row.key).toMatch(/^local:host-a:/);
  expect(card.row.forge.read).toBeNull();
  const detail = await harness.behavior.callRpc("changeDetail", { keys: [card.row.key] });
  expect(JSON.stringify(detail)).not.toContain("gitops");
  stop();
});

test("a card naming a branch cut from main shows that branch, never main's pull request (BBP-198)", async () => {
  const path = "/Users/scott/git/monorepo-simplify";
  // As the host read it before keeping to its own name: upstream origin/main.
  const cut = branch({
    name: "simplify/audit",
    head: "3359f619",
    remote: { ref: "origin/main", name: "main" },
    status: "ahead",
    push: "push",
    ahead: 15,
  });
  const world = checkoutCardWorld(path, cut);
  world.pullRequests["main"] = [
    { ...PR, number: 299, state: "MERGED", headRefName: "main", baseRefName: "gitops" },
  ];
  const { read, stop } = await shown(world, at(path, "simplify/audit"));
  const card = await read();
  expect(card).toMatchObject({
    reviewable: false,
    row: {
      state: "checkout",
      branch: "simplify/audit",
      key: "gh:smsunarto/bb-plugins:smsunarto:simplify/audit",
    },
  });
  expect(card.row.forge.read?.value ?? null).toBeNull();
  expect(world.ghCalls).not.toContain("main");
  stop();
});

test.each([
  ["feature", "contributor", "feature", true],
  ["main", "contributor", "main", true],
  ["main", "Upstream", "main", false],
  ["other", "contributor", "feature", false],
] as const)(
  "Create PR from %s owned by %s with %s displayed",
  async (name, headOwner, displayed, allowed) => {
    const { canCreatePr, canShip, primaryAction, summarize } = await import("../core/status.ts");
    const world = twoHosts();
    const source = branch({ name, remote: { ref: "origin/" + name, name } });
    world.hosts["host-a"]!.workspace = workspace(routeTarget.path, {
      checkedOut: name,
      github: { repo: { owner: "upstream", name: "repo" }, headOwner },
      target: { ref: "upstream/main", head: "aaa111", behind: 0, base: null, lastFetched: null },
      stacks: [{ key: name, branches: [source] }],
      uncommitted: [],
    });
    const { harness, checkout, hostCalls } = await start(world);
    const threadId = "thread-a";
    await refresh(harness, threadId);
    const row = await checkout(threadId);
    const summary = summarize(row)!;
    const fork = headOwner === "contributor";
    expect(canCreatePr(summary)).toBe(fork);
    expect(canShip(summary)).toBe(fork);
    expect(primaryAction(summary)).toEqual(fork ? { kind: "ship", label: "Create PR" } : null);
    if (fork) expect(row.forge.read?.value).toBeNull();
    else {
      // Even a cached no-PR answer cannot make upstream's own main eligible.
      const cached = { ...summary, pullRequest: null };
      expect(canCreatePr(cached)).toBe(false);
      expect(primaryAction(cached)).toBeNull();
    }
    const result = await harness.behavior.callRpc("shipThread", {
      threadId,
      mode: "create-pr",
      expected: { ...routeTarget, branch: displayed },
    });
    expect(result).toMatchObject({ ok: allowed });
    expect(tracked(hostCalls("vcsAction"))).toEqual(
      allowed ? [{ path: routeTarget.path, branch: name }] : [],
    );
    const messages = world.messages?.[threadId] ?? [];
    expect(messages).toHaveLength(allowed ? 1 : 0);
    if (allowed) expect(messages[0]).toContain("Push only to the fork in that case");
  },
);

test("stale thread and path-only requests never track or queue a replacement branch, even main", async () => {
  const world = twoHosts();
  const { harness, hostCalls } = await start(world);
  const threadId = "thread-a";
  await refresh(harness, threadId);
  for (const name of ["scott/other", "main", routeTarget.branch]) {
    const current = branch({
      name,
      head: "beef01",
      status: "ahead",
      push: "push",
      ahead: 1,
      remote: { ref: "origin/" + name, name },
    });
    world.hosts["host-a"]!.workspace = workspace(routeTarget.path, {
      checkedOut: name,
      stacks: [{ key: name, branches: [current] }],
    });
    await refresh(harness, threadId);
    for (const key of [undefined, at(routeTarget.path)]) {
      for (const mode of ["create-pr", "ship-to-main"] as const) {
        for (const expected of [
          routeTarget,
          { ...routeTarget, head: "beef01", branch: "scott/old" },
          { ...routeTarget, head: "beef01", branch: name, path: "/old" },
          { ...routeTarget, head: "beef01", branch: name, hostId: "host-b" },
        ]) {
          expect(
            await harness.behavior.callRpc("shipThread", { threadId, at: key, mode, expected }),
          ).toMatchObject({ ok: false });
        }
      }
    }
  }
  expect(tracked(hostCalls("vcsAction"))).toEqual([]);
  expect(world.messages?.[threadId] ?? []).toEqual([]);
});

test("a new head while tracking cancels the queued message and permits a fresh retry", async () => {
  const world = twoHosts();
  const { harness, hostCalls } = await start(world);
  const threadId = "thread-a";
  const host = world.hosts["host-a"]!;
  await refresh(harness, threadId);
  const track = deferred<VcsResult>();
  host.action = track.promise;
  const pending = harness.behavior.callRpc("shipThread", {
    threadId,
    mode: "create-pr",
    expected: routeTarget,
  });
  await vi.waitFor(() => expect(tracked(hostCalls("vcsAction"))).toHaveLength(1));
  const next = branch({ head: "beef01" });
  host.workspace = workspace(routeTarget.path, { stacks: [{ key: next.name, branches: [next] }] });
  await refresh(harness, threadId);
  track.resolve({ status: "upToDate" });
  expect(await pending).toMatchObject({ ok: false });
  expect(world.messages?.[threadId] ?? []).toEqual([]);
  expect(
    await harness.behavior.callRpc("shipThread", {
      threadId,
      mode: "create-pr",
      expected: { ...routeTarget, head: "beef01" },
    }),
  ).toEqual({ ok: true });
  expect(world.messages?.[threadId]).toHaveLength(1);
  expect(world.messages?.[threadId]?.[0]).toContain('"head": "beef01"');
});

test("a newly opened PR invalidates publication of the same pushed head", async () => {
  const world = twoHosts();
  const { harness, hostCalls } = await start(world);
  await refresh(harness, "thread-a");
  world.pullRequests[routeTarget.branch] = [PR];
  await refresh(harness, "thread-a");
  for (const mode of ["create-pr", "ship-to-main"] as const)
    expect(
      await harness.behavior.callRpc("shipThread", {
        threadId: "thread-a",
        mode,
        expected: routeTarget,
      }),
    ).toMatchObject({ ok: false });
  expect(tracked(hostCalls("vcsAction"))).toEqual([]);
  expect(world.messages?.["thread-a"] ?? []).toEqual([]);
});

test("Ship to main first has the host point the branch at its own name, and a refusal sends nothing (BBP-198)", async () => {
  const world = twoHosts();
  const { harness, hostCalls } = await start(world);
  await refresh(harness, "thread-a");
  world.hosts["host-a"]!.action = {
    status: "failed",
    problem: {
      kind: "failed",
      site: "studio-mac",
      detail: "This branch has no configured push remote.",
    },
  };
  const refused = await harness.behavior.callRpc("shipThread", {
    expected: routeTarget,
    threadId: "thread-a",
  });
  expect(refused).toMatchObject({ ok: false });
  expect(world.messages?.["thread-a"] ?? []).toHaveLength(0);
  world.hosts["host-a"]!.action = { status: "upToDate" };
  expect(
    await harness.behavior.callRpc("shipThread", { expected: routeTarget, threadId: "thread-a" }),
  ).toEqual({
    ok: true,
  });
  expect(world.messages!["thread-a"]).toHaveLength(1);
  expect(tracked(hostCalls("vcsAction"))).toContainEqual({
    path: "/Users/scott/bb-plugins",
    branch: "scott/route-gh",
  });
});

test("Ship all first has each checkout's branch point at its own name, and one refusal sends nothing (BBP-198)", async () => {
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
  const { harness, hostCalls } = await start(world);
  await refresh(harness, "thread-a");
  const changes = [
    { key: "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh", revision: branch().head },
    { key: "gh:smsunarto/bb-plugins:smsunarto:scott/second", revision: "beef01" },
  ];
  world.hosts["host-a"]!.action = { status: "conflict", detail: "Refused." };
  expect(await harness.behavior.callRpc("shipGroup", { threadId: "thread-a", changes })).toEqual({
    ok: false,
    message: "scott/route-gh: Refused.",
  });
  expect(world.messages?.["thread-a"] ?? []).toHaveLength(0);
  world.hosts["host-a"]!.action = { status: "done" };
  expect(await harness.behavior.callRpc("shipGroup", { threadId: "thread-a", changes })).toEqual({
    ok: true,
  });
  expect(world.messages!["thread-a"]).toHaveLength(1);
  const branches = tracked(hostCalls("vcsAction")).map((each) => each.branch);
  expect(new Set(branches)).toEqual(new Set(["scott/route-gh", "scott/second"]));
});

test("Ship to main from a card naming another checkout tracks the branch in that checkout (BBP-198)", async () => {
  const path = "/Users/scott/git/monorepo-simplify";
  const cut = branch({
    name: "simplify/audit",
    head: "3359f619",
    remote: null,
    status: "unpushed",
    push: "push",
    ahead: 15,
  });
  const world = checkoutCardWorld(path, cut);
  const key = at(path, "simplify/audit");
  const { harness, hostCalls, stop } = await shown(world, key);
  // The card has read its checkout; the host call runs on real time.
  vi.useRealTimers();
  expect(
    await harness.behavior.callRpc("shipThread", {
      expected: { ...routeTarget, path, branch: cut.name, head: cut.head! },
      threadId: "thread-a",
      at: key,
    }),
  ).toEqual({
    ok: true,
  });
  expect(tracked(hostCalls("vcsAction"))).toEqual([{ path, branch: "simplify/audit" }]);
  expect(world.messages!["thread-a"]![0]).toContain('"branch": "simplify/audit"');
  stop();
});

test("the public vcsAction refuses `track`, the server's own step, and asks no host (BBP-198)", async () => {
  const world = twoHosts();
  const { harness, hostCalls } = await start(world);
  await refresh(harness, "thread-a");
  const result = await harness.behavior.callRpc("vcsAction", {
    threadId: "thread-a",
    action: { kind: "track", branch: "scott/route-gh" },
    expected: { head: null, target: null },
  });
  expect(result).toMatchObject({ status: "failed", problem: { kind: "unavailable" } });
  expect(hostCalls("vcsAction")).toHaveLength(0);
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

test("Ship all ships a pull request no listed checkout has untracked, writing no config, and tracks one this thread's checkout has (BBP-215)", async () => {
  const world = twoHosts();
  delete world.threads["thread-b"];
  world.pullRequests["scott/route-gh"] = [PR];
  const elsewhereKey = "gh:smsunarto/bb-plugins:smsunarto:scott/elsewhere";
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
  const { harness, hostCalls } = await start(world);
  await refresh(harness, "thread-a");
  await detailOf(harness, elsewhereKey, { prNumber: 501 });
  world.hosts["host-a"]!.action = { status: "done" };
  expect(
    await harness.behavior.callRpc("shipGroup", {
      threadId: "thread-a",
      changes: [
        { key: "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh", revision: null },
        { key: elsewhereKey, revision: null },
      ],
    }),
  ).toEqual({ ok: true });
  expect(tracked(hostCalls("vcsAction"))).toEqual([
    { path: "/Users/scott/bb-plugins", branch: "scott/route-gh" },
  ]);
});

test("Ship all never tracks another thread's checkout on the same host (BBP-215)", async () => {
  const world = twoHosts();
  delete world.threads["thread-b"];
  // thread-c works in its own clone of the same branch, on the same host.
  const other = "/Users/scott/bb-plugins-other";
  world.threads["thread-c"] = { hostId: "host-a", path: other };
  world.hosts["host-a"]!.checkouts = { [other]: workspace(other) };
  const { harness, hostCalls } = await start(world);
  await refresh(harness, "thread-a", "thread-c");
  world.hosts["host-a"]!.action = { status: "done" };
  const changes = [{ key: "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh", revision: null }];
  expect(await harness.behavior.callRpc("shipGroup", { threadId: "thread-a", changes })).toEqual({
    ok: true,
  });
  expect(tracked(hostCalls("vcsAction"))).toEqual([
    { path: "/Users/scott/bb-plugins", branch: "scott/route-gh" },
  ]);
});

test("Ship all refuses a branch only another thread's checkout on the same host has, tracking nothing (BBP-215)", async () => {
  const world = twoHosts();
  delete world.threads["thread-b"];
  // thread-a works on another branch; thread-c, on the same host, has scott/route-gh.
  world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", {
    checkedOut: "scott/mine",
    stacks: [{ key: "scott/mine", branches: [branch({ name: "scott/mine" })] }],
  });
  const other = "/Users/scott/bb-plugins-other";
  world.threads["thread-c"] = { hostId: "host-a", path: other };
  world.hosts["host-a"]!.checkouts = { [other]: workspace(other) };
  const { harness, hostCalls } = await start(world);
  await refresh(harness, "thread-a", "thread-c");
  world.hosts["host-a"]!.action = { status: "done" };
  const changes = [{ key: "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh", revision: null }];
  expect(
    await harness.behavior.callRpc("shipGroup", { threadId: "thread-a", changes }),
  ).toMatchObject({
    ok: false,
    message: expect.stringContaining("Publish from the thread that works on it"),
  });
  expect(tracked(hostCalls("vcsAction"))).toEqual([]);
  expect(world.messages?.["thread-a"] ?? []).toHaveLength(0);
});

test("Ship all tracks the branch only on the receiving thread's host: another host's checkout is never waited on (BBP-215)", async () => {
  const world = twoHosts();
  const { harness, hostCalls } = await start(world);
  await refresh(harness, "thread-a", "thread-b");
  world.hosts["host-a"]!.action = { status: "done" };
  world.hosts["host-b"]!.action = {
    status: "failed",
    problem: { kind: "failed", site: "build-linux", detail: "Asleep." },
  };
  const changes = [{ key: "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh", revision: null }];
  expect(await harness.behavior.callRpc("shipGroup", { threadId: "thread-a", changes })).toEqual({
    ok: true,
  });
  expect(tracked(hostCalls("vcsAction"))).toEqual([
    { path: "/Users/scott/bb-plugins", branch: "scott/route-gh" },
  ]);
  // A branch only another host has cannot be pushed from here: refused, nothing sent.
  const sent = world.messages!["thread-a"]!.length;
  world.hosts["host-b"]!.workspace = workspace("/home/scott/bb-plugins", {
    checkedOut: "scott/b-only",
    stacks: [{ key: "scott/b-only", branches: [branch({ name: "scott/b-only" })] }],
  });
  await refresh(harness, "thread-b");
  expect(
    await harness.behavior.callRpc("shipGroup", {
      threadId: "thread-a",
      changes: [{ key: "gh:smsunarto/bb-plugins:smsunarto:scott/b-only", revision: null }],
    }),
  ).toMatchObject({ ok: false, message: expect.stringContaining("Publish from the thread") });
  expect(world.messages!["thread-a"]).toHaveLength(sent);
});

test("Ship to main on the repository's default branch is sent: main publishes as main (BBP-198)", async () => {
  const world = twoHosts();
  const main = branch({
    name: "main",
    status: "ahead",
    push: "push",
    ahead: 1,
    remote: { ref: "origin/main", name: "main" },
  });
  world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", {
    checkedOut: "main",
    stacks: [{ key: "main", branches: [main] }],
  });
  world.hosts["host-a"]!.action = { status: "upToDate" };
  const { harness, hostCalls } = await start(world);
  await refresh(harness, "thread-a");
  expect(
    await harness.behavior.callRpc("shipThread", {
      expected: { ...routeTarget, branch: "main" },
      threadId: "thread-a",
    }),
  ).toEqual({
    ok: true,
  });
  expect(tracked(hostCalls("vcsAction"))).toContainEqual({
    path: "/Users/scott/bb-plugins",
    branch: "main",
  });
  expect(world.messages!["thread-a"]![0]).toContain('"branch": "main"');
});

test("a leftover GitButler branch is no thread's work: every surface leaves it out and keeps the thread's own", async () => {
  const world = twoHosts();
  const host = world.hosts["host-a"]!;
  world.threads["thread-a2"] = world.threads["thread-a"]!;
  world.pullRequests["scott/route-gh"] = [PR];
  const { harness, read } = await start(world);
  await refresh(harness, "thread-a");
  expect((await hostRowsOf(harness, "host-a")).read?.rows).toHaveLength(1);

  const name = "gitbutler/workspace";
  host.workspace = workspace("/Users/scott/bb-plugins", {
    checkedOut: name,
    uncommitted: [{ path: "q11.sql", kind: "added" }],
    stacks: [{ key: name, branches: [branch({ name }), branch({ name: "scott/below" })] }],
  });
  await refresh(harness, "thread-a", "thread-a2");
  const reason = "This checkout is on an old GitButler branch.";
  // The tab, the header button and the composer strip all draw this row.
  expect(await read("thread-a")).toEqual({ state: "none", reason });
  expect(await read("thread-a2")).toEqual({ state: "none", reason });
  expect((await hostRowsOf(harness, "host-a")).read).toBeNull();
  // The sidebar: nothing for a thread with no work, and its pull request for the one that has it.
  expect(await statusOf(harness, "thread-a2")).toEqual({ state: "none" });
  expect(await statusOf(harness, "thread-a")).toMatchObject({
    source: "remembered",
    branch: "scott/route-gh",
    pullRequest: { number: 482 },
  });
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
    for (let at = 0; at < 45_000; at += 100) {
      expect(await answer(surfaces(harness))).toEqual(NOTHING);
      await wait(100);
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

  test("its old branch stays off every surface while its machine is offline", async () => {
    const { host, harness } = await left();
    host.online = false;
    const stop = harness.behavior.experimental_watchRpc("changeForThread", { key: "thread-a" });
    for (let at = 0; at < 65_000; at += 1_000) {
      expect(await answer(surfaces(harness))).toEqual(NOTHING);
      await wait(1_000);
    }
    stop();
  });

  test("a restart knows it before its machine answers", async () => {
    const { host, restart } = await left();
    host.online = false;
    const next = await restart();
    expect(await answer(surfaces(next))).toEqual(NOTHING);
    await answer(refresh(next, "thread-a"));
    expect(await answer(surfaces(next))).toEqual(NOTHING);
    // Back on a branch, the first read shows it again.
    host.online = true;
    host.workspace = workspace(PATH);
    await wait(60_000);
    await answer(refresh(next, "thread-a"));
    const shown = await answer(surfaces(next));
    expect(shown.thread).toMatchObject({ state: "checkout", branch: "scott/route-gh" });
    expect(shown).toMatchObject({ rows: [{ branch: "scott/route-gh" }], hosts: ["host-a"] });
  });

  test.each(["left", "back"] as const)(
    "a Retry that fails after an older read found the checkout %s keeps what that read found",
    async (now) => {
      const { host, harness, read } = await left();
      const turn = () => (now === "left" ? leave(host) : void (host.workspace = workspace(PATH)));
      if (now === "left") {
        host.workspace = workspace(PATH);
        await answer(refresh(harness, "thread-a"));
        expect(await read("thread-a")).toMatchObject({ state: "checkout" });
      }
      // Only a checkout with a problem is read again by Retry.
      const failure = { code: "failed", message: "index.lock exists" };
      host.failure = failure;
      await answer(refresh(harness, "thread-a"));
      delete host.failure;
      turn();
      host.delayMs = 300;
      const older = refresh(harness, "thread-a");
      await wait(100);
      host.delayMs = 400;
      host.failure = failure;
      const retry = harness.behavior.callRpc("retryHost", { hostId: "host-a" });
      await answer(Promise.all([older, retry]));
      const row = await read("thread-a");
      if (now === "left") expect(row).toEqual(NONE);
      else
        expect(row).toMatchObject({
          state: "checkout",
          branch: "scott/route-gh",
          // Not on the list when Retry was pressed, so Retry read nothing of it.
          local: { problem: null },
        });
    },
  );

  test.each([
    ["at once", true],
    ["offline at first", false],
  ])(
    "after a restart, a review open on a checkout that is back on its branch shows it: its machine answers %s",
    async (_, online) => {
      const world = elsewhere();
      const host = world.hosts["host-a"]!;
      const zsh = host.checkouts![DOTFILES]!;
      const { harness, stop, restart } = await shown(world, at(DOTFILES));
      host.checkouts![DOTFILES] = { ...zsh, checkedOut: "gitbutler/workspace" };
      await wait(61_000);
      const before = JSON.stringify(await detailOf(harness, PATH_KEY));
      expect(before).toContain("is on an old GitButler branch");
      stop();

      host.checkouts![DOTFILES] = zsh;
      host.online = online;
      const next = await restart();
      const review = next.behavior.experimental_watchRpc("changeDetail", { key: PATH_KEY });
      await wait(1_000);
      if (!online) {
        expect(await detailOf(next, PATH_KEY)).toMatchObject({ problem: { kind: "host-offline" } });
        host.online = true;
        await wait(61_000);
      }
      expect(await detailOf(next, PATH_KEY)).toMatchObject({ state: "change" });
      review();
    },
  );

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

  test.each([
    ["on a leftover GitButler branch", leave, REASON],
    [
      "on no branch",
      (host: Host): void => void (host.detachedPaths = [PATH]),
      "This thread's checkout has no branch checked out.",
    ],
    [
      "not a repository",
      (host: Host): void => void (host.checkouts = { [PATH]: null }),
      "This thread's checkout is not a git repository.",
    ],
  ] as const)(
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

test.each([
  ["remembered there", 0],
  ["inferred there from bb's record", 1],
])(
  "a thread %s before BBP-213 shows and reads nothing from a GitButler branch",
  async (_, inferred) => {
    const world = twoHosts();
    world.projects = [
      { id: "proj-1", gitRemoteUrl: "https://github.com/smsunarto/bb-plugins.git" },
    ];
    world.threads["thread-c"] = {
      hostId: "host-a",
      path: "/Users/scott/gone",
      removed: true,
      branchName: "gitbutler/workspace",
    };
    const { bb, harness } = await start(world);
    const key = "gh:smsunarto/bb-plugins:smsunarto:gitbutler/workspace" as ChangeKey;
    openStore(bb).setForge(key, { read: { at: Date.now(), value: null }, problem: null });
    bb.storage
      .database()
      .prepare(
        "INSERT INTO thread_change (thread_id, change_key, host_id, host_name, inferred) VALUES (?, ?, ?, ?, ?)",
      )
      .run("thread-c", key, "host-a", "studio-mac", inferred);
    await refresh(harness, "thread-c");
    expect(await statusOf(harness, "thread-c")).toEqual({ state: "none" });
    expect(world.ghCalls).toEqual([]);
  },
);

test("a thread remembered on its repository's default branch before BBP-198 shows and reads nothing from it", async () => {
  const world = twoHosts();
  world.pullRequests["main"] = [
    { ...PR, number: 299, state: "MERGED", headRefName: "main", baseRefName: "gitops" },
  ];
  world.threads["thread-c"] = {
    hostId: "host-a",
    path: "/Users/scott/gone",
    removed: true,
    branchName: "scott/route-gh",
  };
  const { bb, harness } = await start(world);
  const main = "gh:smsunarto/bb-plugins:smsunarto:main";
  // #299's read is stored under main's key, and an old forge read remembered the thread there.
  await detailOf(harness, main, { prNumber: 299 });
  bb.storage
    .database()
    .prepare(
      "INSERT INTO thread_change (thread_id, change_key, host_id, host_name, inferred) VALUES (?, ?, ?, ?, 0)",
    )
    .run("thread-c", main, "host-a", "studio-mac");
  await refresh(harness, "thread-c");
  const reads = world.ghCalls.length;
  expect(await statusOf(harness, "thread-c")).toEqual({ state: "none" });
  await refresh(harness, "thread-c");
  expect(world.ghCalls.length).toBe(reads);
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

test("a push does not claim a later PR on the same branch or a namesake in another repository", async () => {
  const world = twoHosts();
  const other = branch({ name: "scott/other" });
  world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", {
    checkedOut: other.name,
    stacks: [{ key: other.name, branches: [other] }],
  });
  world.pullRequests["scott/route-gh"] = [PR];
  world.events = {
    "thread-a": [
      publication(
        1,
        "git push origin HEAD",
        "To github.com:smsunarto/bb-plugins.git\n   1111111..2222222  HEAD -> scott/route-gh",
      ),
      publication(
        2,
        "git push origin HEAD",
        "To github.com:smsunarto/other.git\n   1111111..c0ffee  HEAD -> scott/route-gh",
      ),
    ],
  };
  const { harness } = await start(world);
  await expect(
    harness.behavior.callAgentTool(
      "source_control_share_change",
      {
        targets: [{ pullRequest: PR.url }],
      },
      { threadId: "thread-a" },
    ),
  ).rejects.toThrow(/no write/);
});

test("the parent recovers a Create PR child's result even after switching branches", async () => {
  const world = twoHosts();
  const { harness } = await start(world);
  const threadId = "thread-a";
  await refresh(harness, threadId);
  expect(
    await harness.behavior.callRpc("createPullRequest", {
      threadId,
      branch: branch().name,
      head: branch().head,
    }),
  ).toMatchObject({ ok: true });
  const other = branch({ name: "scott/other" });
  world.hosts["host-a"]!.workspace = workspace("/Users/scott/bb-plugins", {
    checkedOut: other.name,
    stacks: [{ key: other.name, branches: [other] }],
  });
  world.pullRequests["scott/route-gh"] = [PR];
  const result = await harness.behavior.callAgentTool(
    "source_control_share_change",
    { owned: true },
    { threadId },
  );
  expect(decodeURIComponent(String(result))).toContain(":scott/route-gh");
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
