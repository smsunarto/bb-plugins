/**
 * GitHub through the `gh` CLI, for whichever site runs it: the bb server or a
 * checkout's host. The caller injects `exec`, so the same reads run at both
 * sites and in tests. Effect-free; failures are typed `GhError`s.
 *
 * Classification and auth parsing are ported from
 * `plugins/code-review/src/server/lib/gh.ts`.
 */
import type { CheckRow, ForgeRead, ForgeResult, ForgeThread, PullRequest } from "../core/change.ts";
import type { Repo } from "../core/ids.ts";

export type GhErrorCode =
  | "gh-missing"
  | "unauthenticated"
  | "not-found"
  | "forbidden"
  | "rate-limited"
  | "failed";

export class GhError extends Error {
  readonly code: GhErrorCode;
  constructor(code: GhErrorCode, message: string) {
    super(message);
    this.name = "GhError";
    this.code = code;
  }
}

/** How a `gh` run ended. `code` 127 with ENOENT means gh is not installed. */
export type RunResult = {
  code: number;
  stdout: string;
  stderr: string;
  failure?: "timeout" | "too-large" | "aborted";
};

/** Runs `gh args`, writing `stdin` when given. Never rejects for a non-zero exit. */
export type Exec = (
  args: readonly string[],
  options: {
    stdin?: string;
    signal?: AbortSignal;
    env?: Readonly<Record<string, string>>;
    timeoutMs?: number;
  },
) => Promise<RunResult>;

const NO_CREDENTIALS =
  /no oauth token|not logged in|gh auth login|authentication required|bad credentials|HTTP 401/i;
const NOT_FOUND = /HTTP 404|could not resolve to a|not found/i;
const FORBIDDEN = /HTTP 403|resource not accessible|must have (?:push|admin|write)/i;
const RATE_LIMITED = /rate limit|HTTP 429|secondary rate/i;

function firstLine(text: string): string {
  return (
    text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ""
  ).replace(/^gh: /, "");
}

/** Maps a failed `gh` invocation to a typed error with a message a person can act on. */
export function classifyFailure(result: RunResult): GhError {
  if (result.code === 127 && /ENOENT/.test(result.stderr)) {
    return new GhError("gh-missing", "GitHub CLI (gh) is not installed.");
  }
  if (result.failure === "aborted") return new GhError("failed", "GitHub request was aborted.");
  if (result.failure === "timeout") return new GhError("failed", "GitHub CLI timed out.");
  if (result.failure === "too-large")
    return new GhError("failed", "GitHub returned too much data.");
  const text = `${result.stderr}\n${result.stdout}`.trim();
  const message =
    firstLine(result.stderr) || firstLine(result.stdout) || "gh failed with no output.";
  if (NO_CREDENTIALS.test(text))
    return new GhError("unauthenticated", "GitHub CLI is not signed in. Run `gh auth login`.");
  if (RATE_LIMITED.test(text)) return new GhError("rate-limited", message);
  if (FORBIDDEN.test(text)) return new GhError("forbidden", message);
  if (NOT_FOUND.test(text)) return new GhError("not-found", message);
  return new GhError("failed", message);
}

const ACCOUNT =
  /(Logged|Failed to log) in to github\.com (?:account|as) ([A-Za-z0-9][A-Za-z0-9_-]*)(?: \(([^)]*)\))?/;
const ACTIVE = /Active account: (true|false)/;
/**
 * `gh auth status` saying nobody is signed in: no login, or only ones whose token stopped
 * working. Before 2.40, gh signed in to another host only says github.com was "not found".
 */
const SIGNED_OUT = /not logged in|not found among authenticated|Failed to log in/i;

/**
 * The signed-in github.com logins in `gh auth status` output, the active one
 * first. An account whose token stopped working ("Failed to log in") is left out.
 */
export function parseAuthStatus(text: string): string[] {
  const accounts: { login: string; active: boolean }[] = [];
  let current: { login: string; active: boolean } | null = null;
  for (const line of text.split("\n")) {
    const opened = ACCOUNT.exec(line);
    if (opened) {
      current = opened[1] === "Logged" ? { login: opened[2] ?? "", active: true } : null;
      if (current) accounts.push(current);
    }
    const active = ACTIVE.exec(line)?.[1];
    if (active && current) current.active = active === "true";
  }
  return accounts.toSorted((a, b) => Number(b.active) - Number(a.active)).map(({ login }) => login);
}

/** The logins `gh` is signed in as here. Empty only when `gh` says it is signed out; anything else it says without a login is a failed read. */
export async function readAccounts(exec: Exec, signal?: AbortSignal): Promise<string[]> {
  const result = await exec(["auth", "status", "--hostname", "github.com"], { signal });
  if (result.code === 127 || result.failure) throw classifyFailure(result);
  // gh exits non-zero when any account fails, and older versions print to stderr.
  const status = `${result.stdout}\n${result.stderr}`;
  const accounts = parseAuthStatus(status);
  if (accounts.length > 0) return accounts;
  // An account it could not reach may be signed in, whatever it says of the others.
  if (/Timeout trying to log in/.test(status)) throw new GhError("failed", "GitHub CLI timed out.");
  if (!SIGNED_OUT.test(status)) throw classifyFailure(result);
  return [];
}

/** How many checks one read brings; GitHub has more only on unusually large suites. */
const CHECK_LIMIT = 100;
/** Review threads and comments per thread one read brings; a longer review shows its first ones. */
const THREAD_LIMIT = 100;
const THREAD_COMMENT_LIMIT = 30;

/**
 * The pull requests of a head branch, newest first: only enough to choose
 * one. GitHub prices a query by every connection it could return, so the
 * full read below runs for the chosen one alone (1 point here and about 2
 * there, against 21 for this list with every field).
 */
const PULL_REQUESTS = `query($owner: String!, $name: String!, $branch: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(headRefName: $branch, first: 20, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { number state headRepositoryOwner { login } }
    }
  }
}`;

/** One pull request with its reviews, review threads and checks. */
const PULL_REQUEST = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number url title state isDraft headRefName headRefOid baseRefName reviewDecision
      mergeable additions deletions changedFiles commitCount: commits { totalCount }
      headRepositoryOwner { login }
      latestOpinionatedReviews(first: 50) { nodes { state } }
      reviewThreads(first: ${THREAD_LIMIT}) { nodes {
        id path line startLine originalLine diffSide isResolved isOutdated
        comments(first: ${THREAD_COMMENT_LIMIT}) { nodes { id body createdAt url author { __typename login } } }
      } }
      commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: ${CHECK_LIMIT}) {
        pageInfo { hasNextPage }
        checkRunCountsByState { state count }
        statusContextCountsByState { state count }
        nodes {
          __typename
          ... on CheckRun {
            name status conclusion detailsUrl startedAt completedAt
            checkSuite { workflowRun { workflow { name } } }
          }
          ... on StatusContext { context state targetUrl createdAt }
        }
      } } } } }
    }
  }
}`;

type CheckNode = {
  __typename?: string;
  name?: string;
  status?: string;
  conclusion?: string | null;
  detailsUrl?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  checkSuite?: { workflowRun?: { workflow?: { name?: string } | null } | null } | null;
  context?: string;
  state?: string;
  targetUrl?: string | null;
  createdAt?: string | null;
};
type ThreadNode = {
  id?: string;
  path?: string;
  line?: number | null;
  startLine?: number | null;
  originalLine?: number | null;
  diffSide?: "LEFT" | "RIGHT";
  isResolved?: boolean;
  isOutdated?: boolean;
  comments?: {
    nodes?: ({
      id?: string;
      body?: string;
      createdAt?: string;
      url?: string;
      author?: { __typename?: string; login?: string } | null;
    } | null)[];
  };
};
export type CountByState = { state?: string; count?: number };
type PullRequestNode = {
  number: number;
  url: string;
  title: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  headRefName?: string;
  headRefOid: string;
  baseRefName: string;
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  commitCount?: { totalCount?: number };
  headRepositoryOwner: { login: string } | null;
  latestOpinionatedReviews?: { nodes?: ({ state?: string } | null)[] } | null;
  reviewThreads?: { nodes?: (ThreadNode | null)[] } | null;
  commits?: {
    nodes?: {
      commit?: {
        statusCheckRollup?: {
          contexts?: {
            pageInfo?: { hasNextPage?: boolean };
            checkRunCountsByState?: CountByState[];
            statusContextCountsByState?: CountByState[];
            nodes?: (CheckNode | null)[];
          };
        } | null;
      };
    }[];
  };
};

const PASSING = new Set(["SUCCESS"]);
const SKIPPED = new Set(["NEUTRAL", "SKIPPED"]);
const FAILING = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "STALE",
  "ERROR",
]);

/** A check's result as an outcome: anything not reported yet is pending. */
function outcomeOf(result: string | null | undefined): CheckRow["outcome"] {
  if (!result) return "pending";
  if (PASSING.has(result)) return "passed";
  if (SKIPPED.has(result)) return "skipped";
  return FAILING.has(result) ? "failed" : "pending";
}

/** A check run or commit status as a row. */
export function checkRow(node: CheckNode): CheckRow {
  if (node.__typename === "StatusContext")
    return {
      name: node.context ?? "Status",
      workflow: null,
      outcome: outcomeOf(node.state),
      url: node.targetUrl ?? null,
      startedAt: node.createdAt ?? null,
      completedAt: null,
    };
  return {
    name: node.name ?? "Check",
    workflow: node.checkSuite?.workflowRun?.workflow?.name ?? null,
    outcome: outcomeOf(node.status === "COMPLETED" ? node.conclusion : null),
    url: node.detailsUrl ?? null,
    startedAt: node.startedAt ?? null,
    completedAt: node.completedAt ?? null,
  };
}

/** Pass, fail and pending counts across check runs and commit statuses. */
export function countChecks(rows: readonly CheckRow[]): PullRequest["checks"] {
  const counts = { passed: 0, failed: 0, pending: 0 };
  for (const row of rows) {
    if (row.outcome === "failed") counts.failed++;
    else if (row.outcome === "pending") counts.pending++;
    else counts.passed++;
  }
  return counts;
}

/** Check runs and statuses counted by state, covering checks beyond the first page. */
export function countChecksByState(counts: readonly CountByState[]): PullRequest["checks"] {
  const checks = { passed: 0, failed: 0, pending: 0 };
  for (const { state = "", count = 0 } of counts) {
    if (PASSING.has(state) || SKIPPED.has(state)) checks.passed += count;
    else if (FAILING.has(state)) checks.failed += count;
    else checks.pending += count;
  }
  return checks;
}

export const REVIEW_DECISION: Record<
  NonNullable<PullRequestNode["reviewDecision"]>,
  PullRequest["reviewDecision"]
> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes-requested",
  REVIEW_REQUIRED: "review-required",
};

export const MERGEABLE_STATE = {
  MERGEABLE: "mergeable",
  CONFLICTING: "conflicting",
  UNKNOWN: "unknown",
} as const satisfies Record<string, PullRequest["mergeable"]>;

const positive = (value: number | null | undefined) =>
  typeof value === "number" && value > 0 ? value : null;

/** A review thread as stored; a deleted author is GitHub's "ghost". */
export function toThread(node: ThreadNode): ForgeThread | null {
  if (!node.id || !node.path) return null;
  return {
    id: node.id,
    path: node.path,
    line: positive(node.line),
    startLine: positive(node.startLine),
    originalLine: positive(node.originalLine),
    side: node.diffSide === "LEFT" ? "LEFT" : "RIGHT",
    isResolved: node.isResolved === true,
    isOutdated: node.isOutdated === true,
    comments: (node.comments?.nodes ?? []).flatMap((comment) =>
      comment?.id
        ? [
            {
              id: comment.id,
              author: comment.author?.login ?? "ghost",
              bot: comment.author?.__typename === "Bot",
              body: comment.body ?? "",
              createdAt: comment.createdAt ?? "",
              url: comment.url ?? null,
            },
          ]
        : [],
    ),
  };
}

function prState(state: PullRequestNode["state"]): "open" | "merged" | "closed" {
  if (state === "OPEN") return "open";
  return state === "MERGED" ? "merged" : "closed";
}

function rollupChecks(
  contexts:
    | {
        checkRunCountsByState?: CountByState[];
        statusContextCountsByState?: CountByState[];
      }
    | undefined,
  rows: readonly CheckRow[],
) {
  if (
    contexts?.checkRunCountsByState === undefined &&
    contexts?.statusContextCountsByState === undefined
  ) {
    return countChecks(rows);
  }
  const byState = countChecksByState([
    ...(contexts.checkRunCountsByState ?? []),
    ...(contexts.statusContextCountsByState ?? []),
  ]);
  const totalByState = byState.passed + byState.failed + byState.pending;
  return totalByState > 0 || rows.length === 0 ? byState : countChecks(rows);
}

function toRead(node: PullRequestNode): ForgeRead {
  const contexts = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
  const rows = (contexts?.nodes ?? []).flatMap((check) => (check ? [checkRow(check)] : []));
  const checks = rollupChecks(contexts, rows);
  const approvals = (node.latestOpinionatedReviews?.nodes ?? []).filter(
    (review) => review?.state === "APPROVED",
  ).length;
  const threads = (node.reviewThreads?.nodes ?? []).flatMap((thread) => {
    const value = thread ? toThread(thread) : null;
    return value ? [value] : [];
  });
  return {
    pullRequest: {
      number: node.number,
      url: node.url,
      title: node.title,
      state: prState(node.state),
      isDraft: node.isDraft,
      headRefOid: node.headRefOid,
      baseRef: node.baseRefName,
      reviewDecision: node.reviewDecision ? REVIEW_DECISION[node.reviewDecision] : null,
      approvals,
      mergeable: MERGEABLE_STATE[node.mergeable ?? "UNKNOWN"],
      additions: node.additions ?? 0,
      deletions: node.deletions ?? 0,
      changedFiles: node.changedFiles ?? 0,
      commits: node.commitCount?.totalCount ?? 0,
      checks,
    },
    checks: { head: node.headRefOid, rows, more: contexts?.pageInfo?.hasNextPage === true },
    threads,
  };
}

/**
 * The pull request of `headOwner`'s `branch` in `repo`: the open one if any,
 * else the most recently updated. Null when the branch has none, which is an
 * answer, not a failure.
 */
type PullRequestHead = Pick<PullRequestNode, "number" | "state" | "headRepositoryOwner">;

/** The branch's own pull request from `headOwner`'s repository: the open one, else the newest. */
export function pickPullRequest(
  nodes: readonly PullRequestHead[],
  headOwner: string,
): PullRequestHead | null {
  const own = nodes.filter(
    (node) => node.headRepositoryOwner?.login.toLowerCase() === headOwner.toLowerCase(),
  );
  return own.find((node) => node.state === "OPEN") ?? own[0] ?? null;
}

export type PullRequestQuery = {
  repo: Repo;
  headOwner: string;
  branch: string;
  /** The branch's open pull request as last read: read by number, skipping the branch lookup. */
  open?: number;
};

/** A GraphQL `errors` entry as a `GhError`, by GitHub's error type. */
export function graphqlError(error: { message?: string; type?: string }): GhError {
  const message = error.message ?? "GitHub GraphQL request failed.";
  const code: GhErrorCode =
    error.type === "NOT_FOUND"
      ? "not-found"
      : error.type === "FORBIDDEN"
        ? "forbidden"
        : // GitHub answers RATE_LIMIT for the hourly limit and RATE_LIMITED for the secondary one.
          error.type === "RATE_LIMIT" || error.type === "RATE_LIMITED" || RATE_LIMITED.test(message)
          ? "rate-limited"
          : "failed";
  return new GhError(code, message);
}

/** Runs one GraphQL query; throws a `GhError` when GitHub refuses or the answer has no data. */
export async function graphql<T>(
  exec: Exec,
  query: string,
  variables: object,
  signal?: AbortSignal,
  options?: { timeoutMs?: number; hasData?: (data: T) => boolean },
) {
  const result = await exec(["api", "graphql", "--input", "-"], {
    stdin: JSON.stringify({ query, variables }),
    ...(signal ? { signal } : {}),
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  if (result.failure) throw classifyFailure(result);
  let parsed: { data?: T; errors?: { message?: string; type?: string }[] } | undefined;
  try {
    parsed = result.stdout.trim() === "" ? undefined : JSON.parse(result.stdout);
  } catch {
    parsed = undefined;
  }
  const error = parsed?.errors?.[0];
  if (error) {
    // Tolerate partial errors on non-root fields when the root target data is present.
    if (parsed?.data !== undefined && options?.hasData?.(parsed.data)) return parsed.data;
    throw graphqlError(error);
  }
  if (result.code !== 0 || !parsed?.data) throw classifyFailure(result);
  return parsed.data;
}

/** One pull request in full, by number; null when GitHub no longer finds it. */
async function readOnePullRequest(exec: Exec, repo: Repo, number: number, signal?: AbortSignal) {
  const data = await graphql<{ repository?: { pullRequest?: PullRequestNode | null } | null }>(
    exec,
    PULL_REQUEST,
    { owner: repo.owner, name: repo.name, number },
    signal,
    { hasData: (d) => d.repository?.pullRequest != null },
  );
  return data.repository?.pullRequest ?? null;
}

const NO_PULL_REQUEST: ForgeRead = { pullRequest: null, checks: null, threads: null };

/**
 * The branch's pull request with its checks and review threads. A known
 * open one is read by number in one call; while it is still open on this
 * branch, nothing else can be the branch's own. Otherwise the branch's
 * pull requests are listed to choose one, then that one is read.
 */
export async function readPullRequest(
  exec: Exec,
  query: PullRequestQuery,
  signal?: AbortSignal,
): Promise<ForgeRead> {
  const { repo, headOwner, branch } = query;
  if (query.open !== undefined) {
    const known = await readOnePullRequest(exec, repo, query.open, signal);
    if (
      known?.state === "OPEN" &&
      known.headRefName === branch &&
      known.headRepositoryOwner?.login.toLowerCase() === headOwner.toLowerCase()
    )
      return toRead(known);
  }
  const list = await graphql<{
    repository?: { pullRequests?: { nodes?: (PullRequestHead | null)[] } } | null;
  }>(exec, PULL_REQUESTS, { owner: repo.owner, name: repo.name, branch }, signal, {
    hasData: (d) => d.repository?.pullRequests != null,
  });
  const nodes = (list.repository?.pullRequests?.nodes ?? []).filter(
    (node): node is PullRequestHead => node !== null,
  );
  const chosen = pickPullRequest(nodes, headOwner);
  if (!chosen) return NO_PULL_REQUEST;
  const node = await readOnePullRequest(exec, repo, chosen.number, signal);
  return node ? toRead(node) : NO_PULL_REQUEST;
}

/** Marks the pull request draft, or ready for review. Throws a `GhError` when GitHub refuses. */
export async function setDraft(
  exec: Exec,
  target: { repo: Repo; number: number; draft: boolean },
  signal?: AbortSignal,
): Promise<void> {
  const args = [
    "pr",
    "ready",
    String(target.number),
    "--repo",
    `${target.repo.owner}/${target.repo.name}`,
  ];
  const result = await exec(target.draft ? [...args, "--undo"] : args, { signal });
  if (result.code !== 0 || result.failure) throw classifyFailure(result);
}

/**
 * `exec` signed in as `login`. The active account needs nothing; another
 * account's token is asked of `gh` once and kept in memory for `ttlMs`, never
 * written anywhere.
 */
export function accountExec(
  exec: Exec,
  now: () => number,
  ttlMs = 5 * 60_000,
): (login: string, active: boolean) => Exec {
  const tokens = new Map<string, { token: string; at: number }>();
  const inflight = new Map<string, Promise<{ token: string; at: number }>>();

  const fetchToken = (login: string): Promise<{ token: string; at: number }> => {
    const running = inflight.get(login);
    if (running) return running;
    const work = (async () => {
      const answer = await exec(["auth", "token", "--hostname", "github.com", "--user", login], {});
      const token = answer.stdout.trim();
      if (answer.code !== 0 || answer.failure || token === "") throw classifyFailure(answer);
      const entry = { token, at: now() };
      tokens.set(login, entry);
      return entry;
    })().finally(() => {
      if (inflight.get(login) === work) inflight.delete(login);
    });
    inflight.set(login, work);
    return work;
  };

  return (login, active) => {
    if (active) return exec;
    return async (args, options) => {
      if (options.signal?.aborted) {
        return { code: 1, stdout: "", stderr: "Request aborted.", failure: "aborted" };
      }
      let known = tokens.get(login);
      if (!known || now() - known.at >= ttlMs) {
        known = await fetchToken(login);
        if (options.signal?.aborted) {
          return { code: 1, stdout: "", stderr: "Request aborted.", failure: "aborted" };
        }
      }
      const result = await exec(args, {
        ...options,
        env: { ...options.env, GH_TOKEN: known.token },
      });
      if (
        result.code !== 0 &&
        !result.failure &&
        classifyFailure(result).code === "unauthenticated"
      ) {
        if (tokens.get(login)?.token === known.token) tokens.delete(login);
      }
      return result;
    };
  };
}

export type DraftWrite = PullRequestQuery & {
  number: number;
  draft: boolean;
  expectedHead: string;
};

function openPullRequestConflict(
  pullRequest: PullRequest | null,
  number: number,
): Extract<ForgeResult, { status: "conflict" }> | null {
  if (!pullRequest || pullRequest.number !== number || pullRequest.state !== "open")
    return {
      status: "conflict",
      detail: `#${number} is no longer this branch's open pull request.`,
    };
  return null;
}

export function movedHeadConflict(
  number: number,
  headRefOid: string,
  expectedHead: string,
): Extract<ForgeResult, { status: "conflict" }> | null {
  if (headRefOid !== expectedHead)
    return {
      status: "conflict",
      detail: `#${number} moved to ${headRefOid.slice(0, 7)} since you looked.`,
    };
  return null;
}

/**
 * Marks the pull request draft or ready, only while its head is still
 * `expectedHead`. Convergent: a pull request already so is `upToDate`, so a
 * retry after a lost answer is safe.
 */
export async function setDraftAt(
  exec: Exec,
  write: DraftWrite,
  signal?: AbortSignal,
): Promise<ForgeResult> {
  const { pullRequest } = await readPullRequest(exec, write, signal);
  const notOpen = openPullRequestConflict(pullRequest, write.number);
  if (notOpen) return notOpen;
  const moved = movedHeadConflict(write.number, pullRequest!.headRefOid, write.expectedHead);
  if (moved) return moved;
  if (pullRequest!.isDraft === write.draft) return { status: "upToDate" };
  await setDraft(exec, { repo: write.repo, number: write.number, draft: write.draft }, signal);
  return { status: "done" };
}

export type CloseWrite = PullRequestQuery & { number: number; expectedHead: string };

/**
 * Closes the pull request without merging, only while it is still open at
 * `expectedHead`. Convergent: one already closed is `upToDate`, so a retry
 * after a lost answer is safe.
 */
export async function closeAt(
  exec: Exec,
  write: CloseWrite,
  signal?: AbortSignal,
): Promise<ForgeResult> {
  const { pullRequest } = await readPullRequest(exec, write, signal);
  if (pullRequest && pullRequest.number === write.number && pullRequest.state === "closed")
    return { status: "upToDate" };
  const notOpen = openPullRequestConflict(pullRequest, write.number);
  if (notOpen) return notOpen;
  const moved = movedHeadConflict(write.number, pullRequest!.headRefOid, write.expectedHead);
  if (moved) return moved;
  const result = await exec(
    ["pr", "close", String(write.number), "--repo", `${write.repo.owner}/${write.repo.name}`],
    { signal },
  );
  if (result.code !== 0 || result.failure) throw classifyFailure(result);
  return { status: "done" };
}

/** One line comment of a review. */
export type ReviewComment = {
  path: string;
  line: number;
  startLine: number | null;
  side: "LEFT" | "RIGHT";
  body: string;
};

/** A whole review: its body (which carries the batch's marker) and every comment, at `expectedHead`. */
export type ReviewWrite = PullRequestQuery & {
  number: number;
  expectedHead: string;
  marker: string;
  body: string;
  comments: ReviewComment[];
};

export type ReviewSubmitted =
  | { status: "done" | "upToDate"; url: string | null }
  | Extract<ForgeResult, { status: "conflict" }>;

type RestReview = { body?: string | null; html_url?: string };

/**
 * Posts every comment as one review, only while the pull request is still
 * at `expectedHead`. A review already carrying `marker` is this batch, sent
 * before: it is not posted again, so a retry after a lost answer is safe.
 */
export async function submitReviewAt(
  exec: Exec,
  write: ReviewWrite,
  signal?: AbortSignal,
): Promise<ReviewSubmitted> {
  const { pullRequest } = await readPullRequest(exec, write, signal);
  const notOpen = openPullRequestConflict(pullRequest, write.number);
  if (notOpen) return notOpen;
  const path = `repos/${write.repo.owner}/${write.repo.name}/pulls/${write.number}/reviews`;
  const listed = await exec(["api", "--paginate", "--slurp", `${path}?per_page=100`], {
    signal,
    timeoutMs: 45_000,
  });
  if (listed.code !== 0 || listed.failure) throw classifyFailure(listed);
  let reviews: RestReview[];
  try {
    reviews = (JSON.parse(listed.stdout) as RestReview[][]).flat();
  } catch {
    throw new GhError("failed", "GitHub returned reviews that could not be read.");
  }
  const sent = reviews.find((review) => review.body?.includes(write.marker));
  if (sent) return { status: "upToDate", url: sent.html_url ?? null };
  const moved = movedHeadConflict(write.number, pullRequest!.headRefOid, write.expectedHead);
  if (moved) return moved;
  const payload = {
    commit_id: write.expectedHead,
    event: "COMMENT",
    body: `${write.body}\n\n${write.marker}`,
    comments: write.comments.map((comment) => ({
      path: comment.path,
      line: comment.line,
      side: comment.side,
      ...(comment.startLine !== null && comment.startLine < comment.line
        ? { start_line: comment.startLine, start_side: comment.side }
        : {}),
      body: comment.body,
    })),
  };
  const posted = await exec(["api", "-X", "POST", path, "--input", "-"], {
    stdin: JSON.stringify(payload),
    signal,
  });
  if (posted.code !== 0 || posted.failure) throw classifyFailure(posted);
  try {
    return { status: "done", url: (JSON.parse(posted.stdout) as RestReview).html_url ?? null };
  } catch {
    return { status: "done", url: null };
  }
}
