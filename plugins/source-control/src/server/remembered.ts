/**
 * The last Change of a thread whose checkout is gone. bb removes a crew
 * thread's worktree after handoff, but its pull request is still on GitHub,
 * so the thread's list row keeps showing it, read by the Change's key with
 * no checkout.
 *
 * The forge read remembers a thread's Change, with its checkout's host,
 * whenever it finds one (forge-read.ts). Only another Change replaces it: a
 * read on no branch, as after a detached handoff, leaves it. A thread never
 * read on a checkout takes the Change its project's GitHub repository has on
 * the branch bb recorded for its environment, when that branch has a cached
 * read; that inference lasts only while the evidence identifies one head
 * owner. With no repository, nothing. A merged pull request is not read
 * again.
 *
 * Its pull request is read on the server and the remembered host only: a
 * machine that read the repository last, or any other checkout's host, can
 * be asleep, and must not hold this thread's read up.
 */
import { Effect } from "effect";
import { isInternalBranch, type ThreadChange } from "../core/change.ts";
import type { ChangeKey, Repo } from "../core/ids.ts";
import { parseChangeKey } from "../core/review.ts";
import { rememberedStatus, threadStatus, type ThreadStatus } from "../core/status.ts";
import { boundedCache } from "./bounded-cache.ts";
import type { ForgeHost } from "./forge-sites.ts";
import type { RecordedEnvironment } from "./placement.ts";
import { FACET_CACHE_MAX, type Store } from "./store.ts";

export function createRemembered(deps: {
  store: Store;
  announce: (threadIds: Iterable<string>) => void;
  /** Whether the Change's pull request is due another read. */
  forgeDue: (key: ChangeKey, hostId: string) => boolean;
  /** Read the Change's pull request on the server and `host` only. */
  readForge: (key: ChangeKey, host: ForgeHost) => Effect.Effect<void>;
  /** The project's GitHub repository, null when absent, or undefined when BB could not answer. */
  projectRepo: (projectId: string) => Effect.Effect<Repo | null | undefined>;
  forgeHost: (hostId: string) => Effect.Effect<ForgeHost>;
  now: () => number;
  /** How long a list row trusts its last look before asking bb and GitHub again. */
  glanceMs: number;
}) {
  const { store } = deps;
  /** Threads shown a remembered Change: told of its reads, never counted among its owners. */
  const showing = new Map<ChangeKey, Set<string>>();
  /** Reverse mapping so branch changes or deletions evict stale `showing` entries cleanly. */
  const threadShowing = new Map<string, ChangeKey>();
  /** Inferred Changes also depend on forge reads of sibling forks of their branch. */
  const inferenceReaders = new Map<string, Set<string>>();
  const threadInference = new Map<string, string>();
  const identity = ({ owner, name }: Repo, branch: string) => JSON.stringify([owner, name, branch]);
  /** When each thread with no checkout was last definitively resolved. */
  const lookedAt = boundedCache<string, number>(FACET_CACHE_MAX);

  const dropShowing = (threadId: string) => {
    const prev = threadShowing.get(threadId);
    if (!prev) return;
    threadShowing.delete(threadId);
    const set = showing.get(prev);
    if (!set) return;
    set.delete(threadId);
    if (set.size === 0) showing.delete(prev);
  };

  const dropInference = (threadId: string) => {
    const prev = threadInference.get(threadId);
    if (!prev) return;
    threadInference.delete(threadId);
    const set = inferenceReaders.get(prev);
    if (!set) return;
    set.delete(threadId);
    if (set.size === 0) inferenceReaders.delete(prev);
  };

  const setShowing = (threadId: string, key: ChangeKey) => {
    if (threadShowing.get(threadId) === key) return;
    dropShowing(threadId);
    threadShowing.set(threadId, key);
    const threads = showing.get(key) ?? new Set<string>();
    threads.add(threadId);
    showing.set(key, threads);
  };

  const setInferenceReader = (threadId: string, branchId: string) => {
    if (threadInference.get(threadId) === branchId) return;
    dropInference(threadId);
    threadInference.set(threadId, branchId);
    const readers = inferenceReaders.get(branchId) ?? new Set<string>();
    readers.add(threadId);
    inferenceReaders.set(branchId, readers);
  };

  /**
   * Whether a GitHub Change is on a branch that is never a thread's work: a
   * leftover GitButler branch, or its repository's own default branch, whose
   * pull request, such as `main` into a release branch, is no thread's.
   */
  function nobodys(parsed: Extract<ReturnType<typeof parseChangeKey>, { kind: "gh" }>) {
    if (isInternalBranch(parsed.branch)) return true;
    if (parsed.headOwner.toLowerCase() !== parsed.repo.owner.toLowerCase()) return false;
    return store.isOwnDefault(parsed.repo, parsed.branch);
  }

  /** The thread's remembered GitHub Change, noting that the thread shows it. */
  function last(threadId: string) {
    const remembered = store.lastChange(threadId);
    const parsed = remembered ? parseChangeKey(remembered.key) : null;
    if (!remembered || parsed?.kind !== "gh" || nobodys(parsed)) {
      dropShowing(threadId);
      dropInference(threadId);
      return null;
    }
    if (remembered.inferred) {
      const { repo, branch } = parsed;
      setInferenceReader(threadId, identity(repo, branch));
      if (store.knownBranchChange(repo, branch, remembered.key) !== remembered.key) {
        dropShowing(threadId);
        return null;
      }
    } else {
      dropInference(threadId);
    }
    setShowing(threadId, remembered.key);
    return { ...remembered, branch: parsed.branch };
  }

  /**
   * A thread never read on a checkout: its project's Change on the recorded
   * branch, if that branch was read. Returns false when BB could not answer
   * for the project so the caller does not stamp `lookedAt`.
   */
  const recover = Effect.fnUntraced(function* (threadId: string, recorded: RecordedEnvironment) {
    const prior = store.lastChange(threadId);
    const parsed = prior?.inferred ? parseChangeKey(prior.key) : null;
    if (parsed?.kind === "gh" && parsed.branch !== recorded.branchName) {
      dropShowing(threadId);
      dropInference(threadId);
      if (store.forgetInference(threadId)) deps.announce([threadId]);
    }
    const repo = yield* deps.projectRepo(recorded.projectId);
    if (repo === undefined) return false;
    const sameBranch =
      repo &&
      parsed?.kind === "gh" &&
      identity(repo, recorded.branchName) === identity(parsed.repo, parsed.branch);
    // A Change on the repository's own default branch may be remembered here: `last` never shows it.
    const key = repo
      ? store.knownBranchChange(repo, recorded.branchName, sameBranch ? prior?.key : undefined)
      : null;
    if (!key) {
      dropShowing(threadId);
      dropInference(threadId);
      if (store.forgetInference(threadId)) deps.announce([threadId]);
      return true;
    }
    const host =
      prior?.host.hostId === recorded.hostId ? prior.host : yield* deps.forgeHost(recorded.hostId);
    if (store.rememberChange(threadId, key, host, true)) deps.announce([threadId]);
    return true;
  });

  return {
    /** Threads showing this Change from memory. */
    *threadsOf(key: ChangeKey): Iterable<string> {
      yield* showing.get(key) ?? [];
      const parsed = parseChangeKey(key);
      if (parsed?.kind === "gh")
        yield* inferenceReaders.get(identity(parsed.repo, parsed.branch)) ?? [];
    },
    /** Clears reverse mappings and look timestamp when a thread is deleted. */
    forget(threadId: string): void {
      lookedAt.delete(threadId);
      dropShowing(threadId);
      dropInference(threadId);
    },
    /** The thread's compact row: its remembered Change when it has no checkout. */
    status(threadId: string, row: ThreadChange): ThreadStatus {
      const change = row.state === "none" ? last(threadId) : null;
      return change
        ? rememberedStatus(change.key, change.branch, store.forge(change.key, change.host.hostId))
        : threadStatus(row);
    },
    /** The remembered Change, when this is its pull request. */
    linked(threadId: string, number: number) {
      const change = last(threadId);
      const read = change && store.forge(change.key, change.host.hostId).read;
      return read?.value?.number === number ? change : null;
    },
    /** Whether a list row should resolve the thread again. */
    due(threadId: string): boolean {
      const at = lookedAt.get(threadId);
      return at === undefined || deps.now() - at >= deps.glanceMs;
    },
    /** The thread has no checkout: read its remembered Change's pull request when due (or forced). */
    read: Effect.fnUntraced(function* (
      threadId: string,
      recorded: RecordedEnvironment | null,
      options?: { force?: boolean },
    ) {
      let definitive = true;
      if (recorded && (store.lastChange(threadId)?.inferred ?? true)) {
        definitive = yield* recover(threadId, recorded);
      }
      if (definitive) lookedAt.set(threadId, deps.now());
      const change = last(threadId);
      if (!change || store.forge(change.key).read?.value?.state === "merged") return;
      if (options?.force || deps.forgeDue(change.key, change.host.hostId))
        yield* deps.readForge(change.key, change.host);
    }),
  };
}
