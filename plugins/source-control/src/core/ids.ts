/**
 * Identity of a Change. A `ChangeKey` is derived from facts any reader can
 * see, never minted, so one branch is one Change on every host that has it
 * checked out, before and after its pull request exists.
 *
 * - `gh:<owner>/<repo>:<headOwner>:<branch>` for a branch of a GitHub repository.
 * - `local:<hostId>:<commonDir>:<branch>` for a repository with no GitHub remote,
 *   which only one checkout can know.
 */
import { z } from "zod";

// Local keys embed commonDir (up to 4096 chars) + hostId + branch (up to 255 chars).
export const changeKeySchema = z.string().min(1).max(4608).brand<"ChangeKey">();
export type ChangeKey = z.infer<typeof changeKeySchema>;

/** A GitHub repository, folded to lower case: GitHub ignores case in owner and name. */
export const repoSchema = z.object({ owner: z.string().min(1), name: z.string().min(1) }).strict();
export type Repo = z.infer<typeof repoSchema>;

/**
 * A remote URL as host and path, so every spelling of one repository compares
 * equal: `git@github.com:o/r.git`, `https://github.com/o/r`, and
 * `ssh://git@github.com/o/r` are all `github.com/o/r`. A port other than the
 * scheme's own stays, since it can be another server. A hosted path is folded
 * to lower case, since GitHub and GitLab ignore case in it. A local path is a
 * file path, so it keeps its case.
 *
 * Ported from `plugins/gitbutler/src/host/origin.ts`.
 */
export function normalizeOrigin(url: string): string | null {
  const trimmed = url.trim();
  if (trimmed === "") return null;
  const local = trimmed.replace(/\/+$/, "").replace(/\.git$/i, "");
  let host: string;
  let path: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return trimmed;
    }
    // URL drops 80 and 443 for http(s) itself. ssh is not a scheme it knows.
    const port = parsed.port === "" || parsed.port === "22" ? "" : `:${parsed.port}`;
    host = `${parsed.hostname}${port}`;
    path = parsed.pathname;
  } else {
    // scp-like syntax: `[user@]host:path`. A colon after the first slash is
    // part of a local path instead.
    const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(trimmed);
    if (!scp) return local;
    host = scp[1]!;
    path = scp[2]!;
  }
  if (host === "") return local;
  const repository = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  return `${host}/${repository}`.toLowerCase();
}

/** The GitHub repository a remote URL names, or null for any other remote. */
export function githubRepo(url: string | null): Repo | null {
  const origin = url === null ? null : normalizeOrigin(url);
  const match = origin === null ? null : /^github\.com\/([^/]+)\/([^/]+)$/.exec(origin);
  // Names GitHub could hold: never `.` or `..`, a query, or another path.
  const valid = (part: string) => /^[A-Za-z0-9_.-]+$/.test(part) && part !== "." && part !== "..";
  return match && valid(match[1]!) && valid(match[2]!)
    ? { owner: match[1]!, name: match[2]! }
    : null;
}

/** Whether two names are the same GitHub repository, which GitHub matches without case. */
export function sameRepo(a: Repo, b: Repo): boolean {
  return (
    a.owner.toLowerCase() === b.owner.toLowerCase() && a.name.toLowerCase() === b.name.toLowerCase()
  );
}

/**
 * Where a checkout's branch lives on GitHub: the repository pull requests
 * target, and the owner whose copy holds the branch. A fork checkout names
 * the original as `upstream` and the fork as `origin`; otherwise both are `origin`.
 */
export type GitHubHome = { repo: Repo; headOwner: string };

export function githubHome(remotes: {
  origin: string | null;
  upstream: string | null;
  single?: string | null;
}): GitHubHome | null {
  const origin = githubRepo(remotes.origin);
  const upstream = githubRepo(remotes.upstream);
  if (origin && upstream) return { repo: upstream, headOwner: origin.owner };
  if (origin) return { repo: origin, headOwner: origin.owner };
  // Support a single non-`origin` GitHub remote when `origin` is absent.
  const single = githubRepo(remotes.single ?? null);
  if (single) return { repo: single, headOwner: single.owner };
  return null;
}

export function changeKeyOf(
  checkout: { hostId: string; commonDir: string; branch: string },
  home: GitHubHome | null,
): ChangeKey {
  const raw = home
    ? `gh:${home.repo.owner}/${home.repo.name}:${home.headOwner.toLowerCase()}:${checkout.branch}`
    : `local:${checkout.hostId}:${checkout.commonDir}:${checkout.branch}`;
  return changeKeySchema.parse(raw);
}

export function threadTag(threadId: string): string {
  return `thread:${threadId}`;
}

export function changeTag(key: ChangeKey): string {
  return `change:${key}`;
}

/** The tag of one Change's checks facet. */
export function checksTag(key: ChangeKey): string {
  return `change:${key}:checks`;
}

/** The tag of one host's list rows on the review page. */
export function hostTag(hostId: string): string {
  return `host:${hostId}`;
}

/** The tag of one forge account's inbox. */
export function accountTag(login: string): string {
  return `account:${login}`;
}

/** The review page's sources: hosts with placements and forge accounts. */
export const PAGE_SOURCES_TAG = "page:sources";

/** bb's icons for the machines the review page lists, read apart from its rows. */
export const MACHINE_ICONS_TAG = "page:machine-icons";

/** The tag of one Change's review items, drafts and selection. */
export function reviewTag(key: ChangeKey): string {
  return `change:${key}:review`;
}

/** The tag of one Change's Ask thread. */
export function askTag(key: ChangeKey): string {
  return `change:${key}:ask`;
}

/** The tag of one Change's guide and viewed marks. */
export function guideTag(key: ChangeKey): string {
  return `change:${key}:guide`;
}

/** The tag of a stacked Change's aggregate stack progress and category totals. */
export function stackSummaryTag(key: ChangeKey): string {
  return `change:${key}:stack-summary`;
}

/** A thread's pull request watches, as its composer banner reads them. */
export function prWatchTag(threadId: string): string {
  return `pr-watch:${threadId}`;
}
