import { taskDetailUrl } from "../contract/task-url.ts";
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
import { repoPolicy } from "./repos.ts";
import { crewOnTask, readCrew, findCaptainRepo, type CrewThread } from "./crew.ts";
import { errorMessage } from "./deadline.ts";
import { Refusal, type Blocker, refuseWith } from "./output.ts";
import type { Captain } from "./registry.ts";
import { ROLE_SPECS, roleOfPreset, type ShipVerdict } from "./roles.ts";
import type { Ask } from "./store.ts";
import { parseColumn } from "./store/references.ts";
import { tasksFor, type TasksTask, type TasksTaskPullRequests } from "./tasks-client.ts";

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

/** Shared policy for repo list and ship verdicts. */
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

type ShipBase = { repo: string; targetBranch: string; reviewThreadIds: ReadonlySet<string> };

export type ShipClassification =
  | (ShipBase & { ok: true; path: "pr"; pr: ShipPullRequest; crewBranch: string | null })
  | (ShipBase & { ok: true; path: "direct"; pr: null; crewBranch: string })
  | { ok: false; blockers: Blocker[] };

const CONSEQUENCE = "Ship lets the Captain ship it at that head. Hold keeps it open.";

/** The text stored with a ship ask, which the CLI prints. `shipReason` reads the reason back out. */
function shipDetail(
  ship: ClassifiedShip,
  verdict: string,
  head: string,
  reason: string | null,
): string {
  const path =
    ship.path === "pr"
      ? `Ships PR #${ship.pr.number} into ${ship.targetBranch}.`
      : `Ships directly to ${ship.targetBranch}, no PR.`;
  return [`Review ${verdict} at ${head}. ${path}`, reason, CONSEQUENCE]
    .filter((part) => part !== null)
    .join("\n\n");
}

/**
 * The Captain's own words in a ship ask's text, "" when it gave none. Builds before BBP-162 joined
 * the parts with spaces.
 */
export function shipReason(detail: string): string {
  const generated =
    /^Review \S+ at [0-9a-f]+\.\s+Ships (?:PR #\d+ into \S+\.|directly to \S+, no PR\.)(?=\s|$)/u;
  const text = detail.replace(generated, "").trim();
  return text.endsWith(CONSEQUENCE) ? text.slice(0, -CONSEQUENCE.length).trim() : text;
}

export type ShipPrepared =
  | { ok: true; classified: ClassifiedShip; detail: string; summary: ShipSummary }
  | { ok: false; blockers: Blocker[] };

export type ShipDataProvider = {
  hasCommit?: (repo: string, head: string, signal: AbortSignal) => Promise<boolean>;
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

export const isSafeRef = (ref: string): boolean => SAFE_REF_RE.test(ref) && !ref.endsWith("/");

/** Parses an `https://github.com/<owner>/<repo>/pull/<number>` URL via `@bb-plugins/review-request`. */
export function parseRepoFromPrUrl(url: string): { repo: string; number: number } | null {
  const parsed = parsePullRequestUrl(url);
  if (parsed === null) return null;
  const repo = `${parsed.owner}/${parsed.repo}`;
  return isSafeRepo(repo) ? { repo, number: parsed.number } : null;
}

/** Whether a GitHub repo is eligible for direct ship under server policy (never forks). */
export function isDirectShipRepo(info: Pick<ShipRepoInfo, "nameWithOwner" | "isFork">): boolean {
  if (info.isFork !== false) return false;
  const lower = info.nameWithOwner.toLowerCase();
  const owner = lower.split("/")[0] ?? "";
  return DIRECT_SHIP_OWNERS.has(owner) || DIRECT_SHIP_REPOS.has(lower);
}

// Continuations use the marker's content column, relative to its parent.
// Keep original lines for field matching: quoted text cannot set ship policy.
type Container = number | "quote";
function continuation(line: string, stack: Container[]) {
  let depth = 0;
  for (const container of stack) {
    if (container === "quote") {
      const quote = /^ {0,3}> ?/u.exec(line);
      if (!quote) break;
      line = line.slice(quote[0].length);
    } else {
      if (line.trim() && !line.startsWith(" ".repeat(container))) break;
      line = line.slice(container);
    }
    depth++;
  }
  return { depth, line };
}
const thematicBreak = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})$/u;
function openContainers(line: string, stack: Container[], inParagraph: boolean) {
  const initialDepth = stack.length;
  while (line) {
    const quote = /^ {0,3}> ?/u.exec(line);
    if (quote) {
      stack.push("quote");
      line = line.slice(quote[0].length);
      continue;
    }
    if (thematicBreak.test(line)) break;
    const marker = /^ {0,3}(?:[-+*]|(\d{1,9})[.)])( +|$)/u.exec(line);
    if (!marker) break;
    // CommonMark 5.2: only a nonempty item (ordered start 1) interrupts prose.
    if (
      inParagraph &&
      stack.length === initialDepth &&
      (marker[0].length === line.length || (marker[1] !== undefined && Number(marker[1]) !== 1))
    )
      break;
    const spaces = marker[2]!.length;
    const width = marker[0].length - spaces + (spaces >= 1 && spaces <= 4 ? spaces : 1);
    stack.push(width);
    line = line.slice(width);
  }
  return line;
}
function expandTabs(line: string) {
  if (!line.includes("\t")) return line;
  let extra = 0;
  return line.replace(/\t/gu, (_, offset: number) => {
    const width = 4 - ((offset + extra) % 4);
    extra += width - 1;
    return " ".repeat(width);
  });
}
function outsideFences(text: string | null | undefined) {
  let fence = "";
  let inParagraph = false;
  const stack: Container[] = [];
  const lines: string[] = [];
  for (const raw of text?.split(/\r\n?|\n/u) ?? []) {
    const expanded = expandTabs(raw);
    const { line, depth } = continuation(expanded, stack);
    if (depth < stack.length) {
      stack.length = depth;
      inParagraph = false;
      fence = "";
    }
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,}) *$/u.exec(line);
      if (close?.[1]?.startsWith(fence)) fence = "";
      continue;
    }
    const content = openContainers(line, stack, inParagraph);
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(content);
    if (match && !(match[1]![0] === "`" && match[2]!.includes("`"))) fence = match[1]!;
    else lines.push(raw);
    inParagraph =
      !fence &&
      !!content.trim() &&
      !thematicBreak.test(content) &&
      !/^ {0,3}(?:#{1,6}(?: |$)|[=-]+ *$)/u.test(content);
  }
  return lines;
}

/** Returns all `Repo: <owner>/<repo>` lines found in `repos/<KEY>.md`. */
export const parseRepoLinesFromDrive = (markdown: string | null): string[] =>
  outsideFences(markdown).flatMap((line) => {
    const repo = /^Repo:\s*([^\s]+)\s*$/iu.exec(line.trim())?.[1];
    return repo && isSafeRepo(repo) ? [repo] : [];
  });

/** Extracts a standalone `<label>: <value>` line from a task brief, ignoring fenced code blocks. */
function parseBriefFieldLine(description: string | null | undefined, label: string): string | null {
  const prefixRe = new RegExp(`^${label}:\\s*(.+?)\\s*$`, "iu");
  for (const rawLine of outsideFences(description)) {
    const value = prefixRe.exec(rawLine.trim())?.[1]?.trim();
    if (value) return value;
  }
  return null;
}

/** Extracts the `Remote:` line from a task brief. */
export const parseBriefRemoteLine = (description: string | null | undefined): string | null =>
  parseBriefFieldLine(description, "Remote");

/**
 * Matches `direct ship` (or `direct-ship`, optionally backticked) followed by
 * end of line or a template delimiter (`:`, `;`, `.`, `(`), rejecting bare
 * trailing words such as `direct ship not allowed` or `? no`.
 */
const DIRECT_SHIP_LINE_RE = /^`?direct[- ]ship`?(?:$|[.;:]|\s*\()/iu;
const DIRECT_SHIP_TAIL_NEGATION_RE =
  /\b(?:not\s+allowed|forbidden|disabled|disallowed|prohibited|do\s+not|don['’]t|never|open\s+a\s+pr)\b/iu;

/**
 * Whether the brief's `Remote:` line authorizes direct ship (bare `direct ship`
 * or the captain-brief template `direct ship: push the branch; no PR`).
 * Rejects prose elsewhere, fenced blocks, and trailing negations.
 */
export function briefRemoteSaysDirectShip(description: string | null | undefined): boolean {
  const trimmed = parseBriefRemoteLine(description)?.trim();
  return (
    trimmed !== undefined &&
    DIRECT_SHIP_LINE_RE.test(trimmed) &&
    !DIRECT_SHIP_TAIL_NEGATION_RE.test(trimmed)
  );
}

/** Extracts the branch token from a `Target branch: <name>` line in a task brief. */
export function parseBriefTargetBranch(description: string | null | undefined): string | null {
  const line = parseBriefFieldLine(description, "Target branch");
  if (line === null) return null;
  const firstToken = line
    .split(/\s+/u, 1)[0]
    ?.replace(/^`+|`+$/gu, "")
    .replace(/[.,;:!?)]+$/u, "");
  return firstToken && isSafeRef(firstToken) ? firstToken : null;
}

/**
 * Counts completed review rounds on a task from Review crew `Final:` comments
 * and Captain `Verdict: review (findings|passed)` comments; returns 0 for
 * `skipped`, or null when no round markers exist.
 *
 * Pass `pendingPassedHead` when capturing a snapshot inside `verdict review passed --ship`
 * before the current `Verdict: review passed at <head>` comment is posted so that
 * verdict-only round counts include the current passing round.
 */
export function countReviewRounds(
  verdict: ShipVerdict | null,
  reviewThreadIds: ReadonlySet<string>,
  comments: readonly { body: string; kind: string; threadId: string | null }[],
  pendingPassedHead?: string | null,
  persisted?: number,
): number | null {
  if (persisted !== undefined) return persisted;
  if (verdict === "skipped") return 0;
  let finalComments = 0;
  let verdictComments = 0;
  const passedHeadRe =
    pendingPassedHead != null
      ? new RegExp(`^Verdict:\\s*review\\s+passed\\s+at\\s+${pendingPassedHead}\\b`, "iu")
      : null;
  let hasPassedForHead = false;
  for (const { body, threadId } of comments) {
    const trimmed = body.trimStart();
    if (threadId !== null && reviewThreadIds.has(threadId)) {
      if (/^Final:/iu.test(trimmed)) finalComments += 1;
    } else if (/^Verdict:\s*review\s+(?:findings|passed)\b/iu.test(trimmed)) {
      verdictComments += 1;
      hasPassedForHead ||= passedHeadRe?.test(trimmed) ?? false;
    }
  }
  if (verdict === "passed" && passedHeadRe !== null && !hasPassedForHead) verdictComments += 1;
  return Math.max(finalComments, verdictComments) || null;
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

export function summarizeChecks(
  checkRuns: readonly RawCheckRun[],
  commitStatuses: readonly RawCommitStatus[],
): ShipChecks {
  const https = (url: string | null | undefined) => (url?.startsWith("https://") ? url : null);
  const items: ShipCheckItem[] = [
    ...checkRuns.map(({ name, status, conclusion, html_url }): ShipCheckItem => ({
      name,
      state:
        status !== "completed"
          ? "pending"
          : conclusion === "success"
            ? "passed"
            : conclusion === "neutral" || conclusion === "skipped"
              ? "neutral"
              : "failed",
      url: https(html_url),
    })),
    ...commitStatuses.map(({ context, state, target_url }): ShipCheckItem => ({
      name: context,
      state: state === "success" ? "passed" : state === "pending" ? "pending" : "failed",
      url: https(target_url),
    })),
  ];
  if (items.length === 0) return EMPTY_CHECKS;
  const count = (state: ShipCheckItem["state"]) => items.filter((i) => i.state === state).length;
  const [passed, pending, failed] = [count("passed"), count("pending"), count("failed")];
  return {
    status: failed > 0 ? "failed" : pending > 0 ? "pending" : "passed",
    passed,
    pending,
    failed,
    total: items.length,
    items,
  };
}

/** Parse a stored `asks.ship_data` JSON string, returning null when absent, invalid, or for another head. */
export function parseStoredShipSummary(
  raw: string | null,
  expectedHead: string | null,
): ShipSummary | null {
  const parsed = parseColumn(raw, shipSummarySchema);
  return parsed !== null && (expectedHead === null || parsed.head === expectedHead.toLowerCase())
    ? parsed
    : null;
}

// ── GitHub provider (strictly remote via `gh`, never local crew git) ───

const optStr = z.string().nullable().optional();
const nonNegInt = z.number().int().nonnegative();

const ghRepoSchema = z.object({
  nameWithOwner: z.string(),
  isFork: z.boolean(),
  parent: z
    .object({ owner: z.object({ login: z.string() }), name: z.string() })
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
  headRefOid: optStr,
  headRefName: optStr,
  headRepositoryOwner: z.object({ id: optStr, login: optStr }).nullable().optional(),
});

const ghCompareSchema = z.object({
  merge_base_commit: z.object({ sha: z.string() }).optional(),
  total_commits: nonNegInt.optional(),
  commits: z
    .array(z.object({ sha: z.string(), commit: z.object({ message: z.string() }) }))
    .default([]),
  files: z
    .array(
      z.object({
        filename: z.string(),
        previous_filename: z.string().optional(),
        status: z.string(),
        additions: nonNegInt.default(0),
        deletions: nonNegInt.default(0),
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
        html_url: optStr,
      }),
    )
    .default([]),
});

const ghCommitStatusSchema = z.object({
  statuses: z
    .array(z.object({ context: z.string(), state: z.string(), target_url: optStr }))
    .default([]),
});

const PR_JSON_FIELDS =
  "number,title,url,state,isDraft,baseRefName,headRefOid,headRefName,headRepositoryOwner";

function assertSafe(ok: boolean, label: string, value: string): void {
  if (!ok) throw new Error(`invalid ${label} ${JSON.stringify(value)}`);
}

const assertRepo = (repo: string) => assertSafe(isSafeRepo(repo), "repository", repo);
const assertSha = (sha: string) => assertSafe(FULL_SHA_RE.test(sha), "commit sha", sha);
const assertRef = (ref: string) => assertSafe(isSafeRef(ref), "git ref", ref);

function normalizeFileStatus(raw: string): ShipFileStatus {
  const lower = raw.toLowerCase();
  if (lower === "added" || lower === "renamed" || lower === "copied") return lower;
  return lower === "removed" || lower === "deleted" ? "deleted" : "modified";
}

function toPullRequest(pr: z.infer<typeof ghPrSchema>): ShipPullRequest {
  if (!pr.url.startsWith("https://")) {
    throw new Error(`pull request #${pr.number} has non-HTTPS URL`);
  }
  const lower = pr.state.toLowerCase();
  const state: ShipPullRequest["state"] =
    lower === "merged" || lower === "closed" ? lower : pr.isDraft === true ? "draft" : "open";
  const headBranch = pr.headRefName?.trim() || null;
  const headOwner = pr.headRepositoryOwner?.login?.trim() || null;
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    state,
    baseBranch: pr.baseRefName,
    headSha: pr.headRefOid?.trim().toLowerCase() || null,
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

const runGhJson = async <S extends z.ZodType>(
  args: readonly string[],
  schema: S,
  signal: AbortSignal,
): Promise<z.output<S>> => schema.parse(JSON.parse(await runGh(args, signal)));

function parseCompareResponse(data: z.output<typeof ghCompareSchema>): CompareData {
  const mergeBaseRaw = data.merge_base_commit?.sha.toLowerCase() ?? null;
  const commits: ShipCommit[] = data.commits.map(({ sha, commit }) => ({
    sha: sha.toLowerCase(),
    subject: commit.message.split(/\r?\n/u, 1)[0] ?? "",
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
    mergeBase: mergeBaseRaw && FULL_SHA_RE.test(mergeBaseRaw) ? mergeBaseRaw : null,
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
  const api = <S extends z.ZodType>(repo: string, path: string, schema: S, signal: AbortSignal) => {
    assertRepo(repo);
    return runGhJson(["api", `repos/${repo}/${path}`], schema, signal);
  };
  return {
    async hasCommit(repo, head, signal) {
      assertSha(head);
      const { sha } = await api(repo, `commits/${head}`, z.object({ sha: z.string() }), signal);
      return sha.toLowerCase() === head;
    },
    async readRepoInfo(repo, signal) {
      assertRepo(repo);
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
      assertRepo(repo);
      return toPullRequest(
        await runGhJson(
          ["pr", "view", "-R", repo, "--json", PR_JSON_FIELDS, "--", String(prNumber)],
          ghPrSchema,
          signal,
        ),
      );
    },
    async findPullRequestForHead(repo, head, signal) {
      assertRepo(repo);
      assertSha(head);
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
      assertRef(baseRef);
      assertSha(head);
      const path = `compare/${encodeURIComponent(baseRef)}...${head}`;
      return parseCompareResponse(await api(repo, path, ghCompareSchema, signal));
    },
    async readChecks(repo, head, signal) {
      assertSha(head);
      const [runs, statuses] = await Promise.all([
        api(repo, `commits/${head}/check-runs?per_page=100`, ghCheckRunsSchema, signal),
        api(repo, `commits/${head}/status`, ghCommitStatusSchema, signal),
      ]);
      return summarizeChecks(runs.check_runs, statuses.statuses);
    },
    async readBranchHead(repo, branch, signal) {
      assertRepo(repo);
      assertRef(branch);
      try {
        const refPath = `repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`;
        const sha = (await runGh(["api", refPath, "--jq", ".object.sha"], signal))
          .trim()
          .toLowerCase();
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

/**
 * Reads the task's Implement branch and Review thread ids via `crew.ts` (`threads.list`), or from
 * `crew` when the caller already read it. Propagates errors.
 */
export async function readTaskCrewInfo(
  deps: Pick<CommandDeps, "bb" | "store" | "issues">,
  captainId: string,
  taskKey: string,
  crew?: readonly CrewThread[],
) {
  crew ??= await readCrew(deps, captainId);
  const onTask = (m: CrewThread, role: "implement" | "review") =>
    m.role === role && m.rows.some((row) => deps.store.taskRef(row.task) === taskKey);
  const anyImpl =
    crewOnTask(crew, deps.store.native ? { id: taskKey } : taskKey, "implement", {
      includeErrored: true,
    })[0] ?? crew.find((m) => onTask(m, "implement"));
  return {
    hasImplement: !!anyImpl,
    crewBranch: anyImpl?.thread.environmentBranchName ?? null,
    implementBaseBranch: anyImpl?.crewRole?.baseBranch ?? null,
    reviewThreadIds: new Set(crew.filter((m) => onTask(m, "review")).map((m) => m.thread.id)),
  };
}

/**
 * Review threads among `threadIds` that the live crew does not show: a Review
 * crew role on record, as a thread a Captain released keeps, or a "Captain
 * Review" attachment on the task. An unreadable attachment list adds none.
 */
async function offCrewReviewThreads(
  deps: Pick<CommandDeps, "store" | "tasks">,
  taskId: string,
  threadIds: readonly string[],
): Promise<Set<string>> {
  const review = new Set(threadIds.filter((id) => deps.store.crewRole(id)?.role === "review"));
  if (deps.store.native || review.size === threadIds.length) return review;
  for (const { threadId, presetName } of await deps.tasks.taskThreads(taskId).catch(() => [])) {
    if (threadIds.includes(threadId) && presetName && roleOfPreset(presetName) === "review") {
      review.add(threadId);
    }
  }
  return review;
}

/**
 * Which of the threads Tasks could not read a pull request for could own the
 * change. A Review thread never pushes the change, and an archived or deleted
 * thread can no longer report its pull request, so retrying never clears those;
 * the PR still reaches the ship path through another thread or the head lookup.
 * Any other thread, or one bb cannot read now, could own it and keeps the refusal.
 */
async function unreadOwners(
  deps: Pick<CommandDeps, "bb" | "store" | "tasks">,
  crew: readonly CrewThread[],
  task: Pick<TasksTask, "id" | "key">,
  threadIds: readonly string[],
  signal: AbortSignal,
): Promise<Blocker[]> {
  const detach = (id: string) => `bb tasks detach ${task.key} --thread ${id}`;
  const owned = (id: string, who: string): Blocker => ({
    reason: `pull request lookup unavailable for ${id}, ${who}`,
    fix: `wake ${id}'s host so Tasks can read its PR, then rerun verdict --ship; if ${id} no longer owns the change, detach it: ${detach(id)}`,
  });
  const crewById = new Map(crew.map((entry) => [entry.thread.id, entry]));
  const offCrew = threadIds.filter((id) => !crewById.has(id));
  const review =
    offCrew.length === 0 ? new Set<string>() : await offCrewReviewThreads(deps, task.id, offCrew);
  const owners = await Promise.all(
    threadIds.map(async (id): Promise<Blocker | null> => {
      const member = crewById.get(id);
      if (member) {
        if (member.role === "review") return null;
        return owned(
          id,
          `${task.key}'s ${member.role ? ROLE_SPECS[member.role].label : "crew"} thread`,
        );
      }
      if (review.has(id)) return null;
      try {
        const thread = await deps.bb.sdk.threads.get({ threadId: id, signal });
        if (thread.archivedAt !== null || (thread.deletedAt ?? null) !== null) return null;
        return owned(id, `a live thread outside the crew on ${task.key}`);
      } catch (error) {
        if (isNotFound(error)) return null;
        return {
          reason: `pull request lookup unavailable for ${id}, and bb could not read the thread (${(error as Error).message})`,
          fix: `bb could not read ${id}; if it can't own the change, detach it: ${detach(id)}`,
        };
      }
    }),
  );
  return owners.filter((owner) => owner !== null);
}

type ClassifiedShip = Extract<ShipClassification, { ok: true }>;
const isOpenPr = (pr: ShipPullRequest) => pr.state === "open" || pr.state === "draft";
/** A skipped review has no round callback to recheck the target after capture. */
export async function verifySkippedTip(
  provider: ShipDataProvider,
  target: ClassifiedShip,
  head: string,
) {
  const signal = AbortSignal.timeout(CAPTURE_DEADLINE_MS);
  const moved = () =>
    refuseWith("missing or moved ship head", "verify the current commit and target branch");
  if (target.path === "direct") {
    const live = await provider.readBranchHead(target.repo, target.crewBranch, signal);
    if (live?.toLowerCase() !== head) moved();
    return;
  }
  const pr = await provider.readPullRequest(target.repo, target.pr.number, signal);
  if (
    !pr ||
    !isOpenPr(pr) ||
    pr.number !== target.pr.number ||
    pr.headSha?.toLowerCase() !== head ||
    pr.baseBranch !== target.targetBranch ||
    parseRepoFromPrUrl(pr.url)?.repo.toLowerCase() !== target.repo.toLowerCase()
  )
    moved();
}

function refuseClassify(why: string, fix: string): never {
  refuseWith(`cannot classify ship path: ${why}`, fix);
}

async function orRefuse<T>(
  run: () => Promise<T>,
  reason: (msg: string) => string,
  fix: string,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    refuseWith(reason(errorMessage(error)), fix);
  }
}

const orClassify = <T>(run: () => Promise<T>, why: string, fix: string) =>
  orRefuse(run, (msg) => `cannot classify ship path: ${why} (${msg})`, fix);

async function refuseUnreadOwners(
  deps: Pick<CommandDeps, "bb" | "store" | "issues" | "tasks">,
  captainId: string,
  task: Pick<TasksTask, "id" | "key">,
  unavailableThreadIds: readonly string[],
  signal: AbortSignal,
  crew: CrewThread[],
): Promise<void> {
  if (deps.store.native) {
    const links = await orClassify(
      () => deps.tasks.taskThreads(task.id),
      "cannot verify task links",
      "retry when Tasks is reachable",
    );
    verifyNativeOwners(deps.store, captainId, task.id, links, unavailableThreadIds);
    return;
  }
  if (unavailableThreadIds.length === 0) return;
  const owners = await unreadOwners(deps, crew, task, unavailableThreadIds, signal);
  if (owners.length > 0) {
    throw new Refusal(
      owners.map(({ reason, fix }) => ({ reason: `cannot classify ship path: ${reason}`, fix })),
    );
  }
}

async function resolveAttachedOpenPrs(
  provider: ShipDataProvider,
  attachedPrs: readonly { url: string; number: number; title: string; state: string }[],
  prRepo: string,
  repoPath: string,
  taskKey: string,
  signal: AbortSignal,
): Promise<ShipPullRequest[]> {
  const openPrs: ShipPullRequest[] = [];
  for (const attached of attachedPrs) {
    const parsed = parseRepoFromPrUrl(attached.url);
    if (parsed === null)
      refuseClassify(
        `${taskKey} PR #${attached.number} has invalid or non-HTTPS URL ${JSON.stringify(attached.url)}`,
        `attach a valid https://github.com/${prRepo}/pull/<n> URL`,
      );
    if (parsed.repo.toLowerCase() !== prRepo.toLowerCase())
      refuseClassify(
        `${taskKey} PR #${attached.number} belongs to ${parsed.repo}, not ${prRepo}`,
        `detach the mismatched PR or fix Repo: in ${repoPath}`,
      );
    const normalized = attached.state.trim().toLowerCase();
    if (normalized === "merged" || normalized === "closed") continue;
    const livePr = await orClassify(
      () => provider.readPullRequest(prRepo, parsed.number, signal),
      `gh pr view #${parsed.number} on ${prRepo} failed`,
      `check gh auth and PR #${parsed.number} on ${prRepo}`,
    );
    if (livePr === null)
      refuseClassify(
        `PR #${parsed.number} was not found on ${prRepo}`,
        `check PR #${parsed.number} on ${prRepo}`,
      );
    if (isOpenPr(livePr)) openPrs.push(livePr);
  }
  return openPrs;
}

function shipBranches(
  task: TasksTask,
  head: string,
  round: ReturnType<ShipDeps["store"]["reviewRound"]>,
  crewInfo: Awaited<ReturnType<typeof readTaskCrewInfo>>,
  repoInfo: ShipRepoInfo,
) {
  const standalone =
    !crewInfo.hasImplement && round?.standaloneBaseline && round.currentSha === head ? round : null;
  return {
    fallbackTarget:
      parseBriefTargetBranch(task.description) ??
      round?.standaloneBaseline ??
      crewInfo.implementBaseBranch ??
      repoInfo.defaultBranch,
    crewBranch: crewInfo.crewBranch ?? standalone?.branch ?? null,
  };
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
  const { taskKey, repoInfo, prRepo, openPrs, crewBranch, reviewThreadIds } = input;
  const repoAllowsDirect = isDirectShipRepo(repoInfo);
  if (repoAllowsDirect && input.briefDirect && openPrs.length === 0) {
    if (input.fallbackTarget === null)
      refuseClassify(
        `direct ship for ${taskKey} has no target branch`,
        `add "Target branch: <branch>" to ${taskKey}'s brief`,
      );
    if (crewBranch === null)
      refuseClassify(
        `direct ship for ${taskKey} has no Implement crew branch`,
        `ensure ${taskKey}'s Implement thread is on a pushed branch and retry`,
      );
    return {
      ok: true,
      path: "direct",
      repo: repoInfo.nameWithOwner,
      targetBranch: input.fallbackTarget,
      pr: null,
      crewBranch,
      reviewThreadIds,
    };
  }
  if (openPrs.length === 0) {
    const why = repoInfo.isFork
      ? `${repoInfo.nameWithOwner} is a fork (ships by PR to ${prRepo}), and ${taskKey} has no open PR`
      : !repoAllowsDirect
        ? `${repoInfo.nameWithOwner} is not a direct-ship repo (ships by PR), and ${taskKey} has no open PR`
        : `${taskKey}'s brief Remote: line does not affirm "direct ship" (so it ships by PR), and ${taskKey} has no open PR`;
    refuseClassify(
      why,
      `open a PR on ${prRepo} and attach it to ${taskKey}${repoAllowsDirect ? ', or set "Remote: direct ship" in the brief' : " before running verdict --ship"}`,
    );
  }
  let chosen = openPrs[0]!;
  if (openPrs.length > 1) {
    const exact = openPrs.filter((pr) => pr.headSha?.toLowerCase() === input.head);
    if (exact.length !== 1)
      refuseClassify(
        `${taskKey} has ${openPrs.length} open PRs (${openPrs.map((pr) => `#${pr.number}`).join(", ")})`,
        "close or detach the extra PR so one open PR matches the reviewed head",
      );
    chosen = exact[0]!;
  }
  return {
    ok: true,
    path: "pr",
    repo: prRepo,
    targetBranch: chosen.baseBranch || input.fallbackTarget || "main",
    pr: chosen,
    crewBranch,
    reviewThreadIds,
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

function setLru<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
}

export type ShipService = ReturnType<typeof createShipService>;

async function shipPolicy(
  deps: ShipDeps,
  captain: Pick<Captain, "threadId">,
  task: TasksTask,
  signal: AbortSignal,
  bbProjectId?: string,
) {
  const owner = deps.registry.get(captain.threadId);
  if (!owner) return refuseClassify("missing Captain", "check bb captain repo list");
  const crew = await orClassify(
    () => readCrew(deps, captain.threadId, signal),
    "could not read crew threads for " + task.key,
    "retry once Tasks and bb threads are reachable",
  );
  let id = bbProjectId ?? deps.store.reviewRound(captain.threadId, task.id)?.bbProjectId;
  if (id == null) {
    const ids = new Set<string>();
    for (const row of deps.store.threadsOnIssue(task.id))
      if (row.captainId === captain.threadId && row.bbProjectId) ids.add(row.bbProjectId);
    for (const member of crewOnTask(crew, task, "implement")) ids.add(member.thread.projectId);
    if (ids.size > 1)
      return refuseClassify(
        "multiple checkout projects for " + task.key,
        "resolve conflicting attachments or dispatch Review",
      );
    id = [...ids][0];
  }
  const project =
    id == null
      ? findCaptainRepo(owner, task.key, task.projectId)
      : owner.repos.find((r) => r.bbProjectId === id);
  if (!project)
    return refuseClassify(
      "unregistered checkout project for " + task.key,
      "check bb captain repo list",
    );
  const storageRoot = await ensureStorageRoot(deps as CommandDeps).catch(() => null);
  const { driveFile: repoPath, body: policy } = repoPolicy(
    deps.drive,
    storageRoot ? join(storageRoot, captain.threadId) : null,
    project,
  );
  return { repoPath, policy, crew };
}
export function createShipService(provider: ShipDataProvider) {
  const reviewCache = new Map<string, { at: number; result: ShipReviewResult }>();
  const lastLiveChecks = new Map<string, LastLiveChecks>();
  const inFlightReview = new Map<string, Promise<ShipReviewResult>>();
  const reviewGeneration = new Map<string, number>();

  const generationOf = (askId: string) => reviewGeneration.get(askId) ?? 0;

  function pruneReviewCache(now: number): void {
    for (const [key, entry] of reviewCache)
      if (now - entry.at >= REVIEW_TTL_MS) reviewCache.delete(key);
    for (const map of [reviewCache, lastLiveChecks] as const)
      while (map.size > REVIEW_CACHE_MAX) map.delete(map.keys().next().value!);
  }

  function evictAsk(askId: string): void {
    reviewGeneration.set(askId, generationOf(askId) + 1);
    const prefix = `${askId}:`;
    for (const map of [reviewCache, lastLiveChecks, inFlightReview] as const)
      for (const key of map.keys()) if (key.startsWith(prefix)) map.delete(key);
  }

  async function classifyShipPath(
    deps: ShipDeps,
    captain: Pick<Captain, "threadId">,
    task: TasksTask,
    head: string,
    signal: AbortSignal,
    knownRepo?: ShipRepoInfo,
    bbProjectId?: string,
  ): Promise<ClassifiedShip> {
    const { repoPath, policy, crew } = await shipPolicy(deps, captain, task, signal, bbProjectId);
    const lines = parseRepoLinesFromDrive(policy);
    if (lines.length === 0)
      refuseClassify(
        `${repoPath} has no Repo: <owner>/<repo> line`,
        `write one "Repo: <owner>/<repo>" line to ${repoPath} in the Captain's Drive`,
      );
    if (lines.length > 1)
      refuseClassify(
        `${repoPath} has ${lines.length} Repo: lines`,
        `keep a single "Repo: <owner>/<repo>" line in ${repoPath}`,
      );
    const configuredRepo = lines[0]!;
    if (knownRepo && knownRepo.nameWithOwner.toLowerCase() !== configuredRepo.toLowerCase())
      refuseClassify("mismatched repo", "check Drive");
    const repoInfo =
      knownRepo ??
      (await orClassify(
        () => provider.readRepoInfo(configuredRepo, signal),
        `gh repo view ${configuredRepo} failed`,
        `check gh auth and "Repo: ${configuredRepo}" in ${repoPath}`,
      ));
    const prRepo =
      repoInfo.isFork && repoInfo.parent !== null ? repoInfo.parent : repoInfo.nameWithOwner;
    const prResult: TasksTaskPullRequests = await orClassify(
      () => deps.tasks.listTaskPullRequests(task.id),
      `could not read pull requests for ${task.key}`,
      "retry once Tasks is reachable",
    );
    await refuseUnreadOwners(
      deps,
      captain.threadId,
      task,
      prResult.unavailableThreadIds,
      signal,
      crew,
    );
    const openPrs = await resolveAttachedOpenPrs(
      provider,
      prResult.pullRequests,
      prRepo,
      repoPath,
      task.key,
      signal,
    );
    if (openPrs.length === 0) {
      const found = await orClassify(
        () => provider.findPullRequestForHead(prRepo, head, signal),
        `gh pr list on ${prRepo} failed`,
        `check gh auth and retry on ${prRepo}`,
      );
      if (found !== null && isOpenPr(found)) openPrs.push(found);
    }
    const crewInfo = await orClassify(
      () => readTaskCrewInfo(deps, captain.threadId, deps.store.taskRef(task), crew),
      `could not read crew threads for ${task.key}`,
      "retry once Tasks and bb threads are reachable",
    );
    const round = deps.store.reviewRound(captain.threadId, task.id, configuredRepo);
    const classified = pickDirectOrPrPath({
      taskKey: task.key,
      head,
      repoInfo,
      prRepo,
      briefDirect: briefRemoteSaysDirectShip(task.description),
      ...shipBranches(task, head, round, crewInfo, repoInfo),
      reviewThreadIds: crewInfo.reviewThreadIds,
      openPrs,
    });
    if (deps.store.native) {
      verifyNativePolicy(task.description, policy, configuredRepo, repoInfo, classified);
      await verifyReviewedHead(provider, configuredRepo, head, signal);
    }
    return classified;
  }

  async function detectInitialHeadMoved(
    classified: ClassifiedShip,
    head: string,
    signal: AbortSignal,
  ): Promise<ShipHeadMoved | null> {
    if (classified.path !== "direct") {
      const sha = classified.pr.headSha?.toLowerCase() ?? null;
      return sha !== null && sha !== head ? { currentHead: sha, source: "pr" } : null;
    }
    const remoteHead = await orRefuse(
      () => provider.readBranchHead(classified.repo, classified.crewBranch, signal),
      (msg) =>
        `cannot open ship ask: could not read branch ${classified.crewBranch} on ${classified.repo} (${msg})`,
      `push ${classified.crewBranch} to ${classified.repo} and retry`,
    );
    if (remoteHead === null)
      refuseWith(
        `cannot open ship ask: crew-branch-missing — branch ${classified.crewBranch} is not pushed to ${classified.repo}`,
        `push ${classified.crewBranch} at ${head} to ${classified.repo} before running verdict --ship`,
      );
    const lower = remoteHead.toLowerCase();
    return lower === head ? null : { currentHead: lower, source: "branch" };
  }

  async function captureSnapshot(
    deps: ShipDeps,
    input: {
      captainId: string;
      task: TasksTask;
      head: string;
      verdict: ShipVerdict;
      classified: ClassifiedShip;
    },
    signal: AbortSignal,
  ): Promise<ShipSummary> {
    const { task, head, verdict, classified } = input;
    const { path, repo, targetBranch, crewBranch, pr, reviewThreadIds } = classified;
    const headMoved = await detectInitialHeadMoved(classified, head, signal);
    const compare = await orRefuse(
      () => provider.readCompare(repo, targetBranch, head, signal),
      (msg) => `cannot capture ship snapshot for ${task.key} @${head}: ${msg}`,
      path === "direct"
        ? `push the reviewed head ${head} to ${repo} and retry`
        : `check that ${head} and ${targetBranch} exist on ${repo}`,
    );
    const persisted = deps.store.native
      ? undefined
      : deps.store.reviewRound(input.captainId, task.id)?.round;
    const [checksResult, comments] = await Promise.all([
      provider.readChecks(repo, head, signal).then(
        (checks) => ({ checks, capturedAt: deps.now() as number | null }),
        () => ({ checks: UNAVAILABLE_CHECKS, capturedAt: null }),
      ),
      deps.store.native || persisted !== undefined
        ? []
        : deps.tasks.listComments(task.id).catch(() => []),
    ]);
    const sourceControlKey = path === "pr" ? derivePrChangeKey({ repo, pr }) : null;
    const reviewRounds = deps.store.native
      ? nativeRounds(deps.store, input.captainId, task, verdict, head)
      : countReviewRounds(verdict, reviewThreadIds, comments, head, persisted);
    return {
      path,
      head,
      targetBranch,
      repo,
      crewBranch,
      pr,
      verdict,
      reviewRounds,
      note: null,
      ...compare,
      checks: checksResult.checks,
      checksCapturedAt: checksResult.capturedAt,
      checksStale: false,
      headMoved,
      unavailableReason: null,
      diffAvailable: true,
      ...(sourceControlKey === null ? {} : { sourceControlKey }),
      taskTitle: task.title,
      taskUrl: deps.store.native ? (task.url ?? null) : taskDetailUrl(task.key),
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
      return { summary: snapshot, liveHead: snapshot.headMoved === null ? "unknown" : "moved" };
    }
    const [liveRead, checks] = await Promise.all([
      readLiveHead(provider, snapshot, signal),
      provider.readChecks(snapshot.repo, snapshot.head, signal).catch(() => null),
    ]);
    const headMoved = liveRead.status === "moved" ? liveRead.moved : snapshot.headMoved;
    const liveHead: ShipLiveHeadState = headMoved !== null ? "moved" : liveRead.status;
    if (checks === null) {
      return {
        summary: withStaleChecks(snapshot, lastLiveChecks.get(cacheKey), headMoved),
        liveHead,
      };
    }
    setLru(lastLiveChecks, cacheKey, { checks, capturedAt: now });
    return {
      summary: { ...snapshot, headMoved, checks, checksCapturedAt: now, checksStale: false },
      liveHead,
    };
  }

  return {
    /** Evict any cached live review result for an ask (call on answer/supersede). */
    evict: evictAsk,
    provider,
    async verifyTarget(
      deps: ShipDeps,
      captain: Pick<Captain, "threadId">,
      task: TasksTask,
      head: string,
      knownRepo?: ShipRepoInfo,
      bbProjectId?: string,
    ) {
      const signal = AbortSignal.timeout(CAPTURE_DEADLINE_MS);
      return classifyShipPath(
        { ...deps, tasks: tasksFor(deps.tasks, captain.threadId) },
        captain,
        task,
        head,
        signal,
        knownRepo,
        bbProjectId,
      );
    },

    /** Classify the ship path AND capture the immutable snapshot before opening a ship ask. */
    async prepare(
      deps: ShipDeps,
      captain: Pick<Captain, "threadId">,
      input: {
        task: TasksTask;
        head: string;
        verdict: ShipVerdict;
        reason: string | null;
        classified?: ClassifiedShip;
        bbProjectId?: string;
      },
    ): Promise<ShipPrepared> {
      deps = { ...deps, tasks: tasksFor(deps.tasks, captain.threadId) };
      const signal = AbortSignal.timeout(CAPTURE_DEADLINE_MS);
      const head = input.head.toLowerCase();
      try {
        const classified =
          input.classified ??
          (await classifyShipPath(
            deps,
            captain,
            input.task,
            head,
            signal,
            undefined,
            input.bbProjectId,
          ));
        const detail = shipDetail(classified, input.verdict, head, input.reason);
        const summary = await captureSnapshot(
          deps,
          { ...input, captainId: captain.threadId, head, classified },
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
      if (cached !== undefined && now - cached.at < REVIEW_TTL_MS) return cached.result;
      const running = inFlightReview.get(cacheKey);
      if (running !== undefined) return running;

      const gen = generationOf(ask.id);
      const cacheResult = (result: ShipReviewResult) => {
        if (generationOf(ask.id) === gen) setLru(reviewCache, cacheKey, { at: deps.now(), result });
        return result;
      };
      const promise = (async (): Promise<ShipReviewResult> => {
        const stored = parseStoredShipSummary(ask.shipData, ask.head);
        if (stored === null) {
          return cacheResult({
            summary: null,
            unavailableReason: "ship snapshot unavailable for this ask",
          });
        }
        const { summary, liveHead } = await refreshFromSnapshot(
          cacheKey,
          stored,
          deps.now(),
          AbortSignal.timeout(LIVE_DEADLINE_MS),
        );
        return cacheResult({ summary, unavailableReason: summary.unavailableReason, liveHead });
      })()
        .catch((error: unknown): ShipReviewResult => {
          const fallback = parseStoredShipSummary(ask.shipData, ask.head);
          return {
            summary: fallback && withStaleChecks(fallback, lastLiveChecks.get(cacheKey)),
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
  const { repo } = snapshot;
  if (repo === null) return { status: "unknown" };
  const isPr = snapshot.path !== "direct" && snapshot.pr !== null;
  const isBranch =
    !isPr && snapshot.crewBranch !== null && snapshot.crewBranch !== snapshot.targetBranch;
  if (!isPr && !isBranch) return { status: "unknown" };
  const raw = isPr
    ? (await provider.readPullRequest(repo, snapshot.pr!.number, signal).catch(() => null))?.headSha
    : await provider.readBranchHead(repo, snapshot.crewBranch!, signal).catch(() => null);
  const currentHead = raw?.trim().toLowerCase() ?? "";
  if (currentHead === "") return { status: "unknown" };
  return currentHead === snapshot.head
    ? { status: "matched" }
    : { status: "moved", moved: { currentHead, source: isPr ? "pr" : "branch" } };
}

export function verifyNativeOwners(
  store: ShipDeps["store"],
  captainId: string,
  issue: string,
  links: readonly { threadId: string }[],
  unavailable: readonly string[],
) {
  const local = new Map(
    store
      .threadsOnIssue(issue)
      .filter((b) => b.captainId === captainId)
      .map((b) => [b.threadId, b]),
  );
  const linked = new Set(links.map((l) => l.threadId));
  const missing = new Set(unavailable);
  for (const id of new Set([...local.keys(), ...linked, ...missing])) {
    const binding = local.get(id),
      role = store.crewRole(id);
    if (
      !binding ||
      !role ||
      role.captainId !== captainId ||
      role.role !== binding.role ||
      (role.role !== "review" && (!linked.has(id) || missing.has(id)))
    ) {
      refuseClassify(
        "unresolved PR owner " + id,
        "reconcile local crew and task links before shipping",
      );
    }
  }
}

function remoteMatches(line: string, path: ClassifiedShip["path"]) {
  const remote = parseBriefRemoteLine(line);
  if (!remote) return false;
  if (briefRemoteSaysDirectShip(line)) return path === "direct";
  return path === "pr" && /^(?:yes|pr|pull request|open a (?:draft )?pr)\b/iu.test(remote);
}
export function verifyNativePolicy(
  brief: string | undefined,
  policy: string | null,
  repo: string,
  info: ShipRepoInfo,
  classified: ClassifiedShip,
) {
  const reject = (field: string) =>
    refuseClassify(
      field + " disagrees with trusted repository policy",
      "reconcile the brief, Drive and PR before shipping",
    );
  if (repo.toLowerCase() !== info.nameWithOwner.toLowerCase()) reject("Repo");
  if (
    parseRepoLinesFromDrive(brief ?? null).some((name) => name.toLowerCase() !== repo.toLowerCase())
  )
    reject("Repo");
  if (
    classified.pr &&
    parseRepoFromPrUrl(classified.pr.url)?.repo.toLowerCase() !== classified.repo.toLowerCase()
  )
    reject("PR repo");
  const base = classified.pr?.baseBranch || parseBriefTargetBranch(policy) || info.defaultBranch;
  if (!base || classified.targetBranch !== base) reject("Target branch");
  for (const line of [policy, brief].flatMap(outsideFences)) {
    if (/^\s*Target branch:/iu.test(line) && parseBriefTargetBranch(line) !== base)
      reject("Target branch");
    if (/^\s*Remote:/iu.test(line) && !remoteMatches(line, classified.path)) reject("Remote");
  }
}

export function nativeRounds(
  store: ShipDeps["store"],
  captainId: string,
  task: TasksTask,
  verdict: ShipVerdict,
  head: string,
) {
  const persisted = store.reviewRound(captainId, task.id);
  if (persisted) return persisted.round;
  if (verdict === "skipped") return 0;
  if (!task.organizationId || !task.teamId)
    refuseClassify("missing issue scope", "refresh the issue");
  const rows = store
    .evidence(task.organizationId, task.teamId, task.id)
    .filter((e) => e.captainId === captainId);
  const finals = rows.filter(
    (e) => e.kind === "report" && e.role === "review" && e.firstLine.startsWith("Final:"),
  );
  const decisions = rows.filter(
    (e) =>
      e.kind === "verdict" &&
      e.field === "review" &&
      (e.value === "findings" || e.value === "passed"),
  );
  // prepare runs before applyVerdict. A previous local pass can also still await its comment.
  const pending = new Set([head.toLowerCase()]);
  for (const v of store.verdictsOf([task.id]).get(task.id) ?? []) {
    if (v.field === "review" && v.value === "passed" && v.head) pending.add(v.head.toLowerCase());
  }
  for (const e of decisions)
    if (e.value === "passed" && e.head) pending.delete(e.head.toLowerCase());
  return Math.max(finals.length, decisions.length + pending.size) || null;
}

export async function verifyReviewedHead(
  provider: Pick<ShipDataProvider, "hasCommit">,
  configuredRepo: string,
  head: string,
  signal: AbortSignal,
) {
  if (
    !provider.hasCommit ||
    !(await orClassify(
      () => provider.hasCommit!(configuredRepo, head, signal),
      "cannot verify reviewed head",
      "check the trusted repository",
    ))
  )
    refuseClassify("missing reviewed head in " + configuredRepo, "push the reviewed commit first");
}
