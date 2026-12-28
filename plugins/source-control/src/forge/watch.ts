/**
 * GitHub reads for a watched pull request and for work a thread landed.
 * Exec-injected and Effect-free, so the server and a checkout's host run the
 * same code. Ported from `plugins/code-review/src/server/lib/{pr-watch,landed,checks}.ts`.
 */
import type {
  CommitRef,
  Landed,
  PrHead,
  PrRef,
  PrState,
  WatchCheck,
  WatchRead,
} from "../core/watch.ts";
import { classifyFailure, GhError, graphql, type Exec } from "./github.ts";

/** Below this many GraphQL points left, background reads wait for the hourly reset. */
const LOW_RATE_LIMIT = 250;
/** What a background query asks of its account's rate limit; asking costs nothing. */
export const RATE_LIMIT_FIELD = "rateLimit { remaining resetAt }";
export type RateLimit = { remaining: number; resetAt: string };
/** When the account's limit resets once it runs low, else null. */
export const pausedUntil = (limit: RateLimit | null | undefined): number | null =>
  limit && limit.remaining < LOW_RATE_LIMIT ? Date.parse(limit.resetAt) || null : null;
/** CI and deploy bots report through checks, so their comments are status, not news. */
const STATUS_BOTS = ["github-actions", "vercel", "netlify", "railway", "cloudflare"];
/** Concurrent GitHub reads inside one `readLanded` batch. */
const LANDED_CONCURRENCY = 4;
/** Per-category activity caps summing to `watchReadSchema`'s 500-item ceiling. */
const MAX_COMMENTS = 100;
const MAX_REVIEWS = 100;
const MAX_THREAD_COMMENTS = 300;

const WATCH_QUERY = `query PrWatch($owner: String!, $name: String!, $number: Int!) {
  ${RATE_LIMIT_FIELD}
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      url title state baseRefName mergeStateStatus headRefOid
      comments(last: 100) { nodes { id url author { login } } }
      reviews(last: 100) { nodes { id url state body author { login } } }
      reviewThreads(last: 100) {
        nodes { path line comments(last: 20) { nodes { id url author { login } } } }
      }
      commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) {
        pageInfo { hasNextPage }
        checkRunCountsByState { state count }
        statusContextCountsByState { state count }
        nodes {
          __typename
          ... on CheckRun { databaseId name status conclusion detailsUrl }
          ... on StatusContext { context state targetUrl }
        }
      } } } } }
    }
  }
}`;

type GqlCountByState = { state?: string; count?: number };
type GqlActor = { login: string } | null;
type GqlItem = { id: string; url: string; author: GqlActor };
type GqlContext =
  | {
      __typename: "CheckRun";
      databaseId: number;
      name: string;
      status: string;
      conclusion: string | null;
      detailsUrl: string | null;
    }
  | { __typename: "StatusContext"; context: string; state: string; targetUrl: string | null };

type GqlWatch = {
  rateLimit: RateLimit | null;
  viewer: { login: string };
  repository: {
    pullRequest: {
      url: string;
      title: string;
      state: string;
      baseRefName: string;
      mergeStateStatus: string | null;
      headRefOid: string;
      comments: { nodes: GqlItem[] };
      reviews: { nodes: (GqlItem & { state: string; body: string })[] };
      reviewThreads: {
        nodes: { path: string; line: number | null; comments: { nodes: GqlItem[] } }[];
      };
      commits: {
        nodes: {
          commit: {
            statusCheckRollup: {
              contexts: {
                pageInfo?: { hasNextPage?: boolean };
                checkRunCountsByState?: GqlCountByState[];
                statusContextCountsByState?: GqlCountByState[];
                nodes: (GqlContext | null)[];
              };
            } | null;
          };
        }[];
      };
    } | null;
  } | null;
};

export function prState(state: string | undefined): PrState {
  return state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : "open";
}

const CONCLUSIONS: Record<string, WatchCheck["state"]> = {
  SUCCESS: "success",
  FAILURE: "failure",
  TIMED_OUT: "failure",
  STARTUP_FAILURE: "failure",
  ACTION_REQUIRED: "failure",
  NEUTRAL: "neutral",
  SKIPPED: "skipped",
  CANCELLED: "cancelled",
  STALE: "cancelled",
};
const STATUSES: Record<string, WatchCheck["state"]> = {
  SUCCESS: "success",
  FAILURE: "failure",
  ERROR: "failure",
  PENDING: "pending",
  EXPECTED: "pending",
};

function watchCheck(node: GqlContext): WatchCheck {
  if (node.__typename === "StatusContext")
    return {
      id: `status:${node.context}`,
      name: node.context,
      state: STATUSES[node.state] ?? "neutral",
      detailsUrl: node.targetUrl || null,
    };
  return {
    id: `run:${node.databaseId}`,
    name: node.name,
    state:
      node.status === "COMPLETED" ? (CONCLUSIONS[node.conclusion ?? ""] ?? "neutral") : "pending",
    detailsUrl: node.detailsUrl || null,
  };
}

const REVIEW_VERDICTS: Record<string, string> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "requested changes",
};

const STATE_TO_WATCH: Record<string, WatchCheck["state"]> = {
  ...CONCLUSIONS,
  ...STATUSES,
  IN_PROGRESS: "pending",
  QUEUED: "pending",
  WAITING: "pending",
  REQUESTED: "pending",
};

/**
 * When a pull request has more than 100 checks, appends rollup summaries for
 * any failing or pending checks beyond page 1 so watches never falsely report
 * all checks finished or passing.
 */
function checksWithOverflow(
  nodes: readonly WatchCheck[],
  counts: readonly GqlCountByState[],
): WatchCheck[] {
  if (counts.length === 0) return [...nodes];
  let totalFailure = 0;
  let totalPending = 0;
  for (const { state = "", count = 0 } of counts) {
    const mapped = STATE_TO_WATCH[state] ?? "pending";
    if (mapped === "failure") totalFailure += count;
    else if (mapped === "pending") totalPending += count;
  }
  const nodeFailure = nodes.filter((c) => c.state === "failure").length;
  const nodePending = nodes.filter((c) => c.state === "pending").length;
  const extraFailure = Math.max(0, totalFailure - nodeFailure);
  const extraPending = Math.max(0, totalPending - nodePending);
  const out = [...nodes];
  if (extraFailure > 0) {
    out.push({
      id: "rollup:more-failed",
      name: `${extraFailure} more failing check${extraFailure === 1 ? "" : "s"}`,
      state: "failure",
      detailsUrl: null,
    });
  }
  if (extraPending > 0) {
    out.push({
      id: "rollup:more-pending",
      name: `${extraPending} more pending check${extraPending === 1 ? "" : "s"}`,
      state: "pending",
      detailsUrl: null,
    });
  }
  return out;
}

/** The pull request's state, its head's checks, and the conversation on it from someone other than the viewer. */
export async function readWatch(exec: Exec, ref: PrRef, signal?: AbortSignal): Promise<WatchRead> {
  const data = await graphql<GqlWatch>(
    exec,
    WATCH_QUERY,
    { owner: ref.owner, name: ref.repo, number: ref.number },
    signal,
    { hasData: (d) => d.repository?.pullRequest != null && d.viewer != null },
  );
  const pr = data.repository?.pullRequest;
  if (!pr)
    throw new GhError(
      "not-found",
      `GitHub has no pull request ${ref.owner}/${ref.repo}#${ref.number}.`,
    );
  const viewer = data.viewer.login.toLowerCase();
  const login = (item: GqlItem) => item.author?.login ?? "ghost";
  const fromOthers = (item: GqlItem) => login(item).toLowerCase() !== viewer;
  const statusBot = (item: GqlItem) =>
    STATUS_BOTS.some((bot) => login(item).toLowerCase().includes(bot));
  const rollupContexts = pr.commits.nodes[0]?.commit.statusCheckRollup?.contexts;
  const parsedChecks = (rollupContexts?.nodes ?? []).flatMap((node) =>
    node ? [watchCheck(node)] : [],
  );
  const stateCounts = [
    ...(rollupContexts?.checkRunCountsByState ?? []),
    ...(rollupContexts?.statusContextCountsByState ?? []),
  ];
  const checks = checksWithOverflow(parsedChecks, stateCounts);
  // Slice each category independently so thread comments cannot starve issue comments or reviews.
  const comments = pr.comments.nodes
    .filter((item) => fromOthers(item) && !statusBot(item))
    .map((item) => ({ id: item.id, line: `Comment from ${login(item)}: ${item.url}` }))
    .slice(-MAX_COMMENTS);
  // A review that only carries inline comments has no body: its comments are the news.
  const reviews = pr.reviews.nodes
    .filter((item) => fromOthers(item) && (REVIEW_VERDICTS[item.state] || item.body.trim()))
    .map((item) => ({
      id: item.id,
      line: `Review from ${login(item)}${REVIEW_VERDICTS[item.state] ? ` (${REVIEW_VERDICTS[item.state]})` : ""}: ${item.url}`,
    }))
    .slice(-MAX_REVIEWS);
  const threadComments = pr.reviewThreads.nodes
    .flatMap((thread) =>
      thread.comments.nodes.filter(fromOthers).map((item) => ({
        id: item.id,
        line: `Review comment from ${login(item)} on ${thread.path}${thread.line ? `:${thread.line}` : ""}: ${item.url}`,
      })),
    )
    .slice(-MAX_THREAD_COMMENTS);
  return {
    url: pr.url,
    title: pr.title,
    state: prState(pr.state),
    baseRefName: pr.baseRefName,
    mergeState: pr.mergeStateStatus,
    checks: { headRefOid: pr.headRefOid, checks },
    activity: [...comments, ...reviews, ...threadComments],
    pausedUntil: pausedUntil(data.rateLimit),
  };
}

const LANDED_PR_QUERY = `query LandedPr($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { url title state } }
}`;

type RestCommit = { sha: string; html_url: string; commit: { message: string } };
type RestCompare = { ahead_by: number; merge_base_commit: RestCommit; commits: RestCommit[] };

async function rest<T>(exec: Exec, path: string, signal?: AbortSignal): Promise<T> {
  const result = await exec(["api", path], { signal });
  if (result.code !== 0 || result.failure) throw classifyFailure(result);
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    throw new GhError("failed", "GitHub returned an answer that could not be read.");
  }
}

/** Names the reference a failed read was about, keeping what kind of failure it was. */
function about(key: string) {
  return (error: unknown): never => {
    const message = `${key}: ${error instanceof Error ? error.message : String(error)}`;
    throw error instanceof GhError ? new GhError(error.code, message) : new Error(message);
  };
}

const repoPath = (owner: string, repo: string) =>
  `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Whether each pull request merged and each commit is on its repository's default branch, as GitHub reports now. */
export async function readLanded(
  exec: Exec,
  { prs, commits }: { prs: readonly PrRef[]; commits: readonly CommitRef[] },
  signal?: AbortSignal,
): Promise<Landed> {
  const branches = new Map<string, Promise<string>>();
  const defaultBranch = (owner: string, repo: string) => {
    const key = `${owner}/${repo}`.toLowerCase();
    let branch = branches.get(key);
    if (!branch) {
      branch = rest<{ default_branch: string }>(exec, repoPath(owner, repo), signal).then(
        (repository) => repository.default_branch,
      );
      branches.set(key, branch);
    }
    return branch;
  };
  const readPr = async (ref: PrRef) => {
    const data = await graphql<{
      repository: { pullRequest: { url: string; title: string; state: string } | null } | null;
    }>(exec, LANDED_PR_QUERY, { owner: ref.owner, name: ref.repo, number: ref.number }, signal, {
      hasData: (d) => d.repository?.pullRequest != null,
    });
    const pr = data.repository?.pullRequest;
    if (!pr) throw new GhError("not-found", "GitHub has no such pull request.");
    return { ref, title: pr.title, url: pr.url, state: prState(pr.state) };
  };
  const readCommit = async (ref: CommitRef) => {
    const branch = await defaultBranch(ref.owner, ref.repo);
    // From the branch's tip to the commit: nothing ahead means the branch holds it.
    const compare = await rest<RestCompare>(
      exec,
      `${repoPath(ref.owner, ref.repo)}/compare/${encodeURIComponent(branch)}...${ref.sha}`,
      signal,
    );
    const landed = compare.ahead_by === 0;
    const commit = landed
      ? compare.merge_base_commit
      : compare.commits.find((each) => each.sha.startsWith(ref.sha));
    return {
      ref: { ...ref, sha: commit?.sha ?? ref.sha },
      branch,
      landed,
      headline: commit?.commit.message.split("\n", 1)[0] ?? null,
      url: commit?.html_url ?? `https://github.com/${ref.owner}/${ref.repo}/commit/${ref.sha}`,
    };
  };
  const tasks: (() => Promise<void>)[] = [];
  const prStates = Array.from<Landed["prs"][number]>({ length: prs.length });
  const commitStates = Array.from<Landed["commits"][number]>({ length: commits.length });
  prs.forEach((ref, index) => {
    tasks.push(async () => {
      prStates[index] = await readPr(ref).catch(about(`${ref.owner}/${ref.repo}#${ref.number}`));
    });
  });
  commits.forEach((ref, index) => {
    tasks.push(async () => {
      commitStates[index] = await readCommit(ref).catch(
        about(`${ref.owner}/${ref.repo}@${ref.sha}`),
      );
    });
  });
  await mapLimited(tasks, LANDED_CONCURRENCY, (run) => run());
  return { prs: prStates, commits: commitStates };
}

const PR_HEAD_QUERY = `query PrHead($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { headRefName headRefOid headRepositoryOwner { login } }
  }
}`;

/** The branch a pull request comes from: what names its Change. */
export async function readPrHead(exec: Exec, ref: PrRef, signal?: AbortSignal): Promise<PrHead> {
  const data = await graphql<{
    repository: {
      pullRequest: {
        headRefName: string;
        headRefOid: string;
        headRepositoryOwner: { login: string } | null;
      } | null;
    } | null;
  }>(exec, PR_HEAD_QUERY, { owner: ref.owner, name: ref.repo, number: ref.number }, signal, {
    hasData: (d) => d.repository?.pullRequest != null,
  });
  const pr = data.repository?.pullRequest;
  if (!pr) throw new GhError("not-found", "GitHub has no such pull request.");
  return {
    branch: pr.headRefName,
    head: pr.headRefOid,
    headOwner: pr.headRepositoryOwner?.login ?? ref.owner,
  };
}
