/**
 * Whether a checkout is a fork, as GitHub says, never from the shape of its
 * config: "clone the project, then add your fork" and "clone your fork,
 * then add the project" leave the same config, and only GitHub knows which
 * repository is the fork. A checkout is a fork only when the GitHub
 * repository of `origin` has a parent, and that parent is the repository of
 * the remote the default (target) branch tracks. No other remote is ever
 * taken for the fork. When `origin` is missing or not on GitHub, it is not
 * one. When GitHub cannot say, the host compares the last definite answer
 * it remembered (`cachedParentOf`) with the tracked repository as usual; a
 * remembered null or an empty cache yields no fork match.
 *
 * That carry-over is deliberate: while `gh` cannot answer, a write still
 * applies the fork rule as GitHub last answered it, rather than dropping
 * it. The rule redirects only the branches it matches: the default branch
 * that answer names. Such a
 * redirect can only add `origin`, the user's own repository, under the
 * branch's own name: never the upstream project, another remote, or another
 * branch's name. A branch the rule does not match follows ordinary routing,
 * the upstream it tracks included; so after the parent renames its default
 * branch, the fork's new default branch publishes as it would on base until
 * GitHub answers again.
 *
 * The cost is a stale "fork": a repository since detached, or a branch
 * still named as the parent's old default, keeps being redirected to
 * `origin` while GitHub cannot say, for as long as the host process runs
 * (the cache is in memory), and the `branch.<b>.pushRemote` or
 * `branch.<b>.remote` written meanwhile outlives the cache. While GitHub
 * answers, a stale answer lasts at most `KNOWN_MS`.
 */
import { execGh } from "../forge/exec-gh.ts";
import type { Exec } from "../forge/github.ts";
import { githubRepo, sameRepo, type Repo } from "../core/ids.ts";

/** A fork's parent: the upstream project, and its default branch. */
export type ForgeParent = { repo: Repo; defaultBranch: string };

/**
 * GitHub's answer for a repository: its parent, null when it has none,
 * undefined when GitHub could not say.
 */
export type ParentOf = (repo: Repo, signal: AbortSignal) => Promise<ForgeParent | null | undefined>;

/** `origin` is a fork of `upstream`'s repository, whose default branch is `defaultBranch`. */
export type Fork = { upstream: string; defaultBranch: string };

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
/** How long a definite answer stands before GitHub is asked again: a project can rename its default branch, or a fork its parent. */
export const KNOWN_MS = 60 * 60_000;
/** How long an answer GitHub refused (not found, no access) stands before it is asked again. */
export const UNKNOWN_MS = 60_000;
/** How long a question that ran out of time stands, so writes in a row while offline wait once. */
export const RETRY_MS = 10_000;

/** What is remembered of a repository: GitHub's last definite answer, if any, and when to ask again. */
type Entry = { answer: ForgeParent | null | undefined; until: number };

/**
 * The forge, two ways: `ask` puts a question to it when its answer is due
 * for asking again; `known` only reads what is remembered, and never waits.
 */
export type Forge = { ask: ParentOf; known: ParentOf };

const keyOf = (repo: Repo) => `${repo.owner}/${repo.name}`.toLowerCase();

/**
 * `inner`, bounded to `LOOKUP_MS` and remembered. Its last definite answer
 * stands until a newer definite one replaces it; a question that cannot say
 * never erases it. How long since the last question decides only when
 * GitHub is asked again: `KNOWN_MS` after a definite answer, `UNKNOWN_MS`
 * after a refusal, `RETRY_MS` after a timeout. Callers asking at once share
 * one question, and one who has already given up starts none. A caller that
 * gives up stops waiting with what is remembered; the question runs on to
 * its own bound, so no caller's cancel is remembered. `known` answers with
 * the last definite answer, whatever its age, and undefined ("GitHub cannot
 * say") when there is none. So while GitHub cannot say, a definite answer
 * older than `KNOWN_MS` is still the answer, for the life of this cache
 * (see the top of this file for what a stale one can do).
 */
export function cachedParentOf(
  inner: ParentOf,
  {
    now = Date.now,
    timeoutMs = LOOKUP_MS,
    retryMs = RETRY_MS,
  }: { now?: () => number; timeoutMs?: number; retryMs?: number } = {},
): Forge {
  const answers = new Map<string, Entry>();
  const asking = new Map<string, Promise<ForgeParent | null | undefined>>();
  const start = (key: string, repo: Repo) => {
    const bound = AbortSignal.timeout(timeoutMs);
    let onTimeout = () => {};
    const timedOut = new Promise<undefined>((resolve) => {
      onTimeout = () => resolve(undefined);
      bound.addEventListener("abort", onTimeout, { once: true });
    });
    const question = Promise.race([inner(repo, bound), timedOut])
      .then((said) => {
        const life = said !== undefined ? KNOWN_MS : bound.aborted ? retryMs : UNKNOWN_MS;
        const answer = said !== undefined ? said : answers.get(key)?.answer;
        answers.set(key, { answer, until: now() + life });
        return answer;
      })
      .finally(() => {
        bound.removeEventListener("abort", onTimeout);
        if (asking.get(key) === question) asking.delete(key);
      });
    asking.set(key, question);
    return question;
  };
  return {
    ask: (repo, signal) => {
      const key = keyOf(repo);
      const entry = answers.get(key);
      if (entry && now() < entry.until) return Promise.resolve(entry.answer);
      if (signal.aborted) return Promise.resolve(entry?.answer);
      const question = asking.get(key) ?? start(key, repo);
      let onAbort = () => {};
      const aborted = new Promise<ForgeParent | null | undefined>((resolve) => {
        onAbort = () => resolve(answers.get(key)?.answer);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      return Promise.race([question, aborted]).finally(() => {
        signal.removeEventListener("abort", onAbort);
      });
    },
    known: (repo) => Promise.resolve(answers.get(keyOf(repo))?.answer),
  };
}

/**
 * The host's: `gh` against github.com, bounded and remembered. A write asks
 * before it takes the repository's write queue (`primed`), so no write in
 * the queue runs `gh`.
 */
export const hostForge: Forge = cachedParentOf(ghParentOf(execGh));

/**
 * One write's view of `forge`. `ask`, before the write takes the
 * repository's write queue, asks and keeps each answer it gives; `answered`,
 * inside the queue, gives back those same answers without asking again, and
 * undefined ("GitHub cannot say") for a repository `ask` was not asked
 * about, such as one `origin` was re-pointed to while the write waited. So
 * the write acts only on what its own question found, however long it
 * waited, and never on an older answer it did not ask for.
 */
export function primed(forge: Forge): { ask: ParentOf; answered: ParentOf } {
  const answers = new Map<string, ForgeParent | null | undefined>();
  return {
    ask: async (repo, signal) => {
      const answer = await forge.ask(repo, signal);
      answers.set(keyOf(repo), answer);
      return answer;
    },
    answered: (repo) => Promise.resolve(answers.get(keyOf(repo))),
  };
}

/**
 * Whether `origin` is a fork of `upstream`'s repository, from `remotes`
 * (name to URL); null when it is not, `upstream` is `origin`, either is not
 * on GitHub, or `parentOf` cannot say. The host's `parentOf` says what
 * GitHub last said definitely while GitHub cannot (`cachedParentOf`).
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
    ? { upstream, defaultBranch: parent.defaultBranch }
    : null;
}
