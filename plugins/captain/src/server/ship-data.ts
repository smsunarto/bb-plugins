/**
 * Ship-ask review data: classifies PR vs direct ship path and captures a single
 * immutable snapshot pinned to the ask's recorded 40-hex `head` and `mergeBase`.
 *
 * `review()` and `diff()` read only that stored snapshot (backfilling once for
 * legacy rows opened before `ship_data` existed). Live refresh checks only the
 * current PR/branch tip (`headMoved`) and CI checks, never re-deriving commits,
 * files, repo, or target branch from changing task state.
 */
import { parsePullRequestUrl } from "@bb-plugins/review-request/pull-request-url";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  buildShipLinks,
  derivePrChangeKey,
  FULL_SHA_RE,
  isSafeRepo,
  shipSummarySchema,
  type ShipCheckItem,
  type ShipChecks,
  type ShipCommit,
  type ShipDiffResult,
  type ShipFile,
  type ShipFilePatch,
  type ShipFileStatus,
  type ShipHeadMoved,
  type ShipPullRequest,
  type ShipReviewResult,
  type ShipSummary,
} from "../contract/ship.ts";
import { activeTasksTag } from "../contract/rpc.ts";
import { isNotFound } from "./audience.ts";
import { ensureStorageRoot, type CommandDeps } from "./commands/deps.ts";
import { crewOnTask, readCrew, taskPrefix, type CrewThread } from "./crew.ts";
import type { Blocker } from "./output.ts";
import type { Captain } from "./registry.ts";
import { ROLE_SPECS, roleOfPreset, type ShipVerdict } from "./roles.ts";
import { visibleMessageSeq, type Ask } from "./store.ts";
import type { TrackerTask, TrackerTaskPullRequests } from "./tracker.ts";

const execFileAsync = promisify(execFile);

/** Bounded deadline for live GitHub reads behind the banner. */
const LIVE_DEADLINE_MS = 10_000;
/** Bounded deadline for classification & snapshot capture inside `verdict --ship`. */
const CAPTURE_DEADLINE_MS = 10_000;
/** How long a live review read stays fresh in memory before re-checking CI/head-moved. */
const REVIEW_TTL_MS = 15_000;
/** Max cached review entries kept in memory. */
const REVIEW_CACHE_MAX = 64;
/** Max cumulative patch bytes returned by a whole-diff `shipDiff` call. */
export const DIFF_BUDGET_BYTES = 512 * 1024;
/** Max cumulative patch bytes retained across all entries in the in-memory diff cache. */
export const PATCH_CACHE_MAX_BYTES = 4 * 1024 * 1024;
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
  /** Patches keyed by file path when the source returned them alongside the file list. */
  patches: ReadonlyMap<string, string>;
};

export type ShipClassification =
  | {
      ok: true;
      path: "pr";
      repo: string;
      targetBranch: string;
      pr: ShipPullRequest;
      crewBranch: string | null;
      reviewThreadIds: ReadonlySet<string>;
    }
  | {
      ok: true;
      path: "direct";
      repo: string;
      targetBranch: string;
      pr: null;
      crewBranch: string;
      reviewThreadIds: ReadonlySet<string>;
    }
  | {
      ok: false;
      blockers: Blocker[];
    };

export type ShipPrepared =
  | {
      ok: true;
      classified: Extract<ShipClassification, { ok: true }>;
      detail: string;
      summary: ShipSummary;
    }
  | {
      ok: false;
      blockers: Blocker[];
    };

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
  readFilePatch(
    repo: string,
    baseRef: string,
    head: string,
    path: string,
    signal: AbortSignal,
  ): Promise<string | null>;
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
  if (info.isFork) return false;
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

/** Matches the canonical single `Repo: <owner>/<repo>` line in `repos/<KEY>.md`. */
export function parseRepoFromDrive(markdown: string | null): string | null {
  const matches = parseRepoLinesFromDrive(markdown);
  return matches.length === 1 ? (matches[0] ?? null) : null;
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

/** Extracts the `Remote:` line from a task brief. */
export function parseBriefRemoteLine(description: string | null | undefined): string | null {
  return parseBriefFieldLine(description, "Remote");
}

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
  const remoteLine = parseBriefRemoteLine(description);
  if (remoteLine === null) return false;
  const trimmed = remoteLine.trim();
  if (!DIRECT_SHIP_LINE_RE.test(trimmed)) return false;
  return !DIRECT_SHIP_TAIL_NEGATION_RE.test(trimmed);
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

/** Extracts `PR #123` from a detail string for legacy ship asks without stored `ship_data`. */
export function parsePrNumberFromText(text: string): number | null {
  const match = /\bPR\s+#(\d+)\b/iu.exec(text);
  if (!match?.[1]) return null;
  const number = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/** Extracts a target branch from legacy ship detail text. */
export function parseTargetBranchFromText(text: string): string | null {
  const match =
    /\b(?:ships?\s+directly\s+to|direct[- ]ship(?:s|ping)?\s+to|(?:ships?|merges?)\s+(?:PR\s+#\d+\s+)?into|fast[- ]forwards?\s+)\s*`?([A-Za-z0-9._/-]+)`?/iu.exec(
      text,
    );
  const raw = match?.[1]?.replace(/[.,;:!?)]+$/u, "") ?? "";
  return raw !== "" && isSafeRef(raw) ? raw : null;
}

/** Strips Captain's generic ship-ask boilerplate so only custom notes / skip reasons remain. */
export function extractShipNote(detail: string, verdict: ShipVerdict | null): string | null {
  let text = detail.trim();
  if (text === "") return null;
  text = text.replace(/^Review\s+(?:passed|skipped)\s+at\s+[0-9a-f]{40}\.\s*/iu, "");
  text = text.replace(/\s*(?:Ship|Merge) lets the Captain ship it at that head[^]*$/iu, "");
  text = text.replace(/\s*Hold keeps it open\.?\s*$/iu, "");
  if (verdict !== "skipped") {
    text = text.replace(
      /^(?:(?:Ships?|Merges?)\s+PR\s+#\d+\s+into\s+[^\s.]+(?:\s*\([^)]*\))?\.?\s*|Ships?\s+directly\s+to\s+[^\s.,]+(?:,\s*no\s+PR)?\.?\s*|Direct[- ]ship\s+to\s+[^\s.]+\.?\s*)/iu,
      "",
    );
  }
  const cleaned = text.trim();
  return cleaned === "" ? null : cleaned;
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
  if (verdict === "passed" && passedHeadPrefix !== null && !hasPassedForHead) {
    verdictComments += 1;
  }
  const rounds = Math.max(finalComments, verdictComments);
  return rounds > 0 ? rounds : null;
}

/** Splits a multi-file `git diff` / GitHub `.diff` response into per-path patches. */
export function splitUnifiedDiffByPath(raw: string): Map<string, string> {
  const result = new Map<string, string>();
  if (raw.trim() === "") return result;
  const chunks = raw.split(/^diff --git /mu);
  for (const chunk of chunks) {
    if (chunk.trim() === "") continue;
    const full = `diff --git ${chunk}`;
    const firstLine = chunk.split(/\r?\n/u, 1)[0] ?? "";
    const path = extractDiffPath(full, firstLine);
    if (path !== null) result.set(path, full.trimEnd());
  }
  return result;
}

function extractDiffPath(full: string, firstLine: string): string | null {
  const plusLine = /^\+\+\+ b\/(.+)$/mu.exec(full)?.[1];
  if (plusLine !== undefined) return unquoteGitPath(plusLine);
  const minusLine = /^--- a\/(.+)$/mu.exec(full)?.[1];
  if (minusLine !== undefined) return unquoteGitPath(minusLine);
  const header = /^a\/(.+?) b\/(.+)$/u.exec(firstLine);
  return header?.[2] ? unquoteGitPath(header[2]) : null;
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/gu, '"').replace(/\\\\/gu, "\\");
  }
  return trimmed;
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
  if (!url) return null;
  return url.startsWith("https://") ? url : null;
}

export function summarizeChecks(
  checkRuns: readonly RawCheckRun[],
  commitStatuses: readonly RawCommitStatus[],
): ShipChecks {
  const items: ShipCheckItem[] = [];
  for (const run of checkRuns) {
    items.push({
      name: run.name,
      state: classifyCheckRun(run.status, run.conclusion),
      url: toHttpsOrNull(run.html_url),
    });
  }
  for (const status of commitStatuses) {
    items.push({
      name: status.context,
      state: classifyCommitStatus(status.state),
      url: toHttpsOrNull(status.target_url),
    });
  }
  if (items.length === 0) return EMPTY_CHECKS;
  let passed = 0;
  let pending = 0;
  let failed = 0;
  for (const item of items) {
    if (item.state === "passed") passed += 1;
    else if (item.state === "pending") pending += 1;
    else if (item.state === "failed") failed += 1;
  }
  const status = failed > 0 ? "failed" : pending > 0 ? "pending" : "passed";
  return { status, passed, pending, failed, total: items.length, items };
}

function classifyCheckRun(status: string, conclusion: string | null): ShipCheckItem["state"] {
  if (status !== "completed") return "pending";
  switch (conclusion) {
    case "success":
      return "passed";
    case "neutral":
    case "skipped":
      return "neutral";
    default:
      return "failed";
  }
}

function classifyCommitStatus(state: string): ShipCheckItem["state"] {
  if (state === "success") return "passed";
  if (state === "pending") return "pending";
  return "failed";
}

export const UNAVAILABLE_CHECKS: ShipChecks = {
  status: "unavailable",
  passed: 0,
  pending: 0,
  failed: 0,
  total: 0,
  items: [],
};

export const EMPTY_CHECKS: ShipChecks = {
  status: "none",
  passed: 0,
  pending: 0,
  failed: 0,
  total: 0,
  items: [],
};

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

/** The fields of a stored snapshot that `buildSourceControlLink` reads. */
const shipLinkSourceSchema = shipSummarySchema.pick({
  path: true,
  head: true,
  targetBranch: true,
  pr: true,
  repo: true,
  sourceControlKey: true,
});
export type ShipLinkSource = z.infer<typeof shipLinkSourceSchema>;

/**
 * Parse only the link fields of a stored `asks.ship_data` snapshot at
 * `expectedHead` (lowercase full sha); null when absent, invalid, or for
 * another head. Cheaper than `parseStoredShipSummary` for a read that needs
 * only where the change is reviewed.
 */
export function parseStoredShipLinkSource(
  raw: string | null,
  expectedHead: string,
): ShipLinkSource | null {
  if (raw === null) return null;
  try {
    const stored = JSON.parse(raw) as Record<string, unknown> | null;
    if (stored === null || typeof stored !== "object") return null;
    const parsed = shipLinkSourceSchema.safeParse({
      path: stored.path,
      head: stored.head,
      targetBranch: stored.targetBranch,
      pr: stored.pr,
      repo: stored.repo,
      sourceControlKey: stored.sourceControlKey,
    });
    return parsed.success && parsed.data.head === expectedHead ? parsed.data : null;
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
  defaultBranchRef: z
    .object({
      name: z.string(),
    })
    .nullable()
    .optional(),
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
    .object({
      id: z.string().nullable().optional(),
      login: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
});

const ghCompareSchema = z.object({
  merge_base_commit: z.object({ sha: z.string() }).optional(),
  total_commits: z.number().int().nonnegative().optional(),
  commits: z
    .array(
      z.object({
        sha: z.string(),
        commit: z.object({ message: z.string() }),
      }),
    )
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

function assertSafeRepo(repo: string): void {
  if (!isSafeRepo(repo)) throw new Error(`invalid repository ${JSON.stringify(repo)}`);
}

function assertSafeRef(ref: string): void {
  if (!isSafeRef(ref)) throw new Error(`invalid git ref ${JSON.stringify(ref)}`);
}

function assertSafeHead(head: string): void {
  if (!FULL_SHA_RE.test(head)) throw new Error(`invalid commit sha ${JSON.stringify(head)}`);
}

function toPrState(state: string, isDraft?: boolean): ShipPullRequest["state"] {
  const lower = state.toLowerCase();
  if (lower === "merged") return "merged";
  if (lower === "closed") return "closed";
  return isDraft === true ? "draft" : "open";
}

function normalizeFileStatus(raw: string): ShipFileStatus {
  switch (raw.toLowerCase()) {
    case "added":
      return "added";
    case "removed":
    case "deleted":
      return "deleted";
    case "renamed":
      return "renamed";
    case "copied":
      return "copied";
    default:
      return "modified";
  }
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

function parseCompareResponse(raw: string): CompareData {
  const data = ghCompareSchema.parse(JSON.parse(raw));
  const mergeBaseRaw = data.merge_base_commit?.sha.toLowerCase() ?? null;
  const mergeBase = mergeBaseRaw !== null && FULL_SHA_RE.test(mergeBaseRaw) ? mergeBaseRaw : null;
  const commits: ShipCommit[] = data.commits.map((commit) => ({
    sha: commit.sha.toLowerCase(),
    subject: commit.commit.message.split(/\r?\n/u, 1)[0] ?? "",
  }));
  const patches = new Map<string, string>();
  let totalAdditions = 0;
  let totalDeletions = 0;
  const files: ShipFile[] = data.files.map((file) => {
    totalAdditions += file.additions;
    totalDeletions += file.deletions;
    const status = normalizeFileStatus(file.status);
    const binary =
      file.patch === undefined &&
      file.additions === 0 &&
      file.deletions === 0 &&
      status !== "renamed";
    if (file.patch !== undefined) patches.set(file.filename, file.patch);
    return {
      path: file.filename,
      previousPath: file.previous_filename ?? null,
      status,
      additions: file.additions,
      deletions: file.deletions,
      binary,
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
    patches,
  };
}

/** Returns only an open PR whose `headRefOid` matches `head` exactly (never falls back to `list[0]`). */
export function parseExactHeadPullRequest(raw: string, head: string): ShipPullRequest | null {
  const list = z.array(ghPrSchema).parse(JSON.parse(raw));
  const exact = list.find((pr) => pr.headRefOid?.toLowerCase() === head.toLowerCase());
  return exact === undefined ? null : toPullRequest(exact);
}

export function createShipDataProvider(): ShipDataProvider {
  return {
    async readRepoInfo(repo, signal) {
      assertSafeRepo(repo);
      const raw = await runGh(
        ["repo", "view", "--json", "nameWithOwner,isFork,parent,defaultBranchRef", "--", repo],
        signal,
      );
      const info = ghRepoSchema.parse(JSON.parse(raw));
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
      assertSafeRepo(repo);
      const raw = await runGh(
        [
          "pr",
          "view",
          "-R",
          repo,
          "--json",
          "number,title,url,state,isDraft,baseRefName,headRefOid,headRefName,headRepositoryOwner",
          "--",
          String(prNumber),
        ],
        signal,
      );
      return toPullRequest(ghPrSchema.parse(JSON.parse(raw)));
    },
    async findPullRequestForHead(repo, head, signal) {
      assertSafeRepo(repo);
      assertSafeHead(head);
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
          "number,title,url,state,isDraft,baseRefName,headRefOid,headRefName,headRepositoryOwner",
        ],
        signal,
      );
      return parseExactHeadPullRequest(raw, head);
    },
    async readCompare(repo, baseRef, head, signal) {
      assertSafeRepo(repo);
      assertSafeRef(baseRef);
      assertSafeHead(head);
      const raw = await runGh(
        ["api", `repos/${repo}/compare/${encodeURIComponent(baseRef)}...${head}`],
        signal,
      );
      return parseCompareResponse(raw);
    },
    async readFilePatch(repo, baseRef, head, path, signal) {
      assertSafeRepo(repo);
      assertSafeRef(baseRef);
      assertSafeHead(head);
      const raw = await runGh(
        [
          "api",
          "-H",
          "Accept: application/vnd.github.v3.diff",
          `repos/${repo}/compare/${encodeURIComponent(baseRef)}...${head}`,
        ],
        signal,
      );
      return splitUnifiedDiffByPath(raw).get(path) ?? null;
    },
    async readChecks(repo, head, signal) {
      assertSafeRepo(repo);
      assertSafeHead(head);
      const [runsRaw, statusRaw] = await Promise.all([
        runGh(["api", `repos/${repo}/commits/${head}/check-runs?per_page=100`], signal),
        runGh(["api", `repos/${repo}/commits/${head}/status`], signal),
      ]);
      const runs = ghCheckRunsSchema.parse(JSON.parse(runsRaw)).check_runs;
      const statuses = ghCommitStatusSchema.parse(JSON.parse(statusRaw)).statuses;
      return summarizeChecks(runs, statuses);
    },
    async readBranchHead(repo, branch, signal) {
      assertSafeRepo(repo);
      assertSafeRef(branch);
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
        const message = (error as Error).message;
        if (/\b404\b|Not Found/iu.test(message)) return null;
        throw error;
      }
    },
  };
}

// ── Byte-bounded LRU cache for `shipDiff` patches ──────────────────────

type CachedPatches = {
  files: ShipFile[];
  patches: ReadonlyMap<string, string>;
  bytes: number;
};

function createByteBoundedPatchCache(maxBytes: number) {
  const entries = new Map<string, CachedPatches>();
  let totalBytes = 0;

  function measureBytes(patches: ReadonlyMap<string, string>): number {
    let bytes = 0;
    for (const [path, patch] of patches) {
      bytes += Buffer.byteLength(path, "utf8") + Buffer.byteLength(patch, "utf8");
    }
    return bytes;
  }

  function remove(key: string): void {
    const existing = entries.get(key);
    if (existing === undefined) return;
    entries.delete(key);
    totalBytes = Math.max(0, totalBytes - existing.bytes);
  }

  return {
    get(key: string): CachedPatches | undefined {
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      entries.delete(key);
      entries.set(key, entry);
      return entry;
    },
    set(key: string, files: ShipFile[], patches: ReadonlyMap<string, string>): CachedPatches {
      remove(key);
      const bytes = measureBytes(patches);
      const entry: CachedPatches = { files, patches, bytes };
      if (bytes > maxBytes) return entry;
      entries.set(key, entry);
      totalBytes += bytes;
      while (totalBytes > maxBytes && entries.size > 1) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        remove(oldest);
      }
      return entry;
    },
    get totalBytes(): number {
      return totalBytes;
    },
  };
}

// ── Crew & Drive helpers shared by classify / legacy backfill ──────────

type ShipDeps = Pick<
  CommandDeps,
  "bb" | "drive" | "registry" | "store" | "tracker" | "issues" | "tasks" | "now"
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

/** A task thread whose pull request Tasks could not read, and that could own the change. */
type UnreadOwner = { threadId: string; reason: string; fix: string };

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
  const review = new Set(
    threadIds.filter((threadId) => deps.store.crewRole(threadId)?.role === "review"),
  );
  if (review.size === threadIds.length) return review;
  const attached = await deps.tasks.taskThreads(taskId).catch(() => []);
  for (const { threadId, presetName } of attached) {
    if (threadIds.includes(threadId) && presetName !== undefined) {
      if (roleOfPreset(presetName) === "review") review.add(threadId);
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
  task: Pick<TrackerTask, "id" | "key">,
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

/**
 * Refuse when Tasks could not read the pull request of a thread that could own
 * the change. Reads the crew only when Tasks missed a thread, and hands it back
 * so the caller's crew read reuses it.
 */
async function refuseUnreadOwners(
  deps: Pick<CommandDeps, "bb" | "store" | "issues" | "tasks">,
  captainId: string,
  task: Pick<TrackerTask, "id" | "key">,
  unavailableThreadIds: readonly string[],
  signal: AbortSignal,
): Promise<
  { ok: true; crew: CrewThread[] | undefined } | Extract<ShipClassification, { ok: false }>
> {
  if (unavailableThreadIds.length === 0) return { ok: true, crew: undefined };
  let crew: CrewThread[];
  try {
    crew = await readCrew(deps, captainId, signal);
  } catch (error) {
    return failBlockers(
      `cannot classify ship path: could not read crew threads for ${task.key} (${(error as Error).message})`,
      "retry once Tasks and bb threads are reachable",
    );
  }
  const owners = await unreadOwners(deps, crew, task, unavailableThreadIds, signal);
  if (owners.length === 0) return { ok: true, crew };
  return {
    ok: false,
    blockers: owners.map(({ reason, fix }) => ({
      reason: `cannot classify ship path: ${reason}`,
      fix,
    })),
  };
}

function buildShipDetail(
  classified: Extract<ShipClassification, { ok: true }>,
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

function failBlockers(reason: string, fix: string): Extract<ShipClassification, { ok: false }> {
  return { ok: false, blockers: [{ reason, fix }] };
}

async function resolveAttachedOpenPrs(
  provider: ShipDataProvider,
  attachedPrs: readonly { url: string; number: number; title: string; state: string }[],
  prRepo: string,
  taskKey: string,
  signal: AbortSignal,
): Promise<{ ok: true; openPrs: ShipPullRequest[] } | Extract<ShipClassification, { ok: false }>> {
  const openPrs: ShipPullRequest[] = [];
  for (const attached of attachedPrs) {
    const parsed = parseRepoFromPrUrl(attached.url);
    if (parsed === null) {
      return failBlockers(
        `cannot classify ship path: ${taskKey} PR #${attached.number} has invalid or non-HTTPS URL ${JSON.stringify(attached.url)}`,
        `attach a valid https://github.com/${prRepo}/pull/<n> URL`,
      );
    }
    if (parsed.repo.toLowerCase() !== prRepo.toLowerCase()) {
      return failBlockers(
        `cannot classify ship path: ${taskKey} PR #${attached.number} belongs to ${parsed.repo}, not ${prRepo}`,
        `detach the mismatched PR or fix Repo: in repos/${taskPrefix(taskKey)}.md`,
      );
    }
    const normalized = attached.state.trim().toLowerCase();
    if (normalized === "merged" || normalized === "closed") continue;
    let livePr: ShipPullRequest | null;
    try {
      livePr = await provider.readPullRequest(prRepo, parsed.number, signal);
    } catch (error) {
      return failBlockers(
        `cannot classify ship path: gh pr view #${parsed.number} on ${prRepo} failed (${(error as Error).message})`,
        `check gh auth and PR #${parsed.number} on ${prRepo}`,
      );
    }
    if (livePr === null) {
      return failBlockers(
        `cannot classify ship path: PR #${parsed.number} was not found on ${prRepo}`,
        `check PR #${parsed.number} on ${prRepo}`,
      );
    }
    if (livePr.state === "open" || livePr.state === "draft") {
      openPrs.push(livePr);
    }
  }
  return { ok: true, openPrs };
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
}): ShipClassification {
  const repoAllowsDirect = isDirectShipRepo(input.repoInfo);
  if (repoAllowsDirect && input.briefDirect && input.openPrs.length === 0) {
    if (input.fallbackTarget === null) {
      return failBlockers(
        `cannot classify ship path: direct ship for ${input.taskKey} has no target branch`,
        `add "Target branch: <branch>" to ${input.taskKey}'s brief`,
      );
    }
    if (input.crewBranch === null) {
      return failBlockers(
        `cannot classify ship path: direct ship for ${input.taskKey} has no Implement crew branch`,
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
    return failBlockers(`cannot classify ship path: ${why}`, fix);
  }
  let chosen = input.openPrs[0]!;
  if (input.openPrs.length > 1) {
    const exact = input.openPrs.filter((pr) => pr.headSha?.toLowerCase() === input.head);
    if (exact.length !== 1) {
      return failBlockers(
        `cannot classify ship path: ${input.taskKey} has ${input.openPrs.length} open PRs (${input.openPrs.map((pr) => `#${pr.number}`).join(", ")})`,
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

// ── Service: classify, capture, live review, and on-demand diff ────────

export type ShipService = ReturnType<typeof createShipService>;

export function createShipService(provider: ShipDataProvider) {
  const patchCache = createByteBoundedPatchCache(PATCH_CACHE_MAX_BYTES);
  const reviewCache = new Map<string, { at: number; result: ShipReviewResult }>();
  const lastLiveChecks = new Map<string, { checks: ShipChecks; capturedAt: number | null }>();
  const inFlightReview = new Map<string, Promise<ShipReviewResult>>();
  const reviewGeneration = new Map<string, number>();

  function generationOf(askId: string): number {
    return reviewGeneration.get(askId) ?? 0;
  }

  function pruneReviewCache(now: number): void {
    for (const [key, entry] of reviewCache) {
      if (now - entry.at >= REVIEW_TTL_MS) reviewCache.delete(key);
    }
    while (reviewCache.size > REVIEW_CACHE_MAX) {
      const oldest = reviewCache.keys().next().value;
      if (oldest === undefined) break;
      reviewCache.delete(oldest);
    }
    while (lastLiveChecks.size > REVIEW_CACHE_MAX) {
      const oldest = lastLiveChecks.keys().next().value;
      if (oldest === undefined) break;
      lastLiveChecks.delete(oldest);
    }
  }

  function evictAsk(askId: string): void {
    reviewGeneration.set(askId, generationOf(askId) + 1);
    const prefix = `${askId}:`;
    for (const key of reviewCache.keys()) {
      if (key.startsWith(prefix)) reviewCache.delete(key);
    }
    for (const key of lastLiveChecks.keys()) {
      if (key.startsWith(prefix)) lastLiveChecks.delete(key);
    }
    for (const key of inFlightReview.keys()) {
      if (key.startsWith(prefix)) inFlightReview.delete(key);
    }
  }

  async function classifyShipPath(
    deps: ShipDeps,
    captain: Pick<Captain, "threadId">,
    input: { task: TrackerTask; head: string },
    signal: AbortSignal,
  ): Promise<ShipClassification> {
    const head = input.head.toLowerCase();
    const { repoPath, lines } = await readDriveRepoLines(deps, captain.threadId, input.task.key);
    if (lines.length === 0) {
      return failBlockers(
        `cannot classify ship path: ${repoPath} has no Repo: <owner>/<repo> line`,
        `write one "Repo: <owner>/<repo>" line to ${repoPath} in the Captain's Drive`,
      );
    }
    if (lines.length > 1) {
      return failBlockers(
        `cannot classify ship path: ${repoPath} has ${lines.length} Repo: lines`,
        `keep a single "Repo: <owner>/<repo>" line in ${repoPath}`,
      );
    }
    const configuredRepo = lines[0]!;
    let repoInfo: ShipRepoInfo;
    try {
      repoInfo = await provider.readRepoInfo(configuredRepo, signal);
    } catch (error) {
      return failBlockers(
        `cannot classify ship path: gh repo view ${configuredRepo} failed (${(error as Error).message})`,
        `check gh auth and "Repo: ${configuredRepo}" in ${repoPath}`,
      );
    }
    const prRepo =
      repoInfo.isFork && repoInfo.parent !== null ? repoInfo.parent : repoInfo.nameWithOwner;

    let prResult: TrackerTaskPullRequests;
    try {
      prResult = await deps.tracker.listTaskPullRequests(input.task.id);
    } catch (error) {
      return failBlockers(
        `cannot classify ship path: could not read pull requests for ${input.task.key} (${(error as Error).message})`,
        "retry once Tasks is reachable",
      );
    }
    const unread = await refuseUnreadOwners(
      deps,
      captain.threadId,
      input.task,
      prResult.unavailableThreadIds,
      signal,
    );
    if (!unread.ok) return unread;
    const { crew } = unread;
    const attached = await resolveAttachedOpenPrs(
      provider,
      prResult.pullRequests,
      prRepo,
      input.task.key,
      signal,
    );
    if (!attached.ok) return attached;

    const openPrs = [...attached.openPrs];
    if (openPrs.length === 0) {
      let found: ShipPullRequest | null;
      try {
        found = await provider.findPullRequestForHead(prRepo, head, signal);
      } catch (error) {
        return failBlockers(
          `cannot classify ship path: gh pr list on ${prRepo} failed (${(error as Error).message})`,
          `check gh auth and retry on ${prRepo}`,
        );
      }
      if (found !== null && (found.state === "open" || found.state === "draft")) {
        openPrs.push(found);
      }
    }

    let crewInfo: Awaited<ReturnType<typeof readTaskCrewInfo>>;
    try {
      crewInfo = await readTaskCrewInfo(deps, captain.threadId, input.task.key, crew);
    } catch (error) {
      return failBlockers(
        `cannot classify ship path: could not read crew threads for ${input.task.key} (${(error as Error).message})`,
        "retry once Tasks and bb threads are reachable",
      );
    }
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
  ): Promise<
    { ok: true; headMoved: ShipHeadMoved | null } | Extract<ShipClassification, { ok: false }>
  > {
    let remoteHead: string | null;
    try {
      remoteHead = await provider.readBranchHead(repo, crewBranch, signal);
    } catch (error) {
      return failBlockers(
        `cannot open ship ask: could not read branch ${crewBranch} on ${repo} (${(error as Error).message})`,
        `push ${crewBranch} to ${repo} and retry`,
      );
    }
    if (remoteHead === null) {
      return failBlockers(
        `cannot open ship ask: crew-branch-missing — branch ${crewBranch} is not pushed to ${repo}`,
        `push ${crewBranch} at ${head} to ${repo} before running verdict --ship`,
      );
    }
    const headMoved: ShipHeadMoved | null =
      remoteHead.toLowerCase() === head
        ? null
        : { currentHead: remoteHead.toLowerCase(), source: "branch" };
    return { ok: true, headMoved };
  }

  async function captureSnapshot(
    deps: ShipDeps,
    input: {
      task: TrackerTask;
      head: string;
      verdict: ShipVerdict;
      classified: Extract<ShipClassification, { ok: true }>;
    },
    signal: AbortSignal,
  ): Promise<{ ok: true; summary: ShipSummary } | Extract<ShipClassification, { ok: false }>> {
    const head = input.head.toLowerCase();
    const { classified } = input;
    let headMoved: ShipHeadMoved | null = null;
    if (classified.path === "direct") {
      const pushed = await verifyDirectBranchPushed(
        classified.repo,
        classified.crewBranch,
        head,
        signal,
      );
      if (!pushed.ok) return pushed;
      headMoved = pushed.headMoved;
    } else if (classified.pr.headSha !== null && classified.pr.headSha.toLowerCase() !== head) {
      headMoved = { currentHead: classified.pr.headSha.toLowerCase(), source: "pr" };
    }

    let compare: CompareData;
    try {
      compare = await provider.readCompare(classified.repo, classified.targetBranch, head, signal);
    } catch (error) {
      const hint =
        classified.path === "direct"
          ? `push the reviewed head ${head} to ${classified.repo} and retry`
          : `check that ${head} and ${classified.targetBranch} exist on ${classified.repo}`;
      return failBlockers(
        `cannot capture ship snapshot for ${input.task.key} @${head}: ${(error as Error).message}`,
        hint,
      );
    }

    const [checksResult, comments] = await Promise.all([
      provider.readChecks(classified.repo, head, signal).then(
        (checks) => ({ checks, capturedAt: deps.now() as number | null }),
        () => ({ checks: UNAVAILABLE_CHECKS, capturedAt: null }),
      ),
      deps.tracker.listComments(input.task.id).catch(() => []),
    ]);
    const sourceControlKey =
      classified.path === "pr"
        ? derivePrChangeKey({
            repo: classified.repo,
            pr: classified.pr,
          })
        : null;

    return {
      ok: true,
      summary: {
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
      },
    };
  }

  async function resolveLegacyTarget(
    repo: string,
    ask: Ask,
    signal: AbortSignal,
  ): Promise<{ pr: ShipPullRequest | null; targetBranch: string } | null> {
    const isDirect = ask.shipPath === "direct";
    const prNumber = isDirect ? null : parsePrNumberFromText(ask.detail);
    if (!isDirect && prNumber !== null) {
      try {
        const pr = await provider.readPullRequest(repo, prNumber, signal);
        return pr === null ? null : { pr, targetBranch: pr.baseBranch };
      } catch {
        return null;
      }
    }
    const targetBranch = parseTargetBranchFromText(ask.detail);
    return targetBranch === null ? null : { pr: null, targetBranch };
  }

  /** One-time backfill for legacy ship rows opened before `ship_data` existed. Stores nothing on transient failures or unknown target branch. */
  async function backfillLegacySnapshot(
    deps: ShipDeps,
    captain: Pick<Captain, "threadId">,
    ask: Ask,
    signal: AbortSignal,
  ): Promise<ShipSummary | null> {
    if (ask.head === null || !FULL_SHA_RE.test(ask.head) || ask.taskKey === null) return null;
    const head = ask.head.toLowerCase();
    const { lines } = await readDriveRepoLines(deps, captain.threadId, ask.taskKey);
    const repo = lines.length === 1 ? (lines[0] ?? null) : null;
    if (repo === null) return null;

    const resolved = await resolveLegacyTarget(repo, ask, signal);
    if (resolved === null) return null;

    const crewInfo = await readTaskCrewInfo(deps, captain.threadId, ask.taskKey).catch(() => null);
    if (crewInfo === null || (ask.shipPath === "direct" && crewInfo.crewBranch === null)) {
      return null;
    }

    const compare = await provider
      .readCompare(repo, resolved.targetBranch, head, signal)
      .catch(() => null);
    if (compare === null) return null;
    const checks = await provider.readChecks(repo, head, signal).catch(() => UNAVAILABLE_CHECKS);
    const sourceControlKey =
      resolved.pr !== null ? derivePrChangeKey({ repo, pr: resolved.pr }) : null;
    const summary: ShipSummary = {
      path: ask.shipPath ?? (resolved.pr !== null ? "pr" : null),
      head,
      mergeBase: compare.mergeBase,
      targetBranch: resolved.targetBranch,
      repo,
      crewBranch: crewInfo.crewBranch,
      pr: resolved.pr,
      verdict: ask.verdict,
      reviewRounds: null,
      note: null,
      commits: compare.commits,
      commitsTruncated: compare.commitsTruncated,
      files: compare.files,
      filesTruncated: compare.filesTruncated,
      totalAdditions: compare.totalAdditions,
      totalDeletions: compare.totalDeletions,
      checks,
      checksCapturedAt: checks.status === "unavailable" ? null : deps.now(),
      checksStale: false,
      headMoved: null,
      unavailableReason: null,
      diffAvailable: true,
      ...(sourceControlKey === null ? {} : { sourceControlKey }),
    };
    // The banner's waiting-on-ship row reads its link from this snapshot.
    if (deps.store.setAskShipData(ask.id, JSON.stringify(summary))) {
      deps.bb.rpc.experimental_invalidate([activeTasksTag(captain.threadId)]);
    }
    return summary;
  }

  /** Refreshes ONLY live head-moved status and CI checks against the immutable snapshot. */
  async function refreshFromSnapshot(
    cacheKey: string,
    snapshot: ShipSummary,
    now: number,
    signal: AbortSignal,
  ): Promise<ShipSummary> {
    if (snapshot.repo === null) return snapshot;
    const [headMoved, checksUpdate] = await Promise.all([
      readLiveHeadMoved(provider, snapshot, signal),
      provider.readChecks(snapshot.repo, snapshot.head, signal).then(
        (checks) => ({ ok: true as const, checks }),
        () => ({ ok: false as const }),
      ),
    ]);
    if (checksUpdate.ok) {
      lastLiveChecks.set(cacheKey, { checks: checksUpdate.checks, capturedAt: now });
      return {
        ...snapshot,
        headMoved: headMoved ?? snapshot.headMoved,
        checks: checksUpdate.checks,
        checksCapturedAt: now,
        checksStale: false,
      };
    }
    const previous = lastLiveChecks.get(cacheKey);
    const fallbackChecks = previous?.checks ?? snapshot.checks;
    const fallbackCapturedAt =
      previous !== undefined ? previous.capturedAt : snapshot.checksCapturedAt;
    const checksStale = fallbackChecks.status !== "unavailable";
    return {
      ...snapshot,
      headMoved: headMoved ?? snapshot.headMoved,
      checks: fallbackChecks,
      checksCapturedAt: fallbackCapturedAt,
      checksStale,
    };
  }

  async function loadDiffPatches(
    snapshot: ShipSummary,
    signal: AbortSignal,
  ): Promise<{ ok: true; cached: CachedPatches } | { ok: false; reason: string }> {
    if (snapshot.repo === null) {
      return { ok: false, reason: "diff source unavailable: snapshot has no repository" };
    }
    const baseRef = snapshot.mergeBase ?? snapshot.targetBranch;
    const key = `${snapshot.repo}\0${baseRef}\0${snapshot.head}`;
    const existing = patchCache.get(key);
    if (existing !== undefined) return { ok: true, cached: existing };
    try {
      const compare = await provider.readCompare(snapshot.repo, baseRef, snapshot.head, signal);
      const cached = patchCache.set(key, snapshot.files, compare.patches);
      return { ok: true, cached };
    } catch (error) {
      return { ok: false, reason: (error as Error).message };
    }
  }

  return {
    /** Evict any cached live review result for an ask (call on answer/supersede). */
    evict: evictAsk,

    /** Classify the ship path AND capture the immutable snapshot before opening a ship ask. */
    async prepare(
      deps: ShipDeps,
      captain: Pick<Captain, "threadId">,
      input: {
        task: TrackerTask;
        head: string;
        verdict: ShipVerdict;
        reason: string | null;
      },
    ): Promise<ShipPrepared> {
      const signal = AbortSignal.timeout(CAPTURE_DEADLINE_MS);
      const classified = await classifyShipPath(
        deps,
        captain,
        { task: input.task, head: input.head },
        signal,
      );
      if (!classified.ok) return classified;
      const detail = buildShipDetail(
        classified,
        input.head.toLowerCase(),
        input.verdict,
        input.reason,
      );
      const captured = await captureSnapshot(
        deps,
        {
          task: input.task,
          head: input.head,
          verdict: input.verdict,
          classified,
        },
        signal,
      );
      if (!captured.ok) return captured;
      return { ok: true, classified, detail, summary: captured.summary };
    },

    /** Live review read for one ship ask: reads snapshot only, refreshes head-moved & checks. */
    async review(
      deps: ShipDeps,
      captain: Pick<Captain, "threadId"> & { homeProjectId?: string | null },
      ask: Ask,
    ): Promise<ShipReviewResult> {
      if (ask.kind !== "ship") {
        return { summary: null, unavailableReason: "not a ship ask" };
      }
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

      const captainProjectId =
        captain.homeProjectId ?? deps.store.captain(captain.threadId)?.homeProjectId ?? null;
      const linksFor = (summary: ShipSummary | null) => {
        const current = deps.store.ask(ask.id) ?? ask;
        return buildShipLinks({
          captainId: current.captainId,
          captainProjectId,
          messageSeq: visibleMessageSeq(current.messageSeq),
          taskKey: current.taskKey,
          summary,
        });
      };

      const gen = generationOf(ask.id);
      const promise = (async (): Promise<ShipReviewResult> => {
        const signal = AbortSignal.timeout(LIVE_DEADLINE_MS);
        const stored =
          parseStoredShipSummary(ask.shipData, ask.head) ??
          (await backfillLegacySnapshot(deps, captain, ask, signal));
        if (stored === null) {
          const unavailable: ShipReviewResult = {
            summary: null,
            unavailableReason: "ship snapshot unavailable for this ask",
            links: linksFor(null),
          };
          if (generationOf(ask.id) === gen) {
            reviewCache.set(cacheKey, { at: deps.now(), result: unavailable });
          }
          return unavailable;
        }
        const summary = await refreshFromSnapshot(cacheKey, stored, deps.now(), signal);
        const result: ShipReviewResult = {
          summary,
          unavailableReason: summary.unavailableReason,
          links: linksFor(summary),
        };
        if (generationOf(ask.id) === gen) {
          reviewCache.set(cacheKey, { at: deps.now(), result });
        }
        return result;
      })()
        .catch((error: unknown): ShipReviewResult => {
          const fallback = parseStoredShipSummary(ask.shipData, ask.head);
          const previous = lastLiveChecks.get(cacheKey);
          const staleSummary =
            fallback === null
              ? null
              : {
                  ...fallback,
                  checks: previous?.checks ?? fallback.checks,
                  checksCapturedAt:
                    previous !== undefined ? previous.capturedAt : fallback.checksCapturedAt,
                  checksStale: (previous?.checks ?? fallback.checks).status !== "unavailable",
                };
          return {
            summary: staleSummary,
            unavailableReason: (error as Error).message,
            links: linksFor(staleSummary),
          };
        })
        .finally(() => {
          if (inFlightReview.get(cacheKey) === promise) {
            inFlightReview.delete(cacheKey);
          }
        });
      inFlightReview.set(cacheKey, promise);
      return promise;
    },

    /** Unified file patch(es) for one ship ask, pinned to `snapshot.mergeBase..snapshot.head`. */
    async diff(
      deps: ShipDeps,
      captain: Pick<Captain, "threadId">,
      ask: Ask,
      path: string | null,
    ): Promise<ShipDiffResult> {
      if (ask.kind !== "ship" || ask.head === null || !FULL_SHA_RE.test(ask.head)) {
        return {
          head: ask.head,
          files: [],
          truncated: false,
          unavailableReason: "ship ask has no recorded full head SHA",
        };
      }
      const head = ask.head.toLowerCase();
      const now = deps.now();
      pruneReviewCache(now);
      const cacheKey = `${ask.id}:${head}`;
      const cached = reviewCache.get(cacheKey);
      const signal = AbortSignal.timeout(LIVE_DEADLINE_MS);
      let snapshot = parseStoredShipSummary(ask.shipData, head);
      if (snapshot === null) {
        if (cached !== undefined && now - cached.at < REVIEW_TTL_MS) {
          snapshot = cached.result.summary;
        } else {
          snapshot = await backfillLegacySnapshot(deps, captain, ask, signal);
          if (snapshot === null) {
            reviewCache.set(cacheKey, {
              at: deps.now(),
              result: {
                summary: null,
                unavailableReason: "ship snapshot unavailable for this ask",
              },
            });
          }
        }
      }
      if (snapshot === null) {
        return {
          head,
          files: [],
          truncated: false,
          unavailableReason: "ship snapshot unavailable for this ask",
        };
      }
      const loaded = await loadDiffPatches(snapshot, signal);
      if (!loaded.ok) {
        return { head, files: [], truncated: false, unavailableReason: loaded.reason };
      }
      return buildDiffResult({
        provider,
        snapshot,
        cached: loaded.cached,
        path,
        signal,
      });
    },

    /** Exposed for unit tests verifying byte-bounded patch cache eviction. */
    get patchCacheBytes(): number {
      return patchCache.totalBytes;
    },
  };
}

async function readLiveHeadMoved(
  provider: ShipDataProvider,
  snapshot: ShipSummary,
  signal: AbortSignal,
): Promise<ShipHeadMoved | null> {
  if (snapshot.repo === null) return null;
  if (snapshot.path !== "direct" && snapshot.pr !== null) {
    const livePr = await provider
      .readPullRequest(snapshot.repo, snapshot.pr.number, signal)
      .catch(() => null);
    if (livePr?.headSha != null && livePr.headSha.toLowerCase() !== snapshot.head) {
      return { currentHead: livePr.headSha.toLowerCase(), source: "pr" };
    }
    return null;
  }
  if (snapshot.crewBranch !== null && snapshot.crewBranch !== snapshot.targetBranch) {
    const branchHead = await provider
      .readBranchHead(snapshot.repo, snapshot.crewBranch, signal)
      .catch(() => null);
    if (branchHead !== null && branchHead.toLowerCase() !== snapshot.head) {
      return { currentHead: branchHead.toLowerCase(), source: "branch" };
    }
  }
  return null;
}

async function buildSingleFileDiff(input: {
  provider: ShipDataProvider;
  snapshot: ShipSummary;
  cached: CachedPatches;
  path: string;
  baseRef: string;
  signal: AbortSignal;
}): Promise<ShipDiffResult> {
  const { provider, snapshot, cached, path, baseRef, signal } = input;
  const meta = snapshot.files.find((file) => file.path === path);
  if (meta === undefined) {
    return {
      head: snapshot.head,
      files: [],
      truncated: false,
      unavailableReason: `file ${path} is not in this ask's snapshot`,
    };
  }
  let patch = cached.patches.get(path) ?? null;
  if (patch === null && !meta.binary && snapshot.repo !== null) {
    patch = await provider
      .readFilePatch(snapshot.repo, baseRef, snapshot.head, path, signal)
      .catch(() => null);
  }
  const unavailableReason =
    patch === null && !meta.binary ? "patch unavailable for this file" : null;
  return {
    head: snapshot.head,
    files: [{ ...meta, patch, truncated: false, unavailableReason }],
    truncated: false,
    unavailableReason: null,
  };
}

function buildCombinedDiff(snapshot: ShipSummary, cached: CachedPatches): ShipDiffResult {
  let budget = 0;
  let truncated = false;
  const files: ShipFilePatch[] = [];
  for (const file of snapshot.files) {
    const rawPatch = cached.patches.get(file.path) ?? null;
    if (rawPatch === null || file.binary) {
      files.push({
        ...file,
        patch: null,
        truncated: false,
        unavailableReason: file.binary ? null : "patch omitted by compare; open file to load",
      });
      continue;
    }
    const bytes = Buffer.byteLength(rawPatch, "utf8");
    if (budget + bytes > DIFF_BUDGET_BYTES && files.length > 0) {
      truncated = true;
      files.push({
        ...file,
        patch: null,
        truncated: true,
        unavailableReason: "omitted from combined diff (size limit); open file to load",
      });
      continue;
    }
    budget += bytes;
    files.push({ ...file, patch: rawPatch, truncated: false, unavailableReason: null });
  }
  return { head: snapshot.head, files, truncated, unavailableReason: null };
}

async function buildDiffResult(input: {
  provider: ShipDataProvider;
  snapshot: ShipSummary;
  cached: CachedPatches;
  path: string | null;
  signal: AbortSignal;
}): Promise<ShipDiffResult> {
  const { provider, snapshot, cached, path, signal } = input;
  if (path !== null) {
    const baseRef = snapshot.mergeBase ?? snapshot.targetBranch;
    return buildSingleFileDiff({ provider, snapshot, cached, path, baseRef, signal });
  }
  return buildCombinedDiff(snapshot, cached);
}
