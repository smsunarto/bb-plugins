/**
 * Which bb project a new session's thread starts in, pure: the start lane
 * (sessions.ts) runs the rules in order and records the one that chose.
 *
 * 1. `mapping`: the `projectMap` entry for the issue's team, or its team and
 *    one of its labels (settings.ts `mappedProject`).
 * 2. `suggestion`: Linear's `issueRepositorySuggestions` over the candidate
 *    projects' git remotes; its top suggestion when the confidence reaches
 *    `routingConfidence`.
 * 3. `select`: an `elicitation` with the `select` signal listing up to
 *    SELECT_OPTIONS candidates. The reply is the plugin's alone: it picks the
 *    project and never reaches bb.
 * 4. `default`: `defaultProject`, when nothing above chose, the question timed
 *    out, or the reply matched no option.
 *
 * Linear only ever sees a remote's host and `owner/repo`, never the URL bb
 * holds (it may carry credentials), and a project's name.
 */

/** The rule that chose a session's project. */
export type RouteRule = "mapping" | "suggestion" | "select" | "default";

/** How long bb waits for an answer to its project question before it uses the default. */
export const SELECT_TIMEOUT_MS = 10 * 60_000;
/** At most this many projects are offered (Linear accepts up to 100). */
export const SELECT_OPTIONS = 10;
/** Candidates sent to `issueRepositorySuggestions` at most. */
export const MAX_SUGGESTION_CANDIDATES = 50;
/** Linear caps an option's label and value at 256 characters. */
const OPTION_MAX = 256;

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

/** One project offered in the `select` elicitation; stored on the session row. */
export interface SelectOption {
  projectId: string;
  label: string;
  value: string;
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

/** The repositories to ask Linear about: one per remote, the first project holding it. */
export function suggestionCandidates(candidates: readonly Candidate[]): Repo[] {
  const seen = new Set<string>();
  const repos: Repo[] = [];
  for (const candidate of candidates) {
    if (candidate.repo === null || seen.has(repoKey(candidate.repo))) continue;
    seen.add(repoKey(candidate.repo));
    repos.push(candidate.repo);
  }
  return repos.slice(0, MAX_SUGGESTION_CANDIDATES);
}

/** The candidate a suggestion names, matched on the repositories bb sent; never anything else. */
function candidateFor(
  suggestion: Suggestion,
  candidates: readonly Candidate[],
): Candidate | undefined {
  const name = suggestion.repositoryFullName.toLowerCase();
  const host = suggestion.hostname?.toLowerCase() ?? null;
  return candidates.find(
    (candidate) =>
      candidate.repo !== null &&
      candidate.repo.fullName.toLowerCase() === name &&
      (host === null || candidate.repo.hostname === host),
  );
}

/**
 * Linear's suggestions that name a candidate, most confident first. Anything
 * Linear returns that bb did not send is ignored.
 */
export function rankSuggestions(
  suggestions: readonly Suggestion[],
  candidates: readonly Candidate[],
): Array<{ candidate: Candidate; confidence: number }> {
  return suggestions
    .filter((suggestion) => Number.isFinite(suggestion.confidence))
    .flatMap((suggestion) => {
      const candidate = candidateFor(suggestion, candidates);
      return candidate ? [{ candidate, confidence: suggestion.confidence }] : [];
    })
    .sort((a, b) => b.confidence - a.confidence);
}

/** The top suggestion when it is confident enough to start without asking, else null. */
export function confidentSuggestion(
  ranked: ReadonlyArray<{ candidate: Candidate; confidence: number }>,
  threshold: number,
): { candidate: Candidate; confidence: number } | null {
  const [top] = ranked;
  return top !== undefined && top.confidence >= threshold ? top : null;
}

const clipOption = (text: string) =>
  text.length <= OPTION_MAX ? text : `${text.slice(0, OPTION_MAX - 1)}…`;

/**
 * The projects to offer, at most SELECT_OPTIONS: Linear's suggestions first
 * (most confident first), then the default project, then the rest in bb's
 * order. Each value is unique: the repository's URL when one project holds
 * it (Linear renders a GitHub URL richly), else the project's name, else its
 * name and id.
 */
export function selectOptions(
  candidates: readonly Candidate[],
  ranked: ReadonlyArray<{ candidate: Candidate }>,
  defaultProject: string | null,
): SelectOption[] {
  const ordered: Candidate[] = [];
  const add = (candidate: Candidate | undefined) => {
    if (candidate && !ordered.some((c) => c.projectId === candidate.projectId))
      ordered.push(candidate);
  };
  for (const { candidate } of ranked) add(candidate);
  add(candidates.find((candidate) => candidate.projectId === defaultProject));
  for (const candidate of candidates) add(candidate);
  const offered = ordered.slice(0, SELECT_OPTIONS);
  const repoCount = (repo: Repo) =>
    offered.filter((c) => c.repo !== null && repoKey(c.repo) === repoKey(repo)).length;
  const nameCount = (name: string) => offered.filter((c) => c.name === name).length;
  return offered.map((candidate) => {
    const value =
      candidate.repo !== null && repoCount(candidate.repo) === 1
        ? `https://${candidate.repo.hostname}/${candidate.repo.fullName}`
        : nameCount(candidate.name) === 1
          ? candidate.name
          : `${candidate.name} (${candidate.projectId})`;
    return {
      projectId: candidate.projectId,
      label: clipOption(candidate.name),
      value: clipOption(value),
    };
  });
}

const normal = (text: string) =>
  text
    .trim()
    .toLowerCase()
    .replace(/^<|>$/g, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");

/** The names an option goes by: its value, its label, and the `owner/repo` of a URL value. */
const namesOf = (option: SelectOption) => {
  const names = [option.value, option.label].map(normal);
  const repo = /^https?:\/\/[^/]+\/(.+)$/.exec(option.value)?.[1];
  if (repo) names.push(normal(repo), normal(repo.split("/").pop() ?? ""));
  return names.filter((name) => name !== "");
};

/** The option a reply names exactly (its value or label, without case), else null. */
export function exactOption(body: string, options: readonly SelectOption[]): SelectOption | null {
  const reply = normal(body);
  const value = options.find((option) => normal(option.value) === reply);
  return value ?? options.find((option) => normal(option.label) === reply) ?? null;
}

/**
 * The option a reply picks: Linear sends a picked option as a prompt with its
 * value (or label) as the body. A typed reply picks an option only when the
 * whole reply is one option's value, label, `owner/repo` or repository name;
 * a sentence that merely mentions a project picks nothing, so the default
 * applies rather than a guess. Only the stored options are matched, so a
 * reply never names a project bb did not offer.
 */
export function matchReply(body: string, options: readonly SelectOption[]): SelectOption | null {
  const exact = exactOption(body, options);
  if (exact !== null) return exact;
  const reply = normal(body);
  const named = options.filter((option) => namesOf(option).includes(reply));
  return named.length === 1 ? named[0]! : null;
}

/** The elicitation that asks which project to use. Names only the issue and the projects. */
export function selectBody(identifier: string | null): string {
  const what = identifier ? ` for ${identifier}` : "";
  return `Which bb project should work on this${what}? Pick one below. With no answer in ${SELECT_TIMEOUT_MS / 60_000} minutes, bb uses its default project.`;
}
