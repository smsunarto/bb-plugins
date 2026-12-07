/**
 * Which bb project a new session's thread starts in, pure: the start lane
 * (router.ts) runs the rules in order and records the one that chose.
 *
 * 1. `mapping`: the `projectMap` entry for the issue's team, or its team and
 *    one of its labels (settings.ts `mappedProject`).
 * 2. `suggestion`: Linear's `issueRepositorySuggestions` over the candidate
 *    projects' git remotes; its top suggestion when the confidence reaches
 *    `routingConfidence`.
 * 3. `default`: `defaultProject`, when neither picked one.
 *
 * Linear only ever sees a remote's host and `owner/repo`, never the URL bb
 * holds (it may carry credentials).
 */

/** The rule that chose a session's project. */
export type RouteRule = "mapping" | "suggestion" | "default";

/** Repositories sent to `issueRepositorySuggestions` at most. */
export const MAX_SUGGESTION_CANDIDATES = 50;

/** A repository as Linear names it: `github.com` and `owner/repo`. */
export interface Repo {
  hostname: string;
  fullName: string;
}

/** A bb project a session can start in: it has a checkout on a machine. */
export interface Candidate {
  projectId: string;
  name: string;
  repo: Repo | null;
}

export interface Suggestion {
  hostname?: string | null;
  repositoryFullName: string;
  confidence: number;
}

/**
 * The host and `owner/repo` of a git remote URL, or null when it is not one:
 * `https://host/owner/repo(.git)`, `ssh://git@host[:port]/owner/repo.git` and
 * scp-like `git@host:owner/repo.git`. Credentials and ports are dropped.
 */
export function parseRemote(url: string | null | undefined): Repo | null {
  if (!url) return null;
  const trimmed = url.trim();
  let host: string;
  let path: string;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(trimmed);
  if (!trimmed.includes("://") && scp) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    try {
      const parsed = new URL(trimmed);
      if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) return null;
      host = parsed.hostname;
      path = parsed.pathname;
    } catch {
      return null;
    }
  }
  const parts = path
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "")
    .split("/")
    .filter(Boolean);
  if (parts.length < 2 || !host) return null;
  const valid = /^[A-Za-z0-9._-]+$/;
  if (!/^[A-Za-z0-9.-]+$/.test(host) || !parts.every((part) => valid.test(part))) return null;
  return { hostname: host.toLowerCase(), fullName: parts.join("/") };
}

const repoKey = (repo: Pick<Repo, "hostname" | "fullName">) =>
  `${repo.hostname.toLowerCase()}/${repo.fullName.toLowerCase()}`;

/** The bb projects a thread can start in, in bb's order: each with a checkout on a machine. */
export function candidatesFrom(
  projects: ReadonlyArray<{
    id: string;
    name: string;
    gitRemoteUrl: string | null;
    sources?: ReadonlyArray<{ hostId?: string | null }>;
  }>,
): Candidate[] {
  return projects
    .filter((project) => (project.sources ?? []).some((source) => !!source.hostId))
    .map((project) => ({
      projectId: project.id,
      name: project.name,
      repo: parseRemote(project.gitRemoteUrl),
    }));
}

/**
 * The repositories to ask Linear about, at most MAX_SUGGESTION_CANDIDATES:
 * one per remote, each with the first project (in bb's order) that holds it.
 */
export function suggestionCandidates(
  candidates: readonly Candidate[],
): Array<{ repo: Repo; candidate: Candidate }> {
  const sent = new Map<string, { repo: Repo; candidate: Candidate }>();
  for (const candidate of candidates) {
    if (sent.size === MAX_SUGGESTION_CANDIDATES) break;
    if (candidate.repo !== null && !sent.has(repoKey(candidate.repo))) {
      sent.set(repoKey(candidate.repo), { repo: candidate.repo, candidate });
    }
  }
  return [...sent.values()];
}

/**
 * The project a suggestion names, among the repositories bb sent; never
 * anything else. A suggestion without a host counts only when one sent
 * repository has that `owner/repo`.
 */
function sentFor(
  suggestion: Suggestion,
  sent: ReadonlyArray<{ repo: Repo; candidate: Candidate }>,
): Candidate | undefined {
  const name = suggestion.repositoryFullName.toLowerCase();
  const host = suggestion.hostname?.toLowerCase() ?? null;
  const matches = sent.filter(
    ({ repo }) => repo.fullName.toLowerCase() === name && (host === null || repo.hostname === host),
  );
  return matches.length === 1 ? matches[0]!.candidate : undefined;
}

/** Linear's suggestions that name a repository bb sent, most confident first. */
export function rankSuggestions(
  suggestions: readonly Suggestion[],
  sent: ReadonlyArray<{ repo: Repo; candidate: Candidate }>,
): Array<{ candidate: Candidate; confidence: number }> {
  return suggestions
    .filter((suggestion) => Number.isFinite(suggestion.confidence))
    .flatMap((suggestion) => {
      const candidate = sentFor(suggestion, sent);
      return candidate ? [{ candidate, confidence: suggestion.confidence }] : [];
    })
    .sort((a, b) => b.confidence - a.confidence);
}

/** The top suggestion when it is confident enough, else null. */
export function confidentSuggestion(
  ranked: ReadonlyArray<{ candidate: Candidate; confidence: number }>,
  threshold: number,
): { candidate: Candidate; confidence: number } | null {
  const [top] = ranked;
  return top !== undefined && top.confidence >= threshold ? top : null;
}

/** What the session's first routing thought says chose the project. */
export function routeText(rule: RouteRule, detail: string): string {
  if (rule === "mapping") return `team mapping ${detail}`;
  if (rule === "suggestion") return `Linear's repository suggestion ${detail}`;
  return `the default project: ${detail}`;
}
