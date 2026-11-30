/**
 * Whether a checkout is a fork, as GitHub says, never from the shape of its
 * config: "clone the project, then add your fork" and "clone your fork,
 * then add the project" leave the same config, and only GitHub knows which
 * repository is the fork. A checkout is a fork only when the GitHub
 * repository of `origin` has a parent, and that parent is the repository of
 * the remote the default (target) branch tracks. No other remote is ever
 * taken for the fork. When `origin` is missing or not on GitHub, or GitHub
 * cannot say, it is not one.
 */
import { execGh } from "../forge/exec-gh.ts";
import type { Exec } from "../forge/github.ts";
import { githubRepo, sameRepo, type Repo } from "../core/ids.ts";
import { configValues, REMOTE_URLS, remotesOf } from "./config.ts";

/** A fork's parent: the upstream project, and its default branch. */
export type ForgeParent = { repo: Repo; defaultBranch: string };

/**
 * GitHub's answer for a repository: its parent, null when it has none,
 * undefined when GitHub could not say.
 */
export type ParentOf = (repo: Repo, signal: AbortSignal) => Promise<ForgeParent | null | undefined>;

/** `origin` is a fork of `upstream`'s repository, whose default branch is `defaultBranch`. */
export type Fork = { fork: "origin"; upstream: string; defaultBranch: string };

/** Asks github.com with `gh`, signed in as its active account there. */
export function ghParentOf(exec: Exec): ParentOf {
  return async (repo, signal) => {
    const result = await exec(
      [
        "api",
        "--hostname",
        "github.com",
        `repos/${repo.owner}/${repo.name}`,
        "--jq",
        "[.fork, .parent.full_name, .parent.default_branch]",
      ],
      { signal },
    ).catch(() => null);
    if (!result || result.code !== 0 || result.failure) return undefined;
    let answer: unknown;
    try {
      answer = JSON.parse(result.stdout);
    } catch {
      return undefined;
    }
    if (!Array.isArray(answer)) return undefined;
    const [fork, parent, defaultBranch] = answer as unknown[];
    if (fork === false) return null;
    const [owner, name, ...rest] = typeof parent === "string" ? parent.split("/") : [];
    if (fork !== true || !owner || !name || rest.length > 0 || typeof defaultBranch !== "string")
      return undefined;
    return { repo: { owner, name }, defaultBranch };
  };
}

/** How long one question to GitHub may take before it counts as unanswered. */
export const LOOKUP_MS = 4_000;
/** How long a definite answer is kept: a project can rename its default branch, or a fork its parent. */
export const KNOWN_MS = 60 * 60_000;
/** How long an answer GitHub refused (not found, no access) stands before it is asked again. */
export const UNKNOWN_MS = 60_000;
/** How long a question that ran out of time stands, so writes in a row while offline wait once. */
export const RETRY_MS = 10_000;

type Entry = { answer: ForgeParent | null | undefined; until: number };

/**
 * `inner`, bounded to `LOOKUP_MS` and remembered: a definite answer for
 * `KNOWN_MS`, a refusal for `UNKNOWN_MS`, a timeout for `RETRY_MS`. Callers
 * asking at once share one question. A caller that gives up stops waiting;
 * the question runs on to its own bound, so no caller's cancel is remembered.
 */
export function cachedParentOf(
  inner: ParentOf,
  { now = Date.now, timeoutMs = LOOKUP_MS }: { now?: () => number; timeoutMs?: number } = {},
): ParentOf {
  const answers = new Map<string, Entry>();
  const asking = new Map<string, Promise<ForgeParent | null | undefined>>();
  const ask = (key: string, repo: Repo) => {
    const bound = AbortSignal.timeout(timeoutMs);
    const question = Promise.race([
      inner(repo, bound),
      new Promise<undefined>((resolve) =>
        bound.addEventListener("abort", () => resolve(undefined), { once: true }),
      ),
    ]).then((answer) => {
      const life = answer !== undefined ? KNOWN_MS : bound.aborted ? RETRY_MS : UNKNOWN_MS;
      answers.set(key, { answer, until: now() + life });
      asking.delete(key);
      return answer;
    });
    asking.set(key, question);
    return question;
  };
  return (repo, signal) => {
    const key = `${repo.owner}/${repo.name}`.toLowerCase();
    const known = answers.get(key);
    if (known && now() < known.until) return Promise.resolve(known.answer);
    const question = asking.get(key) ?? ask(key, repo);
    if (signal.aborted) return Promise.resolve(undefined);
    return Promise.race([
      question,
      new Promise<undefined>((resolve) =>
        signal.addEventListener("abort", () => resolve(undefined), { once: true }),
      ),
    ]);
  };
}

/** The host's: `gh` against github.com, bounded and remembered. */
export const hostParentOf: ParentOf = cachedParentOf(ghParentOf(execGh));

/**
 * Whether `origin` is a fork of `upstream`'s repository, from `remotes`
 * (name to URL); null when it is not, `upstream` is `origin`, either is not
 * on GitHub, or GitHub cannot say.
 */
export async function findFork(
  remotes: ReadonlyMap<string, string>,
  upstream: string,
  parentOf: ParentOf,
  signal: AbortSignal,
): Promise<Fork | null> {
  if (upstream === "origin") return null;
  const project = githubRepo(remotes.get(upstream) ?? null);
  const origin = githubRepo(remotes.get("origin") ?? null);
  if (!project || !origin) return null;
  const parent = await parentOf(origin, signal);
  return parent && sameRepo(parent.repo, project)
    ? { fork: "origin", upstream, defaultBranch: parent.defaultBranch }
    : null;
}

/**
 * Asks GitHub about the checkout's `origin` ahead of a write, so the write,
 * once it holds the repository's write queue, finds the answer remembered
 * and never waits on GitHub there. Asks only when `origin` is on GitHub and
 * another remote could be its parent.
 */
export async function primeFork(
  cwd: string,
  parentOf: ParentOf,
  signal: AbortSignal,
): Promise<void> {
  const remotes = remotesOf(await configValues(cwd, `^${REMOTE_URLS}$`, signal));
  const origin = githubRepo(remotes.get("origin") ?? null);
  const others = [...remotes].filter(([name, url]) => name !== "origin" && githubRepo(url));
  if (origin && others.length > 0) await parentOf(origin, signal);
}
