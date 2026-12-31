/**
 * What shipping reads from GitHub: each read is for one exact commit, branch or
 * pull request, and made when it is asked for. Source Control answers for a pull
 * request it can name; it has no RPC for the rest, which `gh` and `git` read here.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { parsePullRequestUrl } from "@bb-plugins/review-request/pull-request-url";
import { z } from "zod";
import { isSafeRef } from "../core/brief.ts";
import { errorMessage, pluginGone } from "../core/errors.ts";
import {
  derivePrChangeKey,
  FULL_SHA_RE,
  isSafeRepo,
  type ShipCheckItem,
  type ShipChecks,
  type ShipCommit,
  type ShipFile,
  type ShipFileStatus,
  type ShipPullRequest,
} from "../core/ship.ts";
import { readRemoteBaseMove, type BaseMove, type BaseMoveResult } from "./base-move.ts";

const execFileAsync = promisify(execFile);
const GH_MAX_BUFFER = 16 * 1024 * 1024;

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

/** Where a pull request already known by its number stands now. */
export type PullRequestTip = Pick<ShipPullRequest, "state" | "headSha" | "baseBranch">;

export type ShipDataProvider = {
  hasCommit?: (repo: string, head: string, signal: AbortSignal) => Promise<boolean>;
  readRepoInfo(repo: string, signal: AbortSignal): Promise<ShipRepoInfo>;
  readPullRequest(
    repo: string,
    prNumber: number,
    signal: AbortSignal,
  ): Promise<ShipPullRequest | null>;
  /** Reads less than `readPullRequest`, for a pull request read before. Null when it is not there. */
  readPullRequestTip(
    repo: string,
    pr: Pick<ShipPullRequest, "number" | "headBranch" | "headOwner">,
    signal: AbortSignal,
  ): Promise<PullRequestTip | null>;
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
  readBaseMove(repo: string, move: BaseMove, signal: AbortSignal): Promise<BaseMoveResult>;
};

/** Parses an `https://github.com/<owner>/<repo>/pull/<number>` URL via `@bb-plugins/review-request`. */
export function parseRepoFromPrUrl(url: string): { repo: string; number: number } | null {
  const parsed = parsePullRequestUrl(url);
  if (parsed === null) return null;
  const repo = `${parsed.owner}/${parsed.repo}`;
  return isSafeRepo(repo) ? { repo, number: parsed.number } : null;
}

/** The tip of a pull request as read, or null when it is not `number` of `repo`, which was asked for. */
export function tipOf(
  repo: string,
  number: number,
  pr: ShipPullRequest | null,
): PullRequestTip | null {
  if (pr?.number !== number) return null;
  if (parseRepoFromPrUrl(pr.url)?.repo.toLowerCase() !== repo.toLowerCase()) return null;
  return { state: pr.state, headSha: pr.headSha, baseBranch: pr.baseBranch };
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

/** What Captain reads of Source Control's `mergePolicy` answer. */
const mergePolicySchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    policy: z.object({
      state: z.enum(["OPEN", "CLOSED", "MERGED"]),
      isDraft: z.boolean(),
      headRefOid: z.string(),
      baseRefName: z.string(),
    }),
  }),
  z.object({ ok: z.literal(false), problem: z.object({ kind: z.string() }) }),
]);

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

function toTip(
  pr: Pick<z.infer<typeof ghPrSchema>, "state" | "isDraft" | "baseRefName" | "headRefOid">,
): PullRequestTip {
  const lower = pr.state.toLowerCase();
  return {
    state:
      lower === "merged" || lower === "closed" ? lower : pr.isDraft === true ? "draft" : "open",
    baseBranch: pr.baseRefName,
    headSha: pr.headRefOid?.trim().toLowerCase() || null,
  };
}

function toPullRequest(pr: z.infer<typeof ghPrSchema>): ShipPullRequest {
  if (!pr.url.startsWith("https://")) {
    throw new Error(`pull request #${pr.number} has non-HTTPS URL`);
  }
  const headBranch = pr.headRefName?.trim() || null;
  const headOwner = pr.headRepositoryOwner?.login?.trim() || null;
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    ...toTip(pr),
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

/** Asks Source Control where a pull request stands. Null when that plugin is not there to ask. */
async function tipFromSourceControl(
  bb: Pick<BbPluginApi, "sdk">,
  key: string,
  number: number,
  signal: AbortSignal,
): Promise<PullRequestTip | null> {
  let answer: z.output<typeof mergePolicySchema>;
  try {
    answer = await bb.sdk.plugins.callRpc({
      pluginId: "source-control",
      method: "mergePolicy",
      input: { key, number },
      outputSchema: mergePolicySchema,
      signal,
    });
  } catch (error) {
    if (pluginGone(error) !== undefined) return null;
    throw error;
  }
  if (!answer.ok)
    throw new Error(
      `Source Control could not read pull request #${number}: ${answer.problem.kind}`,
    );
  return toTip(answer.policy);
}

export function createShipDataProvider(bb: Pick<BbPluginApi, "sdk">): ShipDataProvider {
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
    async readPullRequestTip(repo, pr, signal) {
      const key = derivePrChangeKey({ repo, pr });
      const tip = key === null ? null : await tipFromSourceControl(bb, key, pr.number, signal);
      return tip ?? tipOf(repo, pr.number, await this.readPullRequest(repo, pr.number, signal));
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
    async readBaseMove(repo, move, signal) {
      assertRepo(repo);
      for (const sha of Object.values(move)) assertSha(sha);
      return readRemoteBaseMove(`https://github.com/${repo}.git`, move, signal);
    },
  };
}
