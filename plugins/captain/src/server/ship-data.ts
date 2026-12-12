/**
 * Ship-ask review data: classifies PR vs direct ship path and captures a single
 * immutable snapshot pinned to the ask's recorded 40-hex `head` and `mergeBase`.
 *
 * `review()` reads only that stored snapshot. Live refresh checks only the
 * current PR/branch tip (`headMoved`) and CI checks, never re-deriving commits,
 * files, repo, or target branch from changing task state.
 */
import { parsePullRequestUrl } from "@bb-plugins/review-request/pull-request-url";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  derivePrChangeKey,
  FULL_SHA_RE,
  isSafeRepo,
  shipSummarySchema,
  type ShipCheckItem,
  type ShipChecks,
  type ShipCommit,
  type ShipFile,
  type ShipFileStatus,
  type ShipHeadMoved,
  type ShipLiveHeadState,
  type ShipPullRequest,
  type ShipReviewResult,
  type ShipSummary,
} from "../contract/ship.ts";
import { isNotFound } from "./audience.ts";
import { ensureStorageRoot, type CommandDeps } from "./commands/deps.ts";
import { crewOnTask, readCrew, taskPrefix, type CrewThread } from "./crew.ts";
import { errorMessage } from "./deadline.ts";
import { Refusal, type Blocker } from "./output.ts";
import type { Captain } from "./registry.ts";
import { ROLE_SPECS, roleOfPreset, type ShipVerdict } from "./roles.ts";
import type { Ask } from "./store.ts";
import type { TasksTask, TasksTaskPullRequests } from "./tasks-client.ts";

const execFileAsync = promisify(execFile);

/** Bounded deadline for live GitHub reads behind the banner. */
const LIVE_DEADLINE_MS = 10_000;
/** Bounded deadline for classification & snapshot capture inside `verdict --ship`. */
const CAPTURE_DEADLINE_MS = 10_000;
/** How long a live review read stays fresh in memory before re-checking CI/head-moved. */
const REVIEW_TTL_MS = 15_000;
/** Max cached review entries kept in memory. */
const REVIEW_CACHE_MAX = 64;
const GH_MAX_BUFFER = 16 * 1024 * 1024;

/** Reject leading `-`, `..` path traversal, and empty segments. */
const SAFE_REF_RE = /^(?!-)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*\/\/)[A-Za-z0-9._/-]{1,200}$/u;

/** Direct-ship repo rules verified against `skills/captain-ship/SKILL.md` in `ship-data.test.ts`. */
export const DIRECT_SHIP_OWNERS = new Set(["smsunarto"]);
export const DIRECT_SHIP_REPOS = new Set(["argus-labs/game-studio"]);

export type ShipRepoInfo = {
  nameWithOwner: string;
  isFork: boolean;
  /** Parent `<owner>/<name>` when `isFork` is true, else null. */
  parent: string | null;
  defaultBranch: string | null;
};

export type CompareData = {
  mergeBase: string | null;
  commits: ShipCommit[];
  commitsTruncated: boolean;
  files: ShipFile[];
  filesTruncated: boolean;
  totalAdditions: number;
  totalDeletions: number;
};

type ShipClassificationBase = {
  ok: true;
  repo: string;
  targetBranch: string;
  reviewThreadIds: ReadonlySet<string>;
};

export type ShipClassification =
  | (ShipClassificationBase & { path: "pr"; pr: ShipPullRequest; crewBranch: string | null })
  | (ShipClassificationBase & { path: "direct"; pr: null; crewBranch: string })
  | { ok: false; blockers: Blocker[] };

export type ShipPrepared =
  | { ok: true; classified: ClassifiedShip; detail: string; summary: ShipSummary }
  | { ok: false; blockers: Blocker[] };

export type ShipDataProvider = {
  readRepoInfo(repo: string, signal: AbortSignal): Promise<ShipRepoInfo>;
  readPullRequest(
    repo: string,
    prNumber: number,
    signal: AbortSignal,
  ): Promise<ShipPullRequest | null>;
  findPullRequestForHead(
    repo: string,
    head: string,
    signal: AbortSignal,
  ): Promise<ShipPullRequest | null>;
  readCompare(
    repo: string,
    baseRef: string,
    head: string,
    signal: AbortSignal,
  ): Promise<CompareData>;
  readChecks(repo: string, head: string, signal: AbortSignal): Promise<ShipChecks>;
  readBranchHead(repo: string, branch: string, signal: AbortSignal): Promise<string | null>;
};

// ── Pure validators & parsers (exported for direct unit testing) ───────

export { isSafeRepo };

export function isSafeRef(ref: string): boolean {
  return SAFE_REF_RE.test(ref) && !ref.endsWith("/");
}

/** Parses an `https://github.com/<owner>/<repo>/pull/<number>` URL via `@bb-plugins/review-request`. */
export function parseRepoFromPrUrl(url: string): { repo: string; number: number } | null {
  const parsed = parsePullRequestUrl(url);
  if (parsed === null) return null;
  const repo = `${parsed.owner}/${parsed.repo}`;
  return isSafeRepo(repo) ? { repo, number: parsed.number } : null;
}

/** Whether a GitHub repo is eligible for direct ship under `captain-ship`'s list (never forks). */
export function isDirectShipRepo(info: Pick<ShipRepoInfo, "nameWithOwner" | "isFork">): boolean {
  if (info.isFork !== false) return false;
  const lower = info.nameWithOwner.toLowerCase();
  const owner = lower.split("/")[0] ?? "";
  return DIRECT_SHIP_OWNERS.has(owner) || DIRECT_SHIP_REPOS.has(lower);
}

/** Returns all `Repo: <owner>/<repo>` lines found in `repos/<KEY>.md`. */
export function parseRepoLinesFromDrive(markdown: string | null): string[] {
  if (markdown === null) return [];
  const matches: string[] = [];
  for (const line of markdown.split(/\r?\n/u)) {
    const match = /^Repo:\s*([^\s]+)\s*$/iu.exec(line.trim());
    if (match?.[1] && isSafeRepo(match[1])) matches.push(match[1]);
  }
  return matches;
}

/** Extracts a standalone `<label>: <value>` line from a task brief, ignoring fenced code blocks. */
function parseBriefFieldLine(description: string | null | undefined, label: string): string | null {
  if (!description) return null;
  let inFence = false;
  const prefixRe = new RegExp(`^${label}:\\s*(.+?)\\s*$`, "iu");
  for (const rawLine of description.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (/^(?:```|~~~)/u.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = prefixRe.exec(trimmed);
    if (match?.[1]) return match[1].trim();
  }
  return null;
}

export function parseBriefRemoteLine(description: string | null | undefined): string | null {
  return parseBriefFieldLine(description, "Remote");
}

const DIRECT_SHIP_LINE_RE = /^`?direct[- ]ship`?(?:$|[.;:]|\s*\()/iu;
const DIRECT_SHIP_TAIL_NEGATION_RE =
  /\b(?:not\s+allowed|forbidden|disabled|disallowed|prohibited|do\s+not|don['’]t|never|open\s+a\s+pr)\b/iu;

export function briefRemoteSaysDirectShip(description: string | null | undefined): boolean {
  const remoteLine = parseBriefRemoteLine(description);
  if (remoteLine === null) return false;
  const trimmed = remoteLine.trim();
  return DIRECT_SHIP_LINE_RE.test(trimmed) && !DIRECT_SHIP_TAIL_NEGATION_RE.test(trimmed);
}

export function parseBriefTargetBranch(description: string | null | undefined): string | null {
  const line = parseBriefFieldLine(description, "Target branch");
  if (line === null) return null;
  const firstToken = line
    .split(/\s+/u, 1)[0]
    ?.replace(/^`+|`+$/gu, "")
    .replace(/[.,;:!?)]+$/u, "");
  return firstToken && isSafeRef(firstToken) ? firstToken : null;
}

export function countReviewRounds(
  verdict: ShipVerdict | null,
  reviewThreadIds: ReadonlySet<string>,
  comments: readonly { body: string; kind: string; threadId: string | null }[],
  pendingPassedHead?: string | null,
): number | null {
  if (verdict === "skipped") return 0;
  let finalComments = 0;
  let verdictComments = 0;
  const passedHeadPrefix =
    pendingPassedHead != null
      ? new RegExp(`^Verdict:\\s*review\\s+passed\\s+at\\s+${pendingPassedHead}\\b`, "iu")
      : null;
  let hasPassedForHead = false;
  for (const comment of comments) {
    const trimmed = comment.body.trimStart();
    if (comment.threadId !== null && reviewThreadIds.has(comment.threadId)) {
      if (/^Final:/iu.test(trimmed)) finalComments += 1;
    } else if (/^Verdict:\s*review\s+(?:findings|passed)\b/iu.test(trimmed)) {
      verdictComments += 1;
      if (passedHeadPrefix?.test(trimmed)) hasPassedForHead = true;
    }
  }
  if (verdict === "passed" && passedHeadPrefix !== null && !hasPassedForHead) verdictComments += 1;
  const rounds = Math.max(finalComments, verdictComments);
  return rounds > 0 ? rounds : null;
}

export type RawCheckRun = {
  name: string;
  status: string;
  conclusion: string | null;
  html_url?: string | null;
};

export type RawCommitStatus = {
  context: string;
  state: string;
  target_url?: string | null;
};

function toHttpsOrNull(url: string | null | undefined): string | null {
  return url && url.startsWith("https://") ? url : null;
}

const emptyChecks = (status: "unavailable" | "none"): ShipChecks => ({
  status,
  passed: 0,
  pending: 0,
  failed: 0,
  total: 0,
  items: [],
});

export const UNAVAILABLE_CHECKS: ShipChecks = emptyChecks("unavailable");
export const EMPTY_CHECKS: ShipChecks = emptyChecks("none");

function classifyCheckRun(status: string, conclusion: string | null): ShipCheckItem["state"] {
  if (status !== "completed") return "pending";
  if (conclusion === "success") return "passed";
  return conclusion === "neutral" || conclusion === "skipped" ? "neutral" : "failed";
}

export function summarizeChecks(
  checkRuns: readonly RawCheckRun[],
  commitStatuses: readonly RawCommitStatus[],
): ShipChecks {
  const items: ShipCheckItem[] = [];
  let passed = 0;
  let pending = 0;
  let failed = 0;
  const push = (name: string, state: ShipCheckItem["state"], url: string | null | undefined) => {
    items.push({ name, state, url: toHttpsOrNull(url) });
    if (state === "passed") passed += 1;
    else if (state === "pending") pending += 1;
    else if (state === "failed") failed += 1;
  };
  for (const run of checkRuns) {
    push(run.name, classifyCheckRun(run.status, run.conclusion), run.html_url);
  }
  for (const s of commitStatuses) {
    const state = s.state === "success" ? "passed" : s.state === "pending" ? "pending" : "failed";
    push(s.context, state, s.target_url);
  }
  if (items.length === 0) return EMPTY_CHECKS;
  const status = failed > 0 ? "failed" : pending > 0 ? "pending" : "passed";
  return { status, passed, pending, failed, total: items.length, items };
}

/** Parse a stored `asks.ship_data` JSON string, returning null when absent, invalid, or for another head. */
export function parseStoredShipSummary(
  raw: string | null,
  expectedHead: string | null,
): ShipSummary | null {
  if (raw === null) return null;
  try {
    const parsed = shipSummarySchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    if (expectedHead !== null && parsed.data.head !== expectedHead.toLowerCase()) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

// ── GitHub provider (strictly remote via `gh`, never local crew git) ───

const ghRepoSchema = z.object({
  nameWithOwner: z.string(),
  isFork: z.boolean(),
  parent: z
    .object({
      owner: z.object({ login: z.string() }),
      name: z.string(),
    })
    .nullable()
    .optional(),
  defaultBranchRef: z.object({ name: z.string() }).nullable().optional(),
});

const ghPrSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string().url(),
  state: z.string(),
  isDraft: z.boolean().optional(),
  baseRefName: z.string(),
  headRefOid: z.string().nullable().optional(),
  headRefName: z.string().nullable().optional(),
  headRepositoryOwner: z
    .object({ id: z.string().nullable().optional(), login: z.string().nullable().optional() })
    .nullable()
    .optional(),
});

const ghCompareSchema = z.object({
  merge_base_commit: z.object({ sha: z.string() }).optional(),
  total_commits: z.number().int().nonnegative().optional(),
  commits: z
    .array(z.object({ sha: z.string(), commit: z.object({ message: z.string() }) }))
    .default([]),
  files: z
    .array(
      z.object({
        filename: z.string(),
        previous_filename: z.string().optional(),
        status: z.string(),
        additions: z.number().int().nonnegative().default(0),
        deletions: z.number().int().nonnegative().default(0),
        patch: z.string().optional(),
      }),
    )
    .default([]),
});

const ghCheckRunsSchema = z.object({
  check_runs: z
    .array(
      z.object({
        name: z.string(),
        status: z.string(),
        conclusion: z.string().nullable(),
        html_url: z.string().nullable().optional(),
      }),
    )
    .default([]),
});

const ghCommitStatusSchema = z.object({
  statuses: z
    .array(
      z.object({
        context: z.string(),
        state: z.string(),
        target_url: z.string().nullable().optional(),
      }),
    )
    .default([]),
});

const PR_JSON_FIELDS =
  "number,title,url,state,isDraft,baseRefName,headRefOid,headRefName,headRepositoryOwner";

function assertSafe(ok: boolean, label: string, value: string): void {
  if (!ok) throw new Error(`invalid ${label} ${JSON.stringify(value)}`);
}

function toPrState(state: string, isDraft?: boolean): ShipPullRequest["state"] {
  const lower = state.toLowerCase();
  if (lower === "merged") return "merged";
  if (lower === "closed") return "closed";
  return isDraft === true ? "draft" : "open";
}

function normalizeFileStatus(raw: string): ShipFileStatus {
  const lower = raw.toLowerCase();
  if (lower === "added" || lower === "renamed" || lower === "copied") return lower;
  return lower === "removed" || lower === "deleted" ? "deleted" : "modified";
}

function normalizeNonEmpty(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
}

function toPullRequest(pr: z.infer<typeof ghPrSchema>): ShipPullRequest {
  if (!pr.url.startsWith("https://")) {
    throw new Error(`pull request #${pr.number} has non-HTTPS URL`);
  }
  const headBranch = normalizeNonEmpty(pr.headRefName);
  const headOwner = normalizeNonEmpty(pr.headRepositoryOwner?.login);
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    state: toPrState(pr.state, pr.isDraft),
    baseBranch: pr.baseRefName,
    headSha: normalizeNonEmpty(pr.headRefOid)?.toLowerCase() ?? null,
    ...(headBranch === null ? {} : { headBranch }),
    ...(headOwner === null ? {} : { headOwner }),
  };
}

async function runGh(args: readonly string[], signal: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync("gh", [...args], {
    maxBuffer: GH_MAX_BUFFER,
    signal,
    env: { ...process.env, GH_PROMPT_DISABLED: "1" },
  });
  return stdout;
}

async function runGhJson<S extends z.ZodType>(
  args: readonly string[],
  schema: S,
  signal: AbortSignal,
): Promise<z.infer<S>> {
  return schema.parse(JSON.parse(await runGh(args, signal)));
}

function parseCompareResponse(raw: string): CompareData {
  const data = ghCompareSchema.parse(JSON.parse(raw));
  const mergeBaseRaw = data.merge_base_commit?.sha.toLowerCase() ?? null;
  const mergeBase = mergeBaseRaw !== null && FULL_SHA_RE.test(mergeBaseRaw) ? mergeBaseRaw : null;
  const commits: ShipCommit[] = data.commits.map((c) => ({
    sha: c.sha.toLowerCase(),
    subject: c.commit.message.split(/\r?\n/u, 1)[0] ?? "",
  }));
  let totalAdditions = 0;
  let totalDeletions = 0;
  const files: ShipFile[] = data.files.map((file) => {
    totalAdditions += file.additions;
    totalDeletions += file.deletions;
    const status = normalizeFileStatus(file.status);
    return {
      path: file.filename,
      previousPath: file.previous_filename ?? null,
      status,
      additions: file.additions,
      deletions: file.deletions,
      binary:
        file.patch === undefined &&
        file.additions === 0 &&
        file.deletions === 0 &&
        status !== "renamed",
    };
  });
  return {
    mergeBase,
    commits,
    commitsTruncated: (data.total_commits ?? commits.length) > commits.length,
    files,
    filesTruncated: files.length >= 300,
    totalAdditions,
    totalDeletions,
  };
}

/** Returns only an open PR whose `headRefOid` matches `head` exactly (never falls back to `list[0]`). */
export function parseExactHeadPullRequest(raw: string, head: string): ShipPullRequest | null {
  const list = z.array(ghPrSchema).parse(JSON.parse(raw));
  const exact = list.find((pr) => pr.headRefOid?.toLowerCase() === head.toLowerCase());
  return exact === undefined ? null : toPullRequest(exact);
}

export function createShipDataProvider(): ShipDataProvider {
  const checkRepo = (repo: string) => assertSafe(isSafeRepo(repo), "repository", repo);
  const checkSha = (head: string) => assertSafe(FULL_SHA_RE.test(head), "commit sha", head);
  const checkRef = (ref: string) => assertSafe(isSafeRef(ref), "git ref", ref);
  return {
    async readRepoInfo(repo, signal) {
      checkRepo(repo);
      const info = await runGhJson(
        ["repo", "view", "--json", "nameWithOwner,isFork,parent,defaultBranchRef", "--", repo],
        ghRepoSchema,
        signal,
      );
      const parent = info.parent != null ? `${info.parent.owner.login}/${info.parent.name}` : null;
      const defaultBranch = info.defaultBranchRef?.name ?? null;
      return {
        nameWithOwner: info.nameWithOwner,
        isFork: info.isFork,
        parent: parent !== null && isSafeRepo(parent) ? parent : null,
        defaultBranch: defaultBranch !== null && isSafeRef(defaultBranch) ? defaultBranch : null,
      };
    },
    async readPullRequest(repo, prNumber, signal) {
      checkRepo(repo);
      const pr = await runGhJson(
        ["pr", "view", "-R", repo, "--json", PR_JSON_FIELDS, "--", String(prNumber)],
        ghPrSchema,
        signal,
      );
      return toPullRequest(pr);
    },
    async findPullRequestForHead(repo, head, signal) {
      checkRepo(repo);
      checkSha(head);
      const raw = await runGh(
        [
          "pr",
          "list",
          "-R",
          repo,
          "--state",
          "open",
          "--search",
          head,
          "--limit",
          "10",
          "--json",
          PR_JSON_FIELDS,
        ],
        signal,
      );
      return parseExactHeadPullRequest(raw, head);
    },
    async readCompare(repo, baseRef, head, signal) {
      checkRepo(repo);
      checkRef(baseRef);
      checkSha(head);
      return parseCompareResponse(
        await runGh(
          ["api", `repos/${repo}/compare/${encodeURIComponent(baseRef)}...${head}`],
          signal,
        ),
      );
    },
    async readChecks(repo, head, signal) {
      checkRepo(repo);
      checkSha(head);
      const [runs, statuses] = await Promise.all([
        runGhJson(
          ["api", `repos/${repo}/commits/${head}/check-runs?per_page=100`],
          ghCheckRunsSchema,
          signal,
        ),
        runGhJson(["api", `repos/${repo}/commits/${head}/status`], ghCommitStatusSchema, signal),
      ]);
      return summarizeChecks(runs.check_runs, statuses.statuses);
    },
    async readBranchHead(repo, branch, signal) {
      checkRepo(repo);
      checkRef(branch);
      try {
        const raw = await runGh(
          [
            "api",
            `repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`,
            "--jq",
            ".object.sha",
          ],
          signal,
        );
        const sha = raw.trim().toLowerCase();
        return FULL_SHA_RE.test(sha) ? sha : null;
      } catch (error) {
        if (/\b404\b|Not Found/iu.test(errorMessage(error))) return null;
        throw error;
      }
    },
  };
}

// ── Crew & Drive helpers shared by classify / legacy backfill ──────────

type ShipDeps = Pick<
  CommandDeps,
  "bb" | "drive" | "registry" | "store" | "tasks" | "issues" | "now"
>;

async function readDriveRepoLines(
  deps: Pick<CommandDeps, "bb" | "drive">,
  captainId: string,
  taskKey: string,
): Promise<{ repoPath: string; lines: string[] }> {
  const prefix = taskPrefix(taskKey);
  const repoPath = prefix === "" ? "repos/<KEY>.md" : `repos/${prefix}.md`;
  const storageRoot = await ensureStorageRoot(deps as CommandDeps).catch(() => null);
  const repoDoc =
    storageRoot !== null && prefix !== ""
      ? deps.drive.read(join(storageRoot, captainId, "repos", `${prefix}.md`))
      : null;
  return { repoPath, lines: parseRepoLinesFromDrive(repoDoc) };
}

/**
 * Reads the task's Implement branch and Review thread ids via `crew.ts` (`threads.list`), or from
 * `crew` when the caller already read it. Propagates errors.
 */
async function readTaskCrewInfo(
  deps: Pick<CommandDeps, "bb" | "store" | "issues">,
  captainId: string,
  taskKey: string,
  crew?: readonly CrewThread[],
): Promise<{
  crewBranch: string | null;
  implementBaseBranch: string | null;
  reviewThreadIds: Set<string>;
}> {
  crew ??= await readCrew(deps, captainId);
  const liveImpl = crewOnTask(crew, taskKey, "implement", { includeErrored: true })[0];
  const anyImpl =
    liveImpl ??
    crew.find(
      (member) =>
        member.role === "implement" && member.rows.some((row) => row.task.key === taskKey),
    );
  const crewBranch = anyImpl?.thread.environmentBranchName ?? null;
  const reviewThreadIds = new Set<string>();
  for (const member of crew) {
    if (member.role === "review" && member.rows.some((row) => row.task.key === taskKey)) {
      reviewThreadIds.add(member.thread.id);
    }
  }
  return {
    crewBranch,
    implementBaseBranch: anyImpl?.crewRole?.baseBranch ?? null,
    reviewThreadIds,
  };
}

type UnreadOwner = { threadId: string; reason: string; fix: string };

async function offCrewReviewThreads(
  deps: Pick<CommandDeps, "store" | "tasks">,
  taskId: string,
  threadIds: readonly string[],
): Promise<Set<string>> {
  const review = new Set(
    threadIds.filter((threadId) => deps.store.crewRole(threadId)?.role === "review"),
  );
  if (review.size === threadIds.length) return review;
  const attached = await deps.tasks.taskThreads(taskId).catch(() => []);
  for (const { threadId, presetName } of attached) {
    if (
      threadIds.includes(threadId) &&
      presetName !== undefined &&
      roleOfPreset(presetName) === "review"
    ) {
      review.add(threadId);
    }
  }
  return review;
}

async function unreadOwners(
  deps: Pick<CommandDeps, "bb" | "store" | "tasks">,
  crew: readonly CrewThread[],
  task: Pick<TasksTask, "id" | "key">,
  threadIds: readonly string[],
  signal: AbortSignal,
): Promise<UnreadOwner[]> {
  const detach = (threadId: string) => `bb tasks detach ${task.key} --thread ${threadId}`;
  const owned = (threadId: string, who: string): UnreadOwner => ({
    threadId,
    reason: `pull request lookup unavailable for ${threadId}, ${who}`,
    fix: `wake ${threadId}'s host so Tasks can read its PR, then rerun verdict --ship; if ${threadId} no longer owns the change, detach it: ${detach(threadId)}`,
  });
  const offCrew = threadIds.filter(
    (threadId) => !crew.some((entry) => entry.thread.id === threadId),
  );
  const review =
    offCrew.length === 0 ? new Set<string>() : await offCrewReviewThreads(deps, task.id, offCrew);
  const owners = await Promise.all(
    threadIds.map(async (threadId): Promise<UnreadOwner | null> => {
      const member = crew.find((entry) => entry.thread.id === threadId);
      if (member !== undefined) {
        if (member.role === "review") return null;
        const label = member.role === null ? "crew" : ROLE_SPECS[member.role].label;
        return owned(threadId, `${task.key}'s ${label} thread`);
      }
      if (review.has(threadId)) return null;
      try {
        const thread = await deps.bb.sdk.threads.get({ threadId, signal });
        if (thread.archivedAt !== null || (thread.deletedAt ?? null) !== null) return null;
        return owned(threadId, `a live thread outside the crew on ${task.key}`);
      } catch (error) {
        if (isNotFound(error)) return null;
        return {
          threadId,
          reason: `pull request lookup unavailable for ${threadId}, and bb could not read the thread (${(error as Error).message})`,
          fix: `bb could not read ${threadId}; if it can't own the change, detach it: ${detach(threadId)}`,
        };
      }
    }),
  );
  return owners.filter((owner) => owner !== null);
}

type ClassifiedShip = Extract<ShipClassification, { ok: true }>;

const CLASSIFY_ERR = "cannot classify ship path: ";

function refuse(reason: string, fix: string): never {
  throw new Refusal([{ reason, fix }]);
}

function refuseClassify(reason: string, fix: string): never {
  refuse(`${CLASSIFY_ERR}${reason}`, fix);
}

async function orRefuse<T>(
  run: () => Promise<T>,
  reason: (msg: string) => string,
  fix: string,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    refuse(reason(errorMessage(error)), fix);
  }
}

const orClassifyRefuse = <T>(run: () => Promise<T>, reason: (msg: string) => string, fix: string) =>
  orRefuse(run, (msg) => `${CLASSIFY_ERR}${reason(msg)}`, fix);

async function refuseUnreadOwners(
  deps: Pick<CommandDeps, "bb" | "store" | "issues" | "tasks">,
  captainId: string,
  task: Pick<TasksTask, "id" | "key">,
  unavailableThreadIds: readonly string[],
  signal: AbortSignal,
): Promise<CrewThread[] | undefined> {
  if (unavailableThreadIds.length === 0) return undefined;
  const crew = await orClassifyRefuse(
    () => readCrew(deps, captainId, signal),
    (msg) => `could not read crew threads for ${task.key} (${msg})`,
    "retry once Tasks and bb threads are reachable",
  );
  const owners = await unreadOwners(deps, crew, task, unavailableThreadIds, signal);
  if (owners.length > 0) {
    throw new Refusal(
      owners.map(({ reason, fix }) => ({ reason: `${CLASSIFY_ERR}${reason}`, fix })),
    );
  }
  return crew;
}

function buildShipDetail(
  classified: ClassifiedShip,
  head: string,
  verdict: ShipVerdict,
  reason: string | null,
): string {
  const pathLine =
    classified.path === "pr"
      ? `Ships PR #${classified.pr.number} into ${classified.targetBranch}.`
      : `Ships directly to ${classified.targetBranch}, no PR.`;
  return [
    `Review ${verdict} at ${head}.`,
    pathLine,
    reason,
    "Ship lets the Captain ship it at that head. Hold keeps it open.",
  ]
    .filter((part) => part !== null)
    .join(" ");
}

async function resolveAttachedOpenPrs(
  provider: ShipDataProvider,
  attachedPrs: readonly { url: string; number: number; title: string; state: string }[],
  prRepo: string,
  taskKey: string,
  signal: AbortSignal,
): Promise<ShipPullRequest[]> {
  const openPrs: ShipPullRequest[] = [];
  for (const attached of attachedPrs) {
    const parsed = parseRepoFromPrUrl(attached.url);
    if (parsed === null) {
      refuseClassify(
        `${taskKey} PR #${attached.number} has invalid or non-HTTPS URL ${JSON.stringify(attached.url)}`,
        `attach a valid https://github.com/${prRepo}/pull/<n> URL`,
      );
    }
    if (parsed.repo.toLowerCase() !== prRepo.toLowerCase()) {
      refuseClassify(
        `${taskKey} PR #${attached.number} belongs to ${parsed.repo}, not ${prRepo}`,
        `detach the mismatched PR or fix Repo: in repos/${taskPrefix(taskKey)}.md`,
      );
    }
    const normalized = attached.state.trim().toLowerCase();
    if (normalized === "merged" || normalized === "closed") continue;
    const livePr = await orClassifyRefuse(
      () => provider.readPullRequest(prRepo, parsed.number, signal),
      (msg) => `gh pr view #${parsed.number} on ${prRepo} failed (${msg})`,
      `check gh auth and PR #${parsed.number} on ${prRepo}`,
    );
    if (livePr === null) {
      refuseClassify(
        `PR #${parsed.number} was not found on ${prRepo}`,
        `check PR #${parsed.number} on ${prRepo}`,
      );
    }
    if (livePr.state === "open" || livePr.state === "draft") openPrs.push(livePr);
  }
  return openPrs;
}

function pickDirectOrPrPath(input: {
  taskKey: string;
  head: string;
  repoInfo: ShipRepoInfo;
  prRepo: string;
  briefDirect: boolean;
  fallbackTarget: string | null;
  crewBranch: string | null;
  reviewThreadIds: ReadonlySet<string>;
  openPrs: readonly ShipPullRequest[];
}): ClassifiedShip {
  const repoAllowsDirect = isDirectShipRepo(input.repoInfo);
  if (repoAllowsDirect && input.briefDirect && input.openPrs.length === 0) {
    if (input.fallbackTarget === null) {
      refuseClassify(
        `direct ship for ${input.taskKey} has no target branch`,
        `add "Target branch: <branch>" to ${input.taskKey}'s brief`,
      );
    }
    if (input.crewBranch === null) {
      refuseClassify(
        `direct ship for ${input.taskKey} has no Implement crew branch`,
        `ensure ${input.taskKey}'s Implement thread is on a pushed branch and retry`,
      );
    }
    return {
      ok: true,
      path: "direct",
      repo: input.repoInfo.nameWithOwner,
      targetBranch: input.fallbackTarget,
      pr: null,
      crewBranch: input.crewBranch,
      reviewThreadIds: input.reviewThreadIds,
    };
  }
  if (input.openPrs.length === 0) {
    const why = input.repoInfo.isFork
      ? `${input.repoInfo.nameWithOwner} is a fork (ships by PR to ${input.prRepo}), and ${input.taskKey} has no open PR`
      : !repoAllowsDirect
        ? `${input.repoInfo.nameWithOwner} is not a direct-ship repo (ships by PR), and ${input.taskKey} has no open PR`
        : `${input.taskKey}'s brief Remote: line does not affirm "direct ship" (so it ships by PR), and ${input.taskKey} has no open PR`;
    const fix = repoAllowsDirect
      ? `open a PR on ${input.prRepo} and attach it to ${input.taskKey}, or set "Remote: direct ship" in the brief`
      : `open a PR on ${input.prRepo} and attach it to ${input.taskKey} before running verdict --ship`;
    refuseClassify(why, fix);
  }
  let chosen = input.openPrs[0]!;
  if (input.openPrs.length > 1) {
    const exact = input.openPrs.filter((pr) => pr.headSha?.toLowerCase() === input.head);
    if (exact.length !== 1) {
      refuseClassify(
        `${input.taskKey} has ${input.openPrs.length} open PRs (${input.openPrs.map((pr) => `#${pr.number}`).join(", ")})`,
        "close or detach the extra PR so one open PR matches the reviewed head",
      );
    }
    chosen = exact[0]!;
  }
  return {
    ok: true,
    path: "pr",
    repo: input.prRepo,
    targetBranch: chosen.baseBranch || input.fallbackTarget || "main",
    pr: chosen,
    crewBranch: input.crewBranch,
    reviewThreadIds: input.reviewThreadIds,
  };
}

// ── Service: classify, capture, and live review ────────────────────────

type LastLiveChecks = { checks: ShipChecks; capturedAt: number | null };

function withStaleChecks(
  snapshot: ShipSummary,
  previous: LastLiveChecks | undefined,
  headMoved: ShipHeadMoved | null = snapshot.headMoved,
): ShipSummary {
  const checks = previous?.checks ?? snapshot.checks;
  return {
    ...snapshot,
    headMoved,
    checks,
    checksCapturedAt: previous !== undefined ? previous.capturedAt : snapshot.checksCapturedAt,
    checksStale: checks.status !== "unavailable",
  };
}

function capMapSize(map: Map<string, unknown>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export type ShipService = ReturnType<typeof createShipService>;

export function createShipService(provider: ShipDataProvider) {
  const reviewCache = new Map<string, { at: number; result: ShipReviewResult }>();
  const lastLiveChecks = new Map<string, LastLiveChecks>();
  const inFlightReview = new Map<string, Promise<ShipReviewResult>>();
  const reviewGeneration = new Map<string, number>();

  const generationOf = (askId: string) => reviewGeneration.get(askId) ?? 0;

  function pruneReviewCache(now: number): void {
    for (const [key, entry] of reviewCache) {
      if (now - entry.at >= REVIEW_TTL_MS) reviewCache.delete(key);
    }
    capMapSize(reviewCache, REVIEW_CACHE_MAX);
    capMapSize(lastLiveChecks, REVIEW_CACHE_MAX);
  }

  function evictAsk(askId: string): void {
    reviewGeneration.set(askId, generationOf(askId) + 1);
    const prefix = `${askId}:`;
    for (const map of [reviewCache, lastLiveChecks, inFlightReview] as const) {
      for (const key of map.keys()) {
        if (key.startsWith(prefix)) map.delete(key);
      }
    }
  }

  async function classifyShipPath(
    deps: ShipDeps,
    captain: Pick<Captain, "threadId">,
    input: { task: TasksTask; head: string },
    signal: AbortSignal,
  ): Promise<ClassifiedShip> {
    const head = input.head.toLowerCase();
    const { repoPath, lines } = await readDriveRepoLines(deps, captain.threadId, input.task.key);
    if (lines.length === 0) {
      refuseClassify(
        `${repoPath} has no Repo: <owner>/<repo> line`,
        `write one "Repo: <owner>/<repo>" line to ${repoPath} in the Captain's Drive`,
      );
    }
    if (lines.length > 1) {
      refuseClassify(
        `${repoPath} has ${lines.length} Repo: lines`,
        `keep a single "Repo: <owner>/<repo>" line in ${repoPath}`,
      );
    }
    const configuredRepo = lines[0]!;
    const repoInfo = await orClassifyRefuse(
      () => provider.readRepoInfo(configuredRepo, signal),
      (msg) => `gh repo view ${configuredRepo} failed (${msg})`,
      `check gh auth and "Repo: ${configuredRepo}" in ${repoPath}`,
    );
    const prRepo =
      repoInfo.isFork && repoInfo.parent !== null ? repoInfo.parent : repoInfo.nameWithOwner;
    const prResult: TasksTaskPullRequests = await orClassifyRefuse(
      () => deps.tasks.listTaskPullRequests(input.task.id),
      (msg) => `could not read pull requests for ${input.task.key} (${msg})`,
      "retry once Tasks is reachable",
    );
    const crew = await refuseUnreadOwners(
      deps,
      captain.threadId,
      input.task,
      prResult.unavailableThreadIds,
      signal,
    );
    const openPrs = await resolveAttachedOpenPrs(
      provider,
      prResult.pullRequests,
      prRepo,
      input.task.key,
      signal,
    );
    if (openPrs.length === 0) {
      const found = await orClassifyRefuse(
        () => provider.findPullRequestForHead(prRepo, head, signal),
        (msg) => `gh pr list on ${prRepo} failed (${msg})`,
        `check gh auth and retry on ${prRepo}`,
      );
      if (found !== null && (found.state === "open" || found.state === "draft"))
        openPrs.push(found);
    }
    const crewInfo = await orClassifyRefuse(
      () => readTaskCrewInfo(deps, captain.threadId, input.task.key, crew),
      (msg) => `could not read crew threads for ${input.task.key} (${msg})`,
      "retry once Tasks and bb threads are reachable",
    );
    const fallbackTarget =
      parseBriefTargetBranch(input.task.description) ??
      crewInfo.implementBaseBranch ??
      repoInfo.defaultBranch;

    return pickDirectOrPrPath({
      taskKey: input.task.key,
      head,
      repoInfo,
      prRepo,
      briefDirect: briefRemoteSaysDirectShip(input.task.description),
      fallbackTarget,
      crewBranch: crewInfo.crewBranch,
      reviewThreadIds: crewInfo.reviewThreadIds,
      openPrs,
    });
  }

  async function verifyDirectBranchPushed(
    repo: string,
    crewBranch: string,
    head: string,
    signal: AbortSignal,
  ): Promise<ShipHeadMoved | null> {
    const remoteHead = await orRefuse(
      () => provider.readBranchHead(repo, crewBranch, signal),
      (msg) => `cannot open ship ask: could not read branch ${crewBranch} on ${repo} (${msg})`,
      `push ${crewBranch} to ${repo} and retry`,
    );
    if (remoteHead === null) {
      refuse(
        `cannot open ship ask: crew-branch-missing — branch ${crewBranch} is not pushed to ${repo}`,
        `push ${crewBranch} at ${head} to ${repo} before running verdict --ship`,
      );
    }
    return remoteHead.toLowerCase() === head
      ? null
      : { currentHead: remoteHead.toLowerCase(), source: "branch" };
  }

  async function captureSnapshot(
    deps: ShipDeps,
    input: { task: TasksTask; head: string; verdict: ShipVerdict; classified: ClassifiedShip },
    signal: AbortSignal,
  ): Promise<ShipSummary> {
    const head = input.head.toLowerCase();
    const { classified } = input;
    let headMoved: ShipHeadMoved | null = null;
    if (classified.path === "direct") {
      headMoved = await verifyDirectBranchPushed(
        classified.repo,
        classified.crewBranch,
        head,
        signal,
      );
    } else if (classified.pr.headSha !== null && classified.pr.headSha.toLowerCase() !== head) {
      headMoved = { currentHead: classified.pr.headSha.toLowerCase(), source: "pr" };
    }
    const compare = await orRefuse(
      () => provider.readCompare(classified.repo, classified.targetBranch, head, signal),
      (msg) => `cannot capture ship snapshot for ${input.task.key} @${head}: ${msg}`,
      classified.path === "direct"
        ? `push the reviewed head ${head} to ${classified.repo} and retry`
        : `check that ${head} and ${classified.targetBranch} exist on ${classified.repo}`,
    );
    const [checksResult, comments] = await Promise.all([
      provider.readChecks(classified.repo, head, signal).then(
        (checks) => ({ checks, capturedAt: deps.now() as number | null }),
        () => ({ checks: UNAVAILABLE_CHECKS, capturedAt: null }),
      ),
      deps.tasks.listComments(input.task.id).catch(() => []),
    ]);
    const sourceControlKey =
      classified.path === "pr"
        ? derivePrChangeKey({ repo: classified.repo, pr: classified.pr })
        : null;

    return {
      path: classified.path,
      head,
      mergeBase: compare.mergeBase,
      targetBranch: classified.targetBranch,
      repo: classified.repo,
      crewBranch: classified.crewBranch,
      pr: classified.pr,
      verdict: input.verdict,
      reviewRounds: countReviewRounds(input.verdict, classified.reviewThreadIds, comments, head),
      note: null,
      commits: compare.commits,
      commitsTruncated: compare.commitsTruncated,
      files: compare.files,
      filesTruncated: compare.filesTruncated,
      totalAdditions: compare.totalAdditions,
      totalDeletions: compare.totalDeletions,
      checks: checksResult.checks,
      checksCapturedAt: checksResult.capturedAt,
      checksStale: false,
      headMoved,
      unavailableReason: null,
      diffAvailable: true,
      ...(sourceControlKey === null ? {} : { sourceControlKey }),
      taskTitle: input.task.title,
    };
  }

  /** Refreshes ONLY live head-moved status and CI checks against the immutable snapshot. */
  async function refreshFromSnapshot(
    cacheKey: string,
    snapshot: ShipSummary,
    now: number,
    signal: AbortSignal,
  ): Promise<{ summary: ShipSummary; liveHead: ShipLiveHeadState }> {
    if (snapshot.repo === null) {
      return {
        summary: snapshot,
        liveHead: snapshot.headMoved === null ? "unknown" : "moved",
      };
    }
    const [liveRead, checksUpdate] = await Promise.all([
      readLiveHead(provider, snapshot, signal),
      provider.readChecks(snapshot.repo, snapshot.head, signal).then(
        (checks) => ({ ok: true as const, checks }),
        () => ({ ok: false as const }),
      ),
    ]);
    const headMoved = liveRead.status === "moved" ? liveRead.moved : snapshot.headMoved;
    const liveHead: ShipLiveHeadState = headMoved !== null ? "moved" : liveRead.status;
    if (checksUpdate.ok) {
      lastLiveChecks.delete(cacheKey);
      lastLiveChecks.set(cacheKey, { checks: checksUpdate.checks, capturedAt: now });
      return {
        summary: {
          ...snapshot,
          headMoved,
          checks: checksUpdate.checks,
          checksCapturedAt: now,
          checksStale: false,
        },
        liveHead,
      };
    }
    return {
      summary: withStaleChecks(snapshot, lastLiveChecks.get(cacheKey), headMoved),
      liveHead,
    };
  }

  return {
    /** Evict any cached live review result for an ask (call on answer/supersede). */
    evict: evictAsk,

    /** Classify the ship path AND capture the immutable snapshot before opening a ship ask. */
    async prepare(
      deps: ShipDeps,
      captain: Pick<Captain, "threadId">,
      input: { task: TasksTask; head: string; verdict: ShipVerdict; reason: string | null },
    ): Promise<ShipPrepared> {
      const signal = AbortSignal.timeout(CAPTURE_DEADLINE_MS);
      try {
        const classified = await classifyShipPath(
          deps,
          captain,
          { task: input.task, head: input.head },
          signal,
        );
        const detail = buildShipDetail(
          classified,
          input.head.toLowerCase(),
          input.verdict,
          input.reason,
        );
        const summary = await captureSnapshot(
          deps,
          { task: input.task, head: input.head, verdict: input.verdict, classified },
          signal,
        );
        return { ok: true, classified, detail, summary };
      } catch (error) {
        if (error instanceof Refusal) return { ok: false, blockers: error.blockers };
        throw error;
      }
    },

    /** Live review read for one ship ask: reads snapshot only, refreshes head-moved & checks. */
    async review(
      deps: ShipDeps,
      _captain: Pick<Captain, "threadId"> & { homeProjectId?: string | null },
      ask: Ask,
    ): Promise<ShipReviewResult> {
      if (ask.kind !== "ship") return { summary: null, unavailableReason: "not a ship ask" };
      if (ask.head === null || !FULL_SHA_RE.test(ask.head)) {
        return { summary: null, unavailableReason: "ship ask has no recorded full head SHA" };
      }
      const now = deps.now();
      pruneReviewCache(now);
      const cacheKey = `${ask.id}:${ask.head.toLowerCase()}`;
      const cached = reviewCache.get(cacheKey);
      if (cached !== undefined && now - cached.at < REVIEW_TTL_MS) {
        return cached.result;
      }
      const running = inFlightReview.get(cacheKey);
      if (running !== undefined) return running;

      const gen = generationOf(ask.id);
      const cacheResult = (result: ShipReviewResult) => {
        if (generationOf(ask.id) !== gen) return;
        reviewCache.delete(cacheKey);
        reviewCache.set(cacheKey, { at: deps.now(), result });
      };
      const promise = (async (): Promise<ShipReviewResult> => {
        const signal = AbortSignal.timeout(LIVE_DEADLINE_MS);
        const stored = parseStoredShipSummary(ask.shipData, ask.head);
        if (stored === null) {
          const unavailable: ShipReviewResult = {
            summary: null,
            unavailableReason: "ship snapshot unavailable for this ask",
          };
          cacheResult(unavailable);
          return unavailable;
        }
        const { summary, liveHead } = await refreshFromSnapshot(
          cacheKey,
          stored,
          deps.now(),
          signal,
        );
        const result: ShipReviewResult = {
          summary,
          unavailableReason: summary.unavailableReason,
          liveHead,
        };
        cacheResult(result);
        return result;
      })()
        .catch((error: unknown): ShipReviewResult => {
          const fallback = parseStoredShipSummary(ask.shipData, ask.head);
          return {
            summary:
              fallback === null ? null : withStaleChecks(fallback, lastLiveChecks.get(cacheKey)),
            unavailableReason: errorMessage(error),
            liveHead: fallback?.headMoved != null ? "moved" : "unknown",
          };
        })
        .finally(() => {
          if (inFlightReview.get(cacheKey) === promise) inFlightReview.delete(cacheKey);
        });
      inFlightReview.set(cacheKey, promise);
      return promise;
    },
  };
}

type LiveHeadRead =
  | { status: "matched" }
  | { status: "moved"; moved: ShipHeadMoved }
  | { status: "unknown" };

async function readLiveHead(
  provider: ShipDataProvider,
  snapshot: ShipSummary,
  signal: AbortSignal,
): Promise<LiveHeadRead> {
  if (snapshot.repo === null) return { status: "unknown" };
  let source: "pr" | "branch";
  let rawHead: string | null | undefined;
  try {
    if (snapshot.path !== "direct" && snapshot.pr !== null) {
      source = "pr";
      rawHead = (await provider.readPullRequest(snapshot.repo, snapshot.pr.number, signal))
        ?.headSha;
    } else if (snapshot.crewBranch !== null && snapshot.crewBranch !== snapshot.targetBranch) {
      source = "branch";
      rawHead = await provider.readBranchHead(snapshot.repo, snapshot.crewBranch, signal);
    } else {
      return { status: "unknown" };
    }
  } catch {
    return { status: "unknown" };
  }
  const currentHead = rawHead?.trim().toLowerCase() ?? "";
  if (currentHead === "") return { status: "unknown" };
  return currentHead === snapshot.head
    ? { status: "matched" }
    : { status: "moved", moved: { currentHead, source } };
}
