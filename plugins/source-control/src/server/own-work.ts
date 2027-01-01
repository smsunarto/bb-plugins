/**
 * Whether a shared checkout's work is a thread's own. Several threads can
 * work in a checkout bb did not make for one of them, such as a project's
 * own folder, so what is there says nothing about who did it. What the
 * thread did does (thread-did.ts): the branch checked out is the thread's
 * once it made that branch, made a commit on it, or edited a file still
 * uncommitted there. A checkout bb made for a thread is always its own.
 *
 * The answer is worked out from the store whenever it is asked for, so a
 * branch that leaves and comes back needs nothing read again. Only the
 * thread's new log events are ever read, from bb itself: no call to a host
 * or to GitHub.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect, Semaphore } from "effect";
import { findBranch, isDefaultBranch, type WorkspaceValue } from "../core/change.ts";
import { parseChangeKey } from "../core/review.ts";
import type { Share } from "./shared.ts";
import type { Store, ThreadWork } from "./store.ts";
import { DID_NOTHING, withEvents, type Did } from "./thread-did.ts";

/** What a thread that did no work in a shared checkout says of it. */
export const NOTHING_OWN = "This thread has no branch of its own here.";

/** bb's most events in one answer. */
const PAGE = 100;
/** Pages read before what they said is stored, so a long log that fails keeps what it had. */
const PAGES_PER_READ = 20;
const PAGE_DEADLINE = "10 seconds";
/** Long logs read at once. A thread's first page never waits for one. */
const CONCURRENT_LONG_LOGS = 2;
const MAX_OWN_BRANCHES = 200;

/** What a thread shows of its checkout: its work, nothing, or not known yet. */
export type Shown = "work" | "nothing" | "unknown";

type Folder = { hostId: string; path: string };
const isOwn = (work: ThreadWork, at: Folder, branch: string) =>
  work.own.some((own) => own.branch === branch && own.path === at.path && own.hostId === at.hostId);

/** Whether anything is checked out here that someone could have done: a clean default branch is nobody's. */
function holdsWork(workspace: WorkspaceValue): boolean {
  const name = workspace.checkedOut;
  const branch = findBranch(workspace, name);
  return (
    (name !== null && !isDefaultBranch(workspace, name)) ||
    workspace.uncommitted.length > 0 ||
    workspace.moreUncommitted > 0 ||
    (branch !== null && branch.commits.length > 0)
  );
}

/** Whether the branch checked out in `workspace` holds something the thread did. */
export function didThis(did: Did, workspace: WorkspaceValue, folder: string): boolean {
  const name = workspace.checkedOut;
  if (name !== null && !isDefaultBranch(workspace, name) && did.branches.includes(name))
    return true;
  const commits = findBranch(workspace, name)?.commits ?? [];
  if (did.commits.some((made) => commits.some(({ id }) => id.startsWith(made)))) return true;
  if (workspace.uncommitted.length === 0) return false;
  const files = new Set(did.files);
  // The folder can be reached by another path than the one git names.
  const roots = new Set([workspace.path, folder].filter(Boolean));
  return workspace.uncommitted.some(({ path }) =>
    [...roots].some((root) => files.has(`${root.replace(/\/+$/, "")}/${path}`)),
  );
}

type Reads = Pick<Store, "placement" | "threadWork" | "local" | "branch">;

/** The last answer for each stored record, while the checkout's read is the same one. */
const answers = new WeakMap<
  ThreadWork,
  { workspace: WorkspaceValue; path: string; did: boolean }
>();

/** From the store alone, so every client and a restarted bb get the same answer. */
export function shownOf(store: Reads, threadId: string): Shown {
  const where = store.placement(threadId);
  if (where?.state !== "checkout" || where.shared === false) return "work";
  const { placement, shared } = where;
  const workspace = store.local(placement.hostId, placement.path).read?.value;
  if (!shared || !workspace) return "unknown";
  if (workspace.checkedOut === null) return "nothing";
  const work = store.threadWork(threadId);
  if (work && isOwn(work, placement, workspace.checkedOut)) return "work";
  if (!holdsWork(workspace)) return "nothing";
  if (!work || work.seq === null) return "unknown";
  let answer = answers.get(work);
  if (answer?.workspace !== workspace || answer.path !== placement.path) {
    answer = {
      workspace,
      path: placement.path,
      did: didThis(work.did, workspace, placement.path),
    };
    answers.set(work, answer);
  }
  if (answer.did) return "work";
  return work.behind ? "unknown" : "nothing";
}

/** The branch a thread's work is on: in a shared checkout, the one checked out while that is its own. */
export function branchOf(store: Reads, threadId: string): string | null {
  const where = store.placement(threadId);
  if (where?.state !== "checkout") return null;
  if (where.shared === false) return store.branch(threadId);
  if (shownOf(store, threadId) !== "work") return null;
  const { hostId, path } = where.placement;
  return store.local(hostId, path).read?.value.checkedOut ?? null;
}

export function createOwnWork(deps: { bb: BbPluginApi; store: Store; share: Share }) {
  const { bb, store, share } = deps;
  const longLogs = Semaphore.makeUnsafe(CONCURRENT_LONG_LOGS);
  /** Threads whose log was asked for since its last read began. */
  const asked = new Set<string>();
  const includePRs = new Set<string>();

  const page = (threadId: string, after: number | null) =>
    Effect.tryPromise((signal) =>
      bb.sdk.threads.events.list({
        threadId,
        types: ["item/completed"],
        order: "asc",
        limit: PAGE,
        ...(after === null ? {} : { afterSeq: after }),
        signal,
      }),
    ).pipe(Effect.timeout(PAGE_DEADLINE));

  /** The thread's shared folder now and what was last read there, or null. */
  const folderOf = (threadId: string) => {
    const where = store.placement(threadId);
    if (where?.state !== "checkout" || !where.shared) return null;
    const { hostId, path } = where.placement;
    const workspace = store.local(hostId, path).read?.value;
    return workspace ? { hostId, path, workspace } : null;
  };

  /**
   * A branch once matched stays the thread's: what matched it, such as an
   * uncommitted file, can go. A default branch never does, as everyone's work
   * passes over it. Called whenever a read of its log or its checkout lands,
   * the only times the answer can change.
   */
  const keepOwn = (threadId: string): void => {
    const at = folderOf(threadId);
    const branch = at?.workspace.checkedOut;
    const work = store.threadWork(threadId);
    const shown = shownOf(store, threadId);
    if (!at || !branch || !work || shown === "unknown") return;
    const { hostId, path, workspace } = at;
    if (shown === "work" && !isDefaultBranch(workspace, branch) && !isOwn(work, at, branch))
      store.updateThreadWork(threadId, {
        own: [...work.own, { hostId, path, branch }].slice(-MAX_OWN_BRANCHES),
      });
    if (!work.early || work.seq === null) return;
    // Remembered from this checkout before bb asked whose work was there. One for
    // another branch may be the thread's own, so it stays.
    const change = store.lastChange(threadId);
    const key = change ? parseChangeKey(change.key) : null;
    if (shown === "nothing" && key?.kind === "gh" && key.branch === branch)
      store.forgetChange(threadId);
    store.updateThreadWork(threadId, { early: false });
  };

  /** The folder, while the log can change what the thread shows there. */
  const folderToRead = (threadId: string) => {
    const at = folderOf(threadId);
    if (!at || shownOf(store, threadId) === "work") return null;
    const known = store.threadWork(threadId)?.seq ?? null;
    return known !== null || holdsWork(at.workspace) ? at : null;
  };

  /** Reads this many pages of the log after what is stored, and stores what they said: all of it, or none. */
  const readPages = Effect.fnUntraced(function* (
    threadId: string,
    folder: string,
    most: number,
    forPRs = false,
  ) {
    const before = store.threadWork(threadId);
    let did = before?.did ?? DID_NOTHING;
    let seq = before?.seq ?? null;
    let behind = true;
    for (let pages = 0; behind && pages < most; pages++) {
      const events = yield* page(threadId, seq);
      const last = events.at(-1)?.seq ?? seq ?? 0;
      if (events.length > 0 && last <= (seq ?? -1))
        return yield* Effect.fail(new Error("bb gave events it was asked to leave out"));
      did = withEvents(did, events, folder);
      seq = last;
      behind = events.length === PAGE;
    }
    if (!folder) {
      // A later placement must still see relative edits from these same events.
      const prior = before?.did ?? DID_NOTHING;
      store.updateThreadWork(threadId, { did: { ...prior, publications: did.publications } });
      return;
    }
    if (!forPRs && !folderOf(threadId)) return;
    store.updateThreadWork(threadId, { did, seq, behind });
    keepOwn(threadId);
  });

  const readLog = Effect.fnUntraced(function* (threadId: string) {
    // A managed checkout needs no log to identify its current branch. Sharing a
    // stack still needs writes to other PRs and checkouts in the same thread.
    if (includePRs.delete(threadId)) {
      const where = store.placement(threadId);
      const path = where?.state === "checkout" ? where.placement.path : "";
      if (!path) return yield* longLogs.withPermit(readPages(threadId, path, Infinity, true));
      do {
        yield* longLogs.withPermit(readPages(threadId, path, PAGES_PER_READ, true));
      } while (store.threadWork(threadId)?.behind);
      return;
    }
    let at = folderToRead(threadId);
    if (!at) return;
    yield* readPages(threadId, at.path, 1);
    while (store.threadWork(threadId)?.behind && (at = folderToRead(threadId)))
      yield* longLogs.withPermit(readPages(threadId, at.path, PAGES_PER_READ));
  });

  return {
    keepOwn,
    /**
     * Read what the thread did since its log was last read; nothing while that
     * cannot change what it shows. One read runs per thread: whoever asks
     * meanwhile gets one more after it, for what was logged since it began.
     * Fails when bb cannot serve the log, keeping what was stored.
     */
    catchUp: (threadId: string, forPRs = false) =>
      Effect.suspend(() => {
        if (forPRs) includePRs.add(threadId);
        asked.add(threadId);
        return share(
          `own-work:${threadId}`,
          Effect.gen(function* () {
            while (asked.delete(threadId)) yield* readLog(threadId);
          }),
        );
      }),
  };
}

export type OwnWork = ReturnType<typeof createOwnWork>;
