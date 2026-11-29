/**
 * Ship-ask review data: captures and refreshes what a ship ask will land,
 * always pinned to the ask's exact recorded 40-hex `head`.
 *
 * Every commit list, file list, check rollup, and file diff is queried for
 * `head` (never for a mutable branch or PR tip). When the PR or crew branch
 * has moved past `head`, we report `headMoved` while still showing the
 * recorded `head`'s files (from the immutable compare or captured snapshot)
 * and never showing the newer head's diff.
 */
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  FULL_SHA_RE,
  shipSummarySchema,
  type ShipCheckItem,
  type ShipChecks,
  type ShipCommit,
  type ShipDiffResult,
  type ShipFile,
  type ShipFilePatch,
  type ShipFileStatus,
  type ShipHeadMoved,
  type ShipPath,
  type ShipPullRequest,
  type ShipReviewResult,
  type ShipSummary,
} from "../contract/ship.ts";
import { ensureStorageRoot, type CommandDeps } from "./commands/deps.ts";
import { taskPrefix } from "./crew.ts";
import type { Blocker } from "./output.ts";
import type { Captain } from "./registry.ts";
import { roleOfPreset, type ShipVerdict } from "./roles.ts";
import type { Ask } from "./store.ts";
import type { TasksTask } from "./tasks-client.ts";

const execFileAsync = promisify(execFile);

/** Bounded deadline for live GitHub/git reads behind the banner. */
const LIVE_DEADLINE_MS = 10_000;
/** Bounded deadline for best-effort snapshot capture inside `verdict --ship`. */
const CAPTURE_DEADLINE_MS = 8_000;
/** How long a live review read stays fresh in memory before re-checking CI/head-moved. */
const REVIEW_TTL_MS = 15_000;
/** Max cumulative patch bytes returned by a whole-diff `shipDiff` call. */
export const DIFF_BUDGET_BYTES = 512 * 1024;
/** Max cached compare patch maps kept in memory. */
const PATCH_CACHE_MAX = 32;
const GH_MAX_BUFFER = 16 * 1024 * 1024;

const SAFE_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u;
const SAFE_REF_RE = /^[A-Za-z0-9._/-]{1,200}$/u;

export type CompareData = {
  commits: ShipCommit[];
  commitsTruncated: boolean;
  files: ShipFile[];
  filesTruncated: boolean;
  totalAdditions: number;
  totalDeletions: number;
  /** Patches keyed by file path when the source returned them alongside the file list. */
  patches: ReadonlyMap<string, string>;
};

export type ShipRepoInfo = {
  nameWithOwner: string;
  isFork: boolean;
  /** Parent `<owner>/<name>` when `isFork` is true, else null. */
  parent: string | null;
  defaultBranch: string | null;
};

export type ShipClassification =
  | {
      ok: true;
      path: "pr";
      repo: string;
      targetBranch: string;
      pr: ShipPullRequest;
    }
  | {
      ok: true;
      path: "direct";
      repo: string;
      targetBranch: string;
      pr: null;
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
  readDefaultBranch(repo: string, signal: AbortSignal): Promise<string | null>;
  readCompare(
    repo: string,
    targetBranch: string,
    head: string,
    signal: AbortSignal,
  ): Promise<CompareData>;
  readFilePatch(
    repo: string,
    targetBranch: string,
    head: string,
    path: string,
    signal: AbortSignal,
  ): Promise<string | null>;
  readChecks(repo: string, head: string, signal: AbortSignal): Promise<ShipChecks>;
  readBranchHead(repo: string, branch: string, signal: AbortSignal): Promise<string | null>;
  /**
   * Optional local-git fallback for repos with no GitHub remote (or tests using
   * a local git checkout): reads `<target>...<head>` and current branch head.
   */
  readLocalCompare?(
    cwd: string,
    targetBranch: string,
    head: string,
    signal: AbortSignal,
  ): Promise<CompareData>;
  readLocalBranchHead?(cwd: string, branch: string, signal: AbortSignal): Promise<string | null>;
};

// ── Pure parsers (exported for direct unit testing) ────────────────────

export function parseRepoFromPrUrl(url: string): { repo: string; number: number } | null {
  const match =
    /^https?:\/\/github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/pull\/(\d+)(?:[/?#]|$)/iu.exec(
      url.trim(),
    );
  if (!match?.[1] || !match[2]) return null;
  const number = Number.parseInt(match[2], 10);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  return { repo: match[1], number };
}

/** Direct-ship repo rules mirroring `skills/captain-ship/SKILL.md`. */
const DIRECT_SHIP_OWNERS = new Set(["smsunarto"]);
const DIRECT_SHIP_REPOS = new Set(["argus-labs/game-studio"]);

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
    const match = /^Repo:\s*([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\s*$/iu.exec(line.trim());
    if (match?.[1]) matches.push(match[1]);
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

/** Whether the brief's `Remote:` line (never prose elsewhere) says `direct ship`. */
export function briefRemoteSaysDirectShip(description: string | null | undefined): boolean {
  const remoteLine = parseBriefRemoteLine(description);
  return remoteLine !== null && /\bdirect[- ]ship\b/iu.test(remoteLine);
}

/** Extracts the branch token from a `Target branch: <name>` line in a task brief. */
export function parseBriefTargetBranch(description: string | null | undefined): string | null {
  const line = parseBriefFieldLine(description, "Target branch");
  if (line === null) return null;
  const firstToken = line
    .split(/\s+/u, 1)[0]
    ?.replace(/^`+|`+$/gu, "")
    .replace(/[.,;:!?)]+$/u, "");
  if (!firstToken || firstToken.includes("..") || !SAFE_REF_RE.test(firstToken)) return null;
  return firstToken;
}

/** Extracts `PR #123` from a detail string for legacy ship asks without stored `ship_path`. */
export function parsePrNumberFromText(text: string): number | null {
  const match = /\bPR\s+#(\d+)\b/iu.exec(text);
  if (!match?.[1]) return null;
  const number = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/** Extracts a target branch from phrases like `Ships directly to main` or `Ships PR #285 into main`. */
export function parseTargetBranchFromText(text: string): string | null {
  const match =
    /\b(?:ships?\s+directly\s+to|direct[- ]ship(?:s|ping)?\s+to|(?:ships?|merges?)\s+(?:PR\s+#\d+\s+)?into|fast[- ]forwards?\s+)\s*`?([A-Za-z0-9._/-]+)`?/iu.exec(
      text,
    );
  const raw = match?.[1]?.replace(/[.,;:!?)]+$/u, "") ?? "";
  if (raw === "" || raw.includes("..") || !SAFE_REF_RE.test(raw)) return null;
  return raw;
}

export function isExplicitDirectShip(text: string): boolean {
  return (
    (/\bships?\s+directly\s+to\b/iu.test(text) || /\bdirect[- ]ship\b/iu.test(text)) &&
    !/\bPR\s+#\d+\b/iu.test(text)
  );
}

/**
 * Strips Captain's generic ship-ask boilerplate (`Review passed at <sha>.`,
 * `Ships PR #...`, `Ships directly to ...`, `Ship lets the Captain ship...`,
 * `Hold keeps it open.`) so only meaningful notes (such as a `review skipped`
 * reason) remain.
 */
export function extractShipNote(detail: string, verdict: ShipVerdict | null): string | null {
  let text = detail.trim();
  if (text === "") return null;
  text = text.replace(/^Review\s+(?:passed|skipped)\s+at\s+[0-9a-f]{40}\.\s*/iu, "");
  text = text.replace(/\s*(?:Ship|Merge) lets the Captain ship it at that head[^]*$/iu, "");
  text = text.replace(/\s*Hold keeps it open\.?\s*$/iu, "");
  // Drop redundant path sentence when the structured header already states it.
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
 * Counts completed review rounds on a task from its Review crew threads'
 * `Final:` comments. `review skipped` always has 0 rounds.
 */
export function countReviewRounds(
  verdict: ShipVerdict | null,
  taskThreads: readonly { threadId: string; presetName?: string }[],
  comments: readonly { body: string; kind: string; threadId: string | null }[],
  crewRole: (threadId: string) => { role: string } | null,
): number | null {
  if (verdict === "skipped") return 0;
  const reviewThreads = new Set<string>();
  for (const thread of taskThreads) {
    const stored = crewRole(thread.threadId);
    const role = stored?.role ?? (thread.presetName ? roleOfPreset(thread.presetName) : null);
    if (role === "review") reviewThreads.add(thread.threadId);
  }
  if (reviewThreads.size === 0) return null;
  let rounds = 0;
  for (const comment of comments) {
    if (comment.threadId === null || !reviewThreads.has(comment.threadId)) continue;
    const firstLine = comment.body.split(/\r?\n/u, 1)[0]?.trim() ?? "";
    if (/^final:/iu.test(firstLine)) rounds += 1;
  }
  return rounds > 0 ? rounds : null;
}

export function normalizeFileStatus(raw: string): ShipFileStatus {
  switch (raw.toLowerCase()) {
    case "added":
    case "a":
      return "added";
    case "removed":
    case "deleted":
    case "d":
      return "deleted";
    case "renamed":
    case "r":
      return "renamed";
    case "copied":
    case "c":
      return "copied";
    default:
      return "modified";
  }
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

/**
 * Rolls up GitHub check runs and commit statuses for one exact commit SHA into
 * a single status (`passed`, `pending`, `failed`, or `none`) plus item details.
 */
export function summarizeChecks(
  checkRuns: readonly RawCheckRun[],
  commitStatuses: readonly RawCommitStatus[],
): ShipChecks {
  // Keep the latest entry per check name (GitHub check-runs can hold retries).
  const byName = new Map<string, ShipCheckItem>();
  for (const run of checkRuns) {
    const state = classifyCheckRun(run.status, run.conclusion);
    byName.set(run.name, { name: run.name, state, url: run.html_url ?? null });
  }
  for (const status of commitStatuses) {
    const state = classifyCommitStatus(status.state);
    if (!byName.has(status.context)) {
      byName.set(status.context, {
        name: status.context,
        state,
        url: status.target_url ?? null,
      });
    }
  }
  const items = [...byName.values()];
  let passed = 0;
  let pending = 0;
  let failed = 0;
  for (const item of items) {
    if (item.state === "passed" || item.state === "neutral") passed += 1;
    else if (item.state === "pending") pending += 1;
    else failed += 1;
  }
  const total = items.length;
  const status: ShipChecks["status"] =
    total === 0 ? "none" : failed > 0 ? "failed" : pending > 0 ? "pending" : "passed";
  return { status, passed, pending, failed, total, items };
}

function classifyCheckRun(status: string, conclusion: string | null): ShipCheckItem["state"] {
  if (status.toLowerCase() !== "completed") return "pending";
  switch ((conclusion ?? "").toLowerCase()) {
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
  switch (state.toLowerCase()) {
    case "success":
      return "passed";
    case "pending":
      return "pending";
    default:
      return "failed";
  }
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

// ── GitHub + local git provider ────────────────────────────────────────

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
});

const ghCompareSchema = z.object({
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
        previous_filename: z.string().nullable().optional(),
        status: z.string(),
        additions: z.number().int().nonnegative(),
        deletions: z.number().int().nonnegative(),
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
  if (!SAFE_REPO_RE.test(repo)) throw new Error(`invalid repository ${JSON.stringify(repo)}`);
}

function assertSafeHead(head: string): void {
  if (!FULL_SHA_RE.test(head)) throw new Error(`invalid commit sha ${JSON.stringify(head)}`);
}

function assertSafeRef(ref: string): void {
  if (!SAFE_REF_RE.test(ref) || ref.includes("..")) {
    throw new Error(`invalid ref ${JSON.stringify(ref)}`);
  }
}

async function runGh(args: string[], signal: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync("gh", args, {
    encoding: "utf8",
    maxBuffer: GH_MAX_BUFFER,
    signal,
  });
  return stdout;
}

async function runGit(cwd: string, args: string[], signal: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync("git", ["--no-replace-objects", ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: GH_MAX_BUFFER,
    signal,
  });
  return stdout;
}

function toPrState(state: string, isDraft?: boolean): ShipPullRequest["state"] {
  const upper = state.toUpperCase();
  if (upper === "MERGED") return "merged";
  if (upper === "CLOSED") return "closed";
  return isDraft === true ? "draft" : "open";
}

/** Splits a multi-file unified diff output (`git diff` / GitHub `.diff`) into per-file patches keyed by path. */
export function splitUnifiedDiffByPath(rawDiff: string): Map<string, string> {
  const patches = new Map<string, string>();
  if (rawDiff.trim() === "") return patches;
  const sections = rawDiff.split(/^(?=diff --git )/mu);
  for (const section of sections) {
    if (!section.startsWith("diff --git ")) continue;
    const plusMatch = /^\+\+\+ b\/(.+)$/mu.exec(section);
    const minusMatch = /^--- a\/(.+)$/mu.exec(section);
    const headerMatch = /^diff --git a\/(.+?) b\/(.+)$/mu.exec(section);
    const path = plusMatch?.[1] ?? headerMatch?.[2] ?? minusMatch?.[1];
    if (path) patches.set(path, section.trimEnd());
  }
  return patches;
}

/** Parse `git diff --numstat -z` and `--name-status -z` + `git log` for a local git checkout. */
export async function readLocalGitCompare(
  cwd: string,
  targetBranch: string,
  head: string,
  signal: AbortSignal,
): Promise<CompareData> {
  assertSafeRef(targetBranch);
  assertSafeHead(head);
  const range = `${targetBranch}...${head}`;
  const [logOut, numstatOut, nameStatusOut, diffOut] = await Promise.all([
    runGit(cwd, ["log", "--reverse", "--format=%H%x1f%s", `${targetBranch}..${head}`], signal),
    runGit(cwd, ["diff", "--numstat", "-M", range], signal),
    runGit(cwd, ["diff", "--name-status", "-M", range], signal),
    runGit(cwd, ["diff", "-M", range], signal),
  ]);
  const commits: ShipCommit[] = logOut
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const [sha = "", subject = ""] = line.split("\x1f");
      return { sha: sha.toLowerCase(), subject };
    })
    .filter((commit) => commit.sha !== "");

  const statusMap = new Map<string, { status: ShipFileStatus; previousPath: string | null }>();
  for (const line of nameStatusOut.split(/\r?\n/u)) {
    if (line.trim() === "") continue;
    const parts = line.split("\t");
    const code = parts[0] ?? "M";
    const letter = code[0] ?? "M";
    if ((letter === "R" || letter === "C") && parts[1] && parts[2]) {
      statusMap.set(parts[2], {
        status: normalizeFileStatus(letter),
        previousPath: parts[1],
      });
    } else if (parts[1]) {
      statusMap.set(parts[1], { status: normalizeFileStatus(letter), previousPath: null });
    }
  }

  const files: ShipFile[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const line of numstatOut.split(/\r?\n/u)) {
    if (line.trim() === "") continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [addRaw = "0", delRaw = "0"] = parts;
    const rawPath = parts.slice(2).join("\t");
    // Handle `old => new` rename format in numstat if present.
    const path = normalizeNumstatPath(rawPath);
    const binary = addRaw === "-" || delRaw === "-";
    const additions = binary ? 0 : Number.parseInt(addRaw, 10) || 0;
    const deletions = binary ? 0 : Number.parseInt(delRaw, 10) || 0;
    const meta = statusMap.get(path) ?? { status: "modified" as const, previousPath: null };
    files.push({
      path,
      previousPath: meta.previousPath,
      status: meta.status,
      additions,
      deletions,
      binary,
    });
    totalAdditions += additions;
    totalDeletions += deletions;
  }

  const patches = splitUnifiedDiffByPath(diffOut);
  return {
    commits,
    commitsTruncated: false,
    files,
    filesTruncated: false,
    totalAdditions,
    totalDeletions,
    patches,
  };
}

function normalizeNumstatPath(raw: string): string {
  const brace = /^(.*)\{[^}]* => ([^}]*)\}(.*)$/u.exec(raw);
  if (brace) return `${brace[1]}${brace[2]}${brace[3]}`.replace(/\/+/gu, "/");
  const arrow = /^.+ => (.+)$/u.exec(raw);
  if (arrow?.[1]) return arrow[1];
  return raw;
}

export function createShipDataProvider(): ShipDataProvider {
  return {
    async readRepoInfo(repo, signal) {
      assertSafeRepo(repo);
      const raw = await runGh(
        ["repo", "view", repo, "--json", "nameWithOwner,isFork,parent,defaultBranchRef"],
        signal,
      );
      const info = ghRepoSchema.parse(JSON.parse(raw));
      const parent = info.parent != null ? `${info.parent.owner.login}/${info.parent.name}` : null;
      const defaultBranch = info.defaultBranchRef?.name ?? null;
      return {
        nameWithOwner: info.nameWithOwner,
        isFork: info.isFork,
        parent,
        defaultBranch:
          defaultBranch !== null && SAFE_REF_RE.test(defaultBranch) ? defaultBranch : null,
      };
    },
    async readPullRequest(repo, prNumber, signal) {
      assertSafeRepo(repo);
      const raw = await runGh(
        [
          "pr",
          "view",
          String(prNumber),
          "-R",
          repo,
          "--json",
          "number,title,url,state,isDraft,baseRefName,headRefOid",
        ],
        signal,
      );
      const pr = ghPrSchema.parse(JSON.parse(raw));
      return {
        number: pr.number,
        title: pr.title,
        url: pr.url,
        state: toPrState(pr.state, pr.isDraft),
        baseBranch: pr.baseRefName,
        headSha: pr.headRefOid?.toLowerCase() ?? null,
      };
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
          "all",
          "--search",
          head,
          "--limit",
          "5",
          "--json",
          "number,title,url,state,isDraft,baseRefName,headRefOid",
        ],
        signal,
      );
      const list = z.array(ghPrSchema).parse(JSON.parse(raw));
      const exact =
        list.find((pr) => pr.headRefOid?.toLowerCase() === head.toLowerCase()) ?? list[0];
      if (!exact) return null;
      return {
        number: exact.number,
        title: exact.title,
        url: exact.url,
        state: toPrState(exact.state, exact.isDraft),
        baseBranch: exact.baseRefName,
        headSha: exact.headRefOid?.toLowerCase() ?? null,
      };
    },
    async readDefaultBranch(repo, signal) {
      assertSafeRepo(repo);
      const raw = await runGh(["api", `repos/${repo}`, "--jq", ".default_branch"], signal);
      const branch = raw.trim();
      return branch !== "" && SAFE_REF_RE.test(branch) ? branch : null;
    },
    async readCompare(repo, targetBranch, head, signal) {
      assertSafeRepo(repo);
      assertSafeRef(targetBranch);
      assertSafeHead(head);
      const raw = await runGh(["api", `repos/${repo}/compare/${targetBranch}...${head}`], signal);
      const data = ghCompareSchema.parse(JSON.parse(raw));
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
        commits,
        commitsTruncated: (data.total_commits ?? commits.length) > commits.length,
        files,
        filesTruncated: files.length >= 300,
        totalAdditions,
        totalDeletions,
        patches,
      };
    },
    async readFilePatch(repo, targetBranch, head, path, signal) {
      assertSafeRepo(repo);
      assertSafeRef(targetBranch);
      assertSafeHead(head);
      const raw = await runGh(
        [
          "api",
          "-H",
          "Accept: application/vnd.github.v3.diff",
          `repos/${repo}/compare/${targetBranch}...${head}`,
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
          ["api", `repos/${repo}/git/ref/heads/${branch}`, "--jq", ".object.sha"],
          signal,
        );
        const sha = raw.trim().toLowerCase();
        return FULL_SHA_RE.test(sha) ? sha : null;
      } catch {
        return null;
      }
    },
    readLocalCompare: readLocalGitCompare,
    async readLocalBranchHead(cwd, branch, signal) {
      assertSafeRef(branch);
      try {
        const out = await runGit(cwd, ["rev-parse", "--verify", branch], signal);
        const sha = out.trim().toLowerCase();
        return FULL_SHA_RE.test(sha) ? sha : null;
      } catch {
        return null;
      }
    },
  };
}

// ── Service: capture, live review, and on-demand diff ──────────────────

export type ShipService = ReturnType<typeof createShipService>;

type CachedPatches = {
  files: ShipFile[];
  patches: ReadonlyMap<string, string>;
};

export function createShipService(provider: ShipDataProvider) {
  const patchCache = new Map<string, CachedPatches>();
  const reviewCache = new Map<string, { at: number; result: ShipReviewResult }>();
  const inFlightReview = new Map<string, Promise<ShipReviewResult>>();

  function cachePatches(key: string, entry: CachedPatches): void {
    if (patchCache.has(key)) patchCache.delete(key);
    patchCache.set(key, entry);
    if (patchCache.size > PATCH_CACHE_MAX) {
      const oldest = patchCache.keys().next().value;
      if (oldest !== undefined) patchCache.delete(oldest);
    }
  }

  async function resolveContext(
    deps: Pick<CommandDeps, "bb" | "drive" | "registry" | "store" | "tasks">,
    captain: Pick<Captain, "threadId">,
    taskKey: string | null,
    task: TasksTask | null,
    head: string,
    detail: string,
  ): Promise<{
    task: TasksTask | null;
    repo: string | null;
    prNumber: number | null;
    taskThreads: { threadId: string; liveStatus: string; presetName?: string }[];
    comments: { body: string; kind: string; threadId: string | null }[];
    implementBranch: string | null;
    implementBaseBranch: string | null;
    localCwd: string | null;
  }> {
    const resolvedTask =
      task ?? (taskKey === null ? null : await deps.tasks.getTaskByKey(taskKey).catch(() => null));
    const prefix = taskKey ? taskPrefix(taskKey) : null;
    const storageRoot = await ensureStorageRoot(deps as CommandDeps).catch(() => null);
    const repoDoc =
      storageRoot !== null && prefix !== null
        ? deps.drive.read(join(storageRoot, captain.threadId, "repos", `${prefix}.md`))
        : null;
    let repo = parseRepoFromDrive(repoDoc);
    let prNumber = parsePrNumberFromText(detail);

    const [taskThreads, comments, taskPrs] =
      resolvedTask === null
        ? [[], [], []]
        : await Promise.all([
            deps.tasks.taskThreads(resolvedTask.id).catch(() => []),
            deps.tasks.listComments(resolvedTask.id).catch(() => []),
            deps.tasks.listTaskPullRequests(resolvedTask.id).catch(() => []),
          ]);

    if (taskPrs.length > 0) {
      const chosen =
        (prNumber === null ? undefined : taskPrs.find((pr) => pr.number === prNumber)) ??
        taskPrs.find((pr) => pr.state === "open" || pr.state === "draft") ??
        taskPrs[0];
      if (chosen !== undefined) {
        const parsed = parseRepoFromPrUrl(chosen.url);
        if (parsed !== null) {
          repo = parsed.repo;
          prNumber = parsed.number;
        }
      }
    }

    // Locate Implement crew thread for direct-ship baseBranch / branch-head check / local cwd.
    let implementBranch: string | null = null;
    let implementBaseBranch: string | null = null;
    let localCwd: string | null = null;
    const implementThread = taskThreads.find((t) => {
      const stored = deps.store.crewRole(t.threadId);
      const role = stored?.role ?? (t.presetName ? roleOfPreset(t.presetName) : null);
      return role === "implement";
    });
    if (implementThread !== undefined) {
      const stored = deps.store.crewRole(implementThread.threadId);
      implementBaseBranch = stored?.baseBranch ?? null;
      const threadInfo = await deps.bb.sdk.threads
        .get({ threadId: implementThread.threadId })
        .catch(() => null);
      const raw = threadInfo as {
        environmentBranchName?: string | null;
        environment?: { cwd?: string | null; branchName?: string | null } | null;
      } | null;
      implementBranch = raw?.environmentBranchName ?? raw?.environment?.branchName ?? null;
      localCwd = raw?.environment?.cwd ?? null;
    }

    return {
      task: resolvedTask,
      repo,
      prNumber,
      taskThreads,
      comments,
      implementBranch,
      implementBaseBranch,
      localCwd,
    };
  }

  async function readImplementThread(
    deps: Pick<CommandDeps, "bb" | "store">,
    taskThreads: readonly { threadId: string; presetName?: string }[],
  ): Promise<{
    implementBranch: string | null;
    implementBaseBranch: string | null;
    localCwd: string | null;
  }> {
    const implementThread = taskThreads.find((t) => {
      const stored = deps.store.crewRole(t.threadId);
      const role = stored?.role ?? (t.presetName ? roleOfPreset(t.presetName) : null);
      return role === "implement";
    });
    if (implementThread === undefined) {
      return { implementBranch: null, implementBaseBranch: null, localCwd: null };
    }
    const stored = deps.store.crewRole(implementThread.threadId);
    const threadInfo = await deps.bb.sdk.threads
      .get({ threadId: implementThread.threadId })
      .catch(() => null);
    const raw = threadInfo as {
      environmentBranchName?: string | null;
      environment?: { cwd?: string | null; branchName?: string | null } | null;
    } | null;
    return {
      implementBranch: raw?.environmentBranchName ?? raw?.environment?.branchName ?? null,
      implementBaseBranch: stored?.baseBranch ?? null,
      localCwd: raw?.environment?.cwd ?? null,
    };
  }

  /**
   * Classifies a task's ship path (`pr` vs `direct`) using `captain-ship`'s exact
   * rules: `repos/<KEY>.md`, `gh repo view`, fork check, the direct-ship list,
   * the brief's `Remote:` line, and open PRs. Never trusts `--reason`.
   */
  async function classifyShipPath(
    deps: Pick<CommandDeps, "bb" | "drive" | "registry" | "store" | "tasks">,
    captain: Pick<Captain, "threadId">,
    input: { task: TasksTask; head: string },
  ): Promise<ShipClassification> {
    const head = input.head.toLowerCase();
    const signal = AbortSignal.timeout(CAPTURE_DEADLINE_MS);
    const prefix = taskPrefix(input.task.key);
    const storageRoot = await ensureStorageRoot(deps as CommandDeps).catch(() => null);
    const repoPath = prefix === null ? "repos/<KEY>.md" : `repos/${prefix}.md`;
    const repoDoc =
      storageRoot !== null && prefix !== null
        ? deps.drive.read(join(storageRoot, captain.threadId, "repos", `${prefix}.md`))
        : null;
    const repoLines = parseRepoLinesFromDrive(repoDoc);
    if (repoLines.length === 0) {
      return {
        ok: false,
        blockers: [
          {
            reason: `cannot classify ship path: ${repoPath} has no Repo: <owner>/<repo> line`,
            fix: `write one "Repo: <owner>/<repo>" line to ${repoPath} in the Captain's Drive`,
          },
        ],
      };
    }
    if (repoLines.length > 1) {
      return {
        ok: false,
        blockers: [
          {
            reason: `cannot classify ship path: ${repoPath} has ${repoLines.length} Repo: lines`,
            fix: `keep a single "Repo: <owner>/<repo>" line in ${repoPath}`,
          },
        ],
      };
    }
    const configuredRepo = repoLines[0]!;

    let repoInfo: ShipRepoInfo;
    try {
      repoInfo = await provider.readRepoInfo(configuredRepo, signal);
    } catch (error) {
      return {
        ok: false,
        blockers: [
          {
            reason: `cannot classify ship path: gh repo view ${configuredRepo} failed (${(error as Error).message})`,
            fix: `check gh auth and "Repo: ${configuredRepo}" in ${repoPath}`,
          },
        ],
      };
    }

    const prRepo =
      repoInfo.isFork && repoInfo.parent !== null ? repoInfo.parent : repoInfo.nameWithOwner;
    const repoAllowsDirect = isDirectShipRepo(repoInfo);
    const briefDirect = briefRemoteSaysDirectShip(input.task.description);
    const briefTarget = parseBriefTargetBranch(input.task.description);

    const [taskThreads, taskPrsResult] = await Promise.all([
      deps.tasks.taskThreads(input.task.id).catch(() => []),
      deps.tasks.listTaskPullRequests(input.task.id).then(
        (prs) => ({ ok: true as const, prs }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
    ]);
    if (!taskPrsResult.ok) {
      return {
        ok: false,
        blockers: [
          {
            reason: `cannot classify ship path: could not read pull requests for ${input.task.key} (${(taskPrsResult.error as Error).message})`,
            fix: "retry once Tasks is reachable",
          },
        ],
      };
    }
    const { implementBaseBranch } = await readImplementThread(deps, taskThreads);
    const fallbackTarget = briefTarget ?? implementBaseBranch ?? repoInfo.defaultBranch;

    const openPrs: { pr: ShipPullRequest; repo: string }[] = [];
    for (const attached of taskPrsResult.prs) {
      const normalizedState = attached.state.trim().toLowerCase();
      if (normalizedState === "merged" || normalizedState === "closed") continue;
      const parsed = parseRepoFromPrUrl(attached.url);
      const attachedRepo = parsed?.repo ?? prRepo;
      const livePr = await provider
        .readPullRequest(attachedRepo, attached.number, signal)
        .catch(() => null);
      if (livePr !== null) {
        if (livePr.state === "open" || livePr.state === "draft") {
          openPrs.push({ pr: livePr, repo: attachedRepo });
        }
      } else if (normalizedState === "open" || normalizedState === "draft") {
        openPrs.push({
          pr: {
            number: attached.number,
            title: attached.title,
            url: attached.url,
            state: normalizedState === "draft" ? "draft" : "open",
            baseBranch: fallbackTarget ?? "main",
            headSha: null,
          },
          repo: attachedRepo,
        });
      }
    }

    if (openPrs.length === 0) {
      const found = await provider.findPullRequestForHead(prRepo, head, signal).catch(() => null);
      if (found !== null && (found.state === "open" || found.state === "draft")) {
        openPrs.push({ pr: found, repo: prRepo });
      }
    }

    if (repoAllowsDirect && briefDirect && openPrs.length === 0) {
      if (fallbackTarget === null) {
        return {
          ok: false,
          blockers: [
            {
              reason: `cannot classify ship path: direct ship for ${input.task.key} has no target branch`,
              fix: `add "Target branch: <branch>" to ${input.task.key}'s brief`,
            },
          ],
        };
      }
      return {
        ok: true,
        path: "direct",
        repo: repoInfo.nameWithOwner,
        targetBranch: fallbackTarget,
        pr: null,
      };
    }

    if (openPrs.length === 0) {
      const why = repoInfo.isFork
        ? `${repoInfo.nameWithOwner} is a fork (ships by PR to ${prRepo}), and ${input.task.key} has no open PR`
        : !repoAllowsDirect
          ? `${repoInfo.nameWithOwner} is not a direct-ship repo (ships by PR), and ${input.task.key} has no open PR`
          : `${input.task.key}'s brief Remote: line does not say "direct ship" (so it ships by PR), and ${input.task.key} has no open PR`;
      const fix = repoAllowsDirect
        ? `open a PR on ${prRepo} and attach it to ${input.task.key}, or set "Remote: direct ship" in the brief`
        : `open a PR on ${prRepo} and attach it to ${input.task.key} before running verdict --ship`;
      return {
        ok: false,
        blockers: [{ reason: `cannot classify ship path: ${why}`, fix }],
      };
    }

    let chosen = openPrs[0]!;
    if (openPrs.length > 1) {
      const exactMatches = openPrs.filter((entry) => entry.pr.headSha?.toLowerCase() === head);
      if (exactMatches.length !== 1) {
        return {
          ok: false,
          blockers: [
            {
              reason: `cannot classify ship path: ${input.task.key} has ${openPrs.length} open PRs (${openPrs.map((entry) => `#${entry.pr.number}`).join(", ")})`,
              fix: "close or detach the extra PR so one open PR matches the reviewed head",
            },
          ],
        };
      }
      chosen = exactMatches[0]!;
    }

    return {
      ok: true,
      path: "pr",
      repo: chosen.repo,
      targetBranch: chosen.pr.baseBranch || fallbackTarget || "main",
      pr: chosen.pr,
    };
  }

  async function buildSummary(
    deps: Pick<CommandDeps, "bb" | "drive" | "registry" | "store" | "tasks">,
    captain: Pick<Captain, "threadId">,
    input: {
      taskKey: string | null;
      task?: TasksTask | null;
      head: string;
      verdict: ShipVerdict | null;
      shipPath: ShipPath | null;
      classified?: Extract<ShipClassification, { ok: true }> | null;
      detail: string;
      snapshot: ShipSummary | null;
    },
    deadlineMs: number,
  ): Promise<ShipSummary> {
    const head = input.head.toLowerCase();
    const signal = AbortSignal.timeout(deadlineMs);
    const ctx = await resolveContext(
      deps,
      captain,
      input.taskKey,
      input.task ?? null,
      head,
      input.detail,
    );
    const classified = input.classified ?? null;
    const shipPath: ShipPath | null =
      classified?.path ?? input.shipPath ?? input.snapshot?.path ?? null;
    const isDirect = shipPath === "direct";
    const repo = classified?.repo ?? ctx.repo ?? input.snapshot?.repo ?? null;
    const prNumber = isDirect
      ? null
      : (classified?.pr?.number ?? ctx.prNumber ?? input.snapshot?.pr?.number ?? null);
    const reviewRounds =
      countReviewRounds(input.verdict, ctx.taskThreads, ctx.comments, (id) =>
        deps.store.crewRole(id),
      ) ??
      input.snapshot?.reviewRounds ??
      null;
    const note = extractShipNote(input.detail, input.verdict);

    let pr: ShipPullRequest | null = isDirect
      ? null
      : (classified?.pr ?? input.snapshot?.pr ?? null);
    let headMoved: ShipHeadMoved | null = null;
    let targetBranch =
      classified?.targetBranch ??
      parseTargetBranchFromText(input.detail) ??
      parseBriefTargetBranch(ctx.task?.description) ??
      ctx.implementBaseBranch ??
      input.snapshot?.targetBranch ??
      "main";

    if (repo !== null) {
      if (!isDirect && prNumber !== null) {
        const livePr = await provider.readPullRequest(repo, prNumber, signal).catch(() => null);
        if (livePr !== null) {
          pr = livePr;
          targetBranch = livePr.baseBranch;
        }
      } else if (!isDirect && !isExplicitDirectShip(input.detail) && pr === null) {
        const foundPr = await provider.findPullRequestForHead(repo, head, signal).catch(() => null);
        if (foundPr !== null) {
          pr = foundPr;
          targetBranch = foundPr.baseBranch;
        }
      } else if (
        pr === null &&
        classified === null &&
        parseTargetBranchFromText(input.detail) === null &&
        parseBriefTargetBranch(ctx.task?.description) === null &&
        !ctx.implementBaseBranch
      ) {
        const defaultBranch = await provider.readDefaultBranch(repo, signal).catch(() => null);
        if (defaultBranch !== null) targetBranch = defaultBranch;
      }

      if (!isDirect && pr !== null && pr.headSha !== null && pr.headSha.toLowerCase() !== head) {
        headMoved = { currentHead: pr.headSha.toLowerCase(), source: "pr" };
      } else if (
        (isDirect || pr === null) &&
        ctx.implementBranch !== null &&
        ctx.implementBranch !== targetBranch
      ) {
        const remoteHead = await provider
          .readBranchHead(repo, ctx.implementBranch, signal)
          .catch(() => null);
        const branchHead =
          remoteHead ??
          (ctx.localCwd !== null && provider.readLocalBranchHead !== undefined
            ? await provider
                .readLocalBranchHead(ctx.localCwd, ctx.implementBranch, signal)
                .catch(() => null)
            : null);
        if (branchHead !== null && branchHead.toLowerCase() !== head) {
          headMoved = { currentHead: branchHead.toLowerCase(), source: "branch" };
        }
      }
    } else if (
      ctx.localCwd !== null &&
      ctx.implementBranch !== null &&
      provider.readLocalBranchHead !== undefined
    ) {
      const localHead = await provider
        .readLocalBranchHead(ctx.localCwd, ctx.implementBranch, signal)
        .catch(() => null);
      if (localHead !== null && localHead.toLowerCase() !== head) {
        headMoved = { currentHead: localHead.toLowerCase(), source: "branch" };
      }
    }

    const resolvedPath: ShipPath | null = shipPath ?? (pr !== null ? "pr" : null);

    // Fetch commits, files, and checks pinned to the exact recorded `head`.
    let compare: CompareData | null = null;
    let compareError: string | null = null;
    let checks: ShipChecks = input.snapshot?.checks ?? UNAVAILABLE_CHECKS;

    if (repo !== null) {
      const [compareResult, checksResult] = await Promise.allSettled([
        provider.readCompare(repo, targetBranch, head, signal),
        provider.readChecks(repo, head, signal),
      ]);
      if (compareResult.status === "fulfilled") {
        compare = compareResult.value;
        cachePatches(`${repo}\0${targetBranch}\0${head}`, {
          files: compare.files,
          patches: compare.patches,
        });
      } else {
        compareError = (compareResult.reason as Error)?.message ?? "compare failed";
      }
      if (checksResult.status === "fulfilled") {
        checks = checksResult.value;
      } else if (input.snapshot === null) {
        checks = UNAVAILABLE_CHECKS;
      }
    }
    if (compare === null && ctx.localCwd !== null && provider.readLocalCompare !== undefined) {
      try {
        compare = await provider.readLocalCompare(ctx.localCwd, targetBranch, head, signal);
        cachePatches(`local:${ctx.localCwd}\0${targetBranch}\0${head}`, {
          files: compare.files,
          patches: compare.patches,
        });
        compareError = null;
        if (repo === null) checks = EMPTY_CHECKS;
      } catch (error) {
        if (compareError === null) compareError = (error as Error).message;
        if (repo === null) checks = EMPTY_CHECKS;
      }
    } else if (repo === null && compare === null) {
      compareError = "repository not configured in Drive repos/<KEY>.md";
      checks = input.snapshot?.checks ?? EMPTY_CHECKS;
    }

    if (compare !== null) {
      return {
        path: resolvedPath,
        head,
        targetBranch,
        repo,
        pr,
        verdict: input.verdict,
        reviewRounds,
        note,
        commits: compare.commits,
        commitsTruncated: compare.commitsTruncated,
        files: compare.files,
        filesTruncated: compare.filesTruncated,
        totalAdditions: compare.totalAdditions,
        totalDeletions: compare.totalDeletions,
        checks,
        headMoved,
        unavailableReason: null,
        diffAvailable: true,
      };
    }

    // If live compare failed (e.g. offline or branch rewritten), preserve the captured
    // snapshot for this exact `head` while updating live `headMoved` / `checks`.
    if (input.snapshot !== null && input.snapshot.head === head) {
      return {
        ...input.snapshot,
        path: resolvedPath ?? input.snapshot.path,
        pr: isDirect ? null : (pr ?? input.snapshot.pr),
        targetBranch,
        reviewRounds: reviewRounds ?? input.snapshot.reviewRounds,
        checks,
        headMoved: headMoved ?? input.snapshot.headMoved,
      };
    }

    return {
      path: resolvedPath,
      head,
      targetBranch,
      repo,
      pr,
      verdict: input.verdict,
      reviewRounds,
      note,
      commits: [],
      commitsTruncated: false,
      files: [],
      filesTruncated: false,
      totalAdditions: 0,
      totalDeletions: 0,
      checks,
      headMoved,
      unavailableReason: compareError,
      diffAvailable: false,
    };
  }

  return {
    /** Classify the task's ship path (`pr` vs `direct`) using `captain-ship`'s rules. */
    classify: classifyShipPath,

    /** Best-effort snapshot captured when `verdict --ship` opens a ship ask. Never throws. */
    async capture(
      deps: Pick<CommandDeps, "bb" | "drive" | "registry" | "store" | "tasks">,
      captain: Pick<Captain, "threadId">,
      input: {
        task: TasksTask;
        head: string;
        verdict: ShipVerdict;
        classified: Extract<ShipClassification, { ok: true }>;
        detail: string;
      },
    ): Promise<ShipSummary | null> {
      try {
        return await buildSummary(
          deps,
          captain,
          {
            taskKey: input.task.key,
            task: input.task,
            head: input.head,
            verdict: input.verdict,
            shipPath: input.classified.path,
            classified: input.classified,
            detail: input.detail,
            snapshot: null,
          },
          CAPTURE_DEADLINE_MS,
        );
      } catch (error) {
        deps.bb.log.warn(
          `ship snapshot capture failed for ${input.task.key} @${input.head}: ${(error as Error).message}`,
        );
        return null;
      }
    },

    /** Live review read for one ship ask, coalesced and TTL-cached. */
    async review(
      deps: Pick<CommandDeps, "bb" | "drive" | "registry" | "store" | "tasks" | "now">,
      captain: Pick<Captain, "threadId">,
      ask: Ask,
    ): Promise<ShipReviewResult> {
      if (ask.kind !== "ship") {
        return { summary: null, unavailableReason: "not a ship ask" };
      }
      if (ask.head === null || !FULL_SHA_RE.test(ask.head)) {
        return { summary: null, unavailableReason: "ship ask has no recorded full head SHA" };
      }
      const cacheKey = `${ask.id}:${ask.head}`;
      const cached = reviewCache.get(cacheKey);
      if (cached !== undefined && deps.now() - cached.at < REVIEW_TTL_MS) {
        return cached.result;
      }
      const running = inFlightReview.get(cacheKey);
      if (running !== undefined) return running;

      const snapshot = parseStoredShipSummary(ask.shipData, ask.head);
      const promise = buildSummary(
        deps,
        captain,
        {
          taskKey: ask.taskKey,
          head: ask.head,
          verdict: ask.verdict,
          shipPath: ask.shipPath,
          detail: ask.detail,
          snapshot,
        },
        LIVE_DEADLINE_MS,
      )
        .then((summary): ShipReviewResult => {
          // Backfill snapshot once for legacy ship asks opened before ship_data existed.
          if (ask.shipData === null && summary.files.length > 0) {
            deps.store.setAskShipData(ask.id, JSON.stringify(summary));
          }
          const result: ShipReviewResult = {
            summary,
            unavailableReason: summary.unavailableReason,
          };
          reviewCache.set(cacheKey, { at: deps.now(), result });
          return result;
        })
        .catch((error: unknown): ShipReviewResult => ({
          summary: snapshot,
          unavailableReason: (error as Error).message,
        }))
        .finally(() => {
          inFlightReview.delete(cacheKey);
        });
      inFlightReview.set(cacheKey, promise);
      return promise;
    },

    /** Unified file patch(es) for one ship ask at its exact recorded head. */
    async diff(
      deps: Pick<CommandDeps, "bb" | "drive" | "registry" | "store" | "tasks">,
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
      const signal = AbortSignal.timeout(LIVE_DEADLINE_MS);
      const snapshot = parseStoredShipSummary(ask.shipData, head);
      const ctx = await resolveContext(deps, captain, ask.taskKey, null, head, ask.detail);
      const repo = snapshot?.repo ?? ctx.repo;
      let targetBranch =
        snapshot?.targetBranch ??
        parseTargetBranchFromText(ask.detail) ??
        ctx.implementBaseBranch ??
        "main";

      if (repo !== null && snapshot === null && ctx.prNumber !== null) {
        const pr = await provider.readPullRequest(repo, ctx.prNumber, signal).catch(() => null);
        if (pr !== null) targetBranch = pr.baseBranch;
      }

      let cached: CachedPatches | undefined;
      let compareError: string | null = null;
      if (repo !== null) {
        const key = `${repo}\0${targetBranch}\0${head}`;
        cached = patchCache.get(key);
        if (cached === undefined) {
          try {
            const compare = await provider.readCompare(repo, targetBranch, head, signal);
            cached = { files: compare.files, patches: compare.patches };
            cachePatches(key, cached);
          } catch (error) {
            compareError = (error as Error).message;
          }
        }
      }
      if (
        cached === undefined &&
        ctx.localCwd !== null &&
        provider.readLocalCompare !== undefined
      ) {
        const key = `local:${ctx.localCwd}\0${targetBranch}\0${head}`;
        cached = patchCache.get(key);
        if (cached === undefined) {
          try {
            const compare = await provider.readLocalCompare(
              ctx.localCwd,
              targetBranch,
              head,
              signal,
            );
            cached = { files: compare.files, patches: compare.patches };
            cachePatches(key, cached);
          } catch (error) {
            if (compareError === null) compareError = (error as Error).message;
          }
        }
      }
      if (cached === undefined) {
        return {
          head,
          files: [],
          truncated: false,
          unavailableReason: compareError ?? "diff source unavailable for this ask",
        };
      }

      if (path !== null) {
        const file = cached.files.find((entry) => entry.path === path);
        if (file === undefined) {
          return {
            head,
            files: [],
            truncated: false,
            unavailableReason: `${path} was not changed at ${head.slice(0, 7)}`,
          };
        }
        let patch = cached.patches.get(file.path) ?? null;
        if (patch === null && !file.binary && repo !== null) {
          patch = await provider
            .readFilePatch(repo, targetBranch, head, file.path, signal)
            .catch(() => null);
        }
        return {
          head,
          files: [
            {
              ...file,
              patch,
              truncated: false,
              unavailableReason: file.binary
                ? null
                : patch === null
                  ? "Diff too large or unavailable from GitHub"
                  : null,
            },
          ],
          truncated: false,
          unavailableReason: null,
        };
      }

      // Whole diff: enforce cumulative byte budget so huge PRs stay responsive.
      const files: ShipFilePatch[] = [];
      let usedBytes = 0;
      let truncated = false;
      for (const file of cached.files) {
        const rawPatch = cached.patches.get(file.path) ?? null;
        if (file.binary) {
          files.push({
            ...file,
            patch: null,
            truncated: false,
            unavailableReason: null,
          });
          continue;
        }
        if (rawPatch === null) {
          files.push({
            ...file,
            patch: null,
            truncated: true,
            unavailableReason: "Open this file individually to load its diff",
          });
          continue;
        }
        const bytes = Buffer.byteLength(rawPatch, "utf8");
        if (usedBytes + bytes > DIFF_BUDGET_BYTES && files.length > 0) {
          truncated = true;
          files.push({
            ...file,
            patch: null,
            truncated: true,
            unavailableReason: "Skipped from combined diff to stay fast; open this file to inspect",
          });
          continue;
        }
        usedBytes += bytes;
        files.push({
          ...file,
          patch: rawPatch,
          truncated: false,
          unavailableReason: null,
        });
      }
      return { head, files, truncated, unavailableReason: null };
    },
  };
}
