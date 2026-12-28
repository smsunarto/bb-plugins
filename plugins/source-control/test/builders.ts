/**
 * Shared pure fixture factories for Source Control tests.
 * Depends only on `src/core/*` so core, server, and app tests can share them.
 */
import type {
  Branch,
  FilePatch,
  PullRequest,
  ThreadChange,
  WorkspaceValue,
} from "../src/core/change.ts";
import { changeKeySchema, type ChangeKey } from "../src/core/ids.ts";
import { EMPTY_REVIEW, type ChangeReview, type Draft, type ReviewItem } from "../src/core/items.ts";
import type {
  ChangeDetail,
  ChangeFile,
  ChangeRow,
  HostRows,
  SourceRows,
} from "../src/core/review.ts";

export type CheckoutChange = Extract<ThreadChange, { state: "checkout" }>;
export type ReadyChangeDetail = Extract<ChangeDetail, { state: "change" }>;

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function mapKeys<T>(
  keys: readonly string[],
  value: T | ((key: string) => T),
): Record<string, T> {
  const fn = typeof value === "function" ? (value as (key: string) => T) : () => value;
  return Object.fromEntries(keys.map((key) => [key, fn(key)]));
}

export function makeKey(
  branch: string,
  repo = "smsunarto/bb-plugins",
  owner = "smsunarto",
): ChangeKey {
  return changeKeySchema.parse(`gh:${repo}:${owner}:${branch}`);
}

export function makeBranch(overrides: Partial<Branch> = {}): Branch {
  const name = overrides.name ?? "scott/forge-host";
  const head = overrides.head ?? "c0ffee1";
  return {
    name,
    head,
    remote: null,
    status: "unpushed",
    push: "push",
    ahead: 1,
    behind: 0,
    newUpstream: 0,
    reviewId: null,
    commits: [{ id: head, subject: "Move gh to the host", createdAt: null, conflicted: false }],
    moreCommits: 0,
    upstreamCommits: [],
    ...overrides,
  };
}

export function makeWorkspace(
  overrides: Partial<WorkspaceValue> & { branch?: Branch } = {},
): WorkspaceValue {
  const { branch, ...rest } = overrides;
  const only = branch ?? makeBranch();
  const path = rest.path ?? "/work/bb-plugins";
  return {
    provider: "git",
    path,
    commonDir: `${path}/.git`,
    checkedOut: only.name,
    github: { repo: { owner: "smsunarto", name: "bb-plugins" }, headOwner: "smsunarto" },
    uncommitted: [],
    moreUncommitted: 0,
    conflicted: [],
    stacks: [{ key: only.name, branches: [only] }],
    target: { ref: "origin/main", head: "a41c9e2", behind: 0, base: null, lastFetched: null },
    ...rest,
  };
}

export function makePullRequest(overrides: Partial<PullRequest> = {}): PullRequest {
  const number = overrides.number ?? 482;
  return {
    number,
    url: `https://github.com/smsunarto/bb-plugins/pull/${number}`,
    title: "Route gh through the checkout host",
    state: "open",
    isDraft: true,
    headRefOid: "c0ffee",
    baseRef: "main",
    reviewDecision: null,
    approvals: 0,
    mergeable: "mergeable",
    additions: 412,
    deletions: 96,
    changedFiles: 14,
    commits: 3,
    checks: { passed: 4, failed: 0, pending: 0 },
    ...overrides,
  };
}

export function makeCheckoutChange(
  overrides: Partial<CheckoutChange> & {
    workspace?: WorkspaceValue;
    pullRequest?: PullRequest | null;
    localAt?: number;
    forgeAt?: number;
  } = {},
): CheckoutChange {
  const { workspace, pullRequest = null, localAt, forgeAt, ...rest } = overrides;
  const branch = rest.branch === undefined ? "scott/forge-host" : rest.branch;
  const value = workspace ?? makeWorkspace({ branch: makeBranch({ name: branch ?? "main" }) });
  const now = Date.now();
  return {
    state: "checkout",
    placement: {
      hostId: "host-a",
      hostName: "studio-mac",
      path: value.path,
      environmentId: "env",
    },
    readOnly: false,
    branch,
    key: branch ? makeKey(branch) : null,
    local: { read: { value, at: localAt ?? now }, problem: null },
    forge: { read: { value: pullRequest, at: forgeAt ?? now }, problem: null },
    ...rest,
  };
}

export function makeChangeRow(overrides: Partial<ChangeRow> = {}): ChangeRow {
  const branch = overrides.branch ?? "scott/local";
  const repo = overrides.repo ?? "smsunarto/bb-plugins";
  return {
    key: overrides.key ?? makeKey(branch, repo),
    repo,
    title: `Title of ${branch}`,
    branch,
    baseRef: "main",
    number: null,
    url: null,
    author: "smsunarto",
    state: "open",
    mine: true,
    asked: false,
    stack: null,
    hostId: null,
    line: "",
    chips: [],
    sort: 6,
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

export function makeChangeDetail(overrides: Partial<ReadyChangeDetail> = {}): ReadyChangeDetail {
  const row = overrides.row ?? makeChangeRow();
  return {
    state: "change",
    row,
    head: "c0ffee1",
    files: 1,
    additions: 2,
    deletions: 1,
    revision: null,
    stack: null,
    canMarkReady: false,
    ship: [],
    status: {
      label: row.state === "draft" ? "Draft" : "Open",
      tone: row.state === "draft" ? "draft" : "open",
      number: row.number,
      noPullRequest: row.number === null,
    },
    forge: { state: "read", at: Date.now() },
    problem: null,
    at: Date.now(),
    ...overrides,
  };
}

export function makeChangeFile(path: string, overrides: Partial<ChangeFile> = {}): ChangeFile {
  return {
    path,
    kind: "modified",
    previousPath: null,
    additions: 2,
    deletions: 1,
    binary: false,
    ...overrides,
  };
}

export function makePatch(path: string, body = " one\n-two\n+TWO\n+three\n four\n"): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1,3 +1,4 @@",
    body,
  ].join("\n");
}

export function makeFilePatch(
  path: string,
  patch = makePatch(path),
  overrides: Partial<FilePatch> = {},
): FilePatch {
  return {
    path,
    kind: "modified",
    previousPath: null,
    patch,
    truncated: false,
    ...overrides,
  };
}

export function makeReviewItem(overrides: Partial<ReviewItem> = {}): ReviewItem {
  return {
    id: "you:draft-1",
    origin: { kind: "reader", author: "scott", threadId: "thread-r" },
    priority: 1,
    title: "Finding 1",
    body: "Body of finding 1.",
    anchor: { path: "src/a.ts", line: 2, startLine: null, side: "RIGHT", head: "c0ffee1" },
    state: "open",
    url: null,
    createdAt: new Date().toISOString(),
    replies: [],
    ...overrides,
  };
}

export function makeDraft(overrides: Partial<Draft> = {}): Draft {
  return {
    id: "draft-1",
    anchor: { path: "src/a.ts", line: 3, startLine: null, side: "RIGHT", head: "c0ffee1" },
    body: "Original draft body",
    replyTo: null,
    state: "pending",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

export function makeChangeReview(overrides: Partial<ChangeReview> = {}): ChangeReview {
  return {
    ...structuredClone(EMPTY_REVIEW),
    forge: { at: Date.now(), problem: null },
    ...overrides,
  };
}

export const PENDING_SOURCE_ROWS: SourceRows = { read: null, problem: null };
export const PENDING_HOST_ROWS: HostRows = { read: null, problem: null, checkouts: [] };

export function makeSourceRows(rows: ChangeRow[], at = Date.now()): SourceRows {
  return { read: { rows, at }, problem: null };
}

export function makeHostRows(rows: ChangeRow[], at = Date.now()): HostRows {
  return { ...makeSourceRows(rows, at), checkouts: [] };
}
