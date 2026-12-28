/**
 * Whether a shared checkout's work is a thread's own. Several threads can
 * work in a checkout bb did not make for one of them, such as a project's
 * own folder, so what is there says nothing about who did it. A thread's
 * event log does: the branch checked out is the thread's once an item in its
 * log made a commit on it, changed a file still uncommitted there, or
 * created it. A checkout bb made for a thread is always its own.
 *
 * Judged only against a read of the checkout that some other reader asked
 * for, and only from the events since the last judgement, so it costs no
 * call to a host or to GitHub.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect, Semaphore } from "effect";
import { z } from "zod";
import {
  findBranch,
  isDefaultBranch,
  type Placement,
  type WorkspaceValue,
} from "../core/change.ts";
import { parseChangeKey } from "../core/review.ts";
import type { Share } from "./shared.ts";
import type { Store } from "./store.ts";

/** bb's most events in one answer. */
const PAGE = 100;
/** Threads whose logs are read at once: a long thread's first read takes many pages. */
const CONCURRENT_LOGS = 2;

/** The items that can change a checkout; any other kind fails to parse and is skipped. */
const itemSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("fileChange"),
    status: z.string().optional(),
    changes: z.array(z.object({ path: z.string(), movePath: z.string().optional() })),
  }),
  z.object({
    type: z.literal("commandExecution"),
    command: z.string(),
    aggregatedOutput: z.string().optional(),
  }),
]);
const itemDataSchema = z.object({ item: itemSchema });

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Git's own word for a commit just made: `[branch 1a2b3c4] subject`. */
const COMMIT_MADE = /\[[^\]\n]*\b([0-9a-f]{7,40})\]/g;

/** What one item in a thread's log must match to have made the branch checked out in `workspace`. */
function workMatcher(workspace: WorkspaceValue, folder: string) {
  const name = workspace.checkedOut;
  const branch = findBranch(workspace, name);
  const uncommitted = new Set(workspace.uncommitted.map((file) => file.path));
  const commits = (branch?.commits ?? [])
    .filter(({ subject }) => subject !== "")
    .map((commit) => ({
      id: commit.id,
      // The whole subject, as a message is quoted or written on its own line.
      said: new RegExp(`(?:^|["'\\n])${escaped(commit.subject.replaceAll("\\", ""))}(?:["'\\n]|$)`),
    }));
  const created =
    name === null || isDefaultBranch(workspace, name)
      ? null
      : new RegExp(
          "\\bgit\\b[^;&|\\n]*\\b" +
            "(?:(?:switch|checkout)\\b[^;&|\\n]*\\s-[cCbB]|branch|worktree\\s+add\\b[^;&|\\n]*\\s-[bB])" +
            `\\s+["']?${escaped(name)}(?=["'\\s;&|)]|$)`,
        );

  const isUncommitted = (path: string) => {
    const full = path.startsWith("/") ? path : `${folder}/${path}`;
    return [workspace.path, folder].some(
      (root) => full.startsWith(`${root}/`) && uncommitted.has(full.slice(root.length + 1)),
    );
  };

  /**
   * `early`: the item is from before bb asked whose work this is. Which
   * files a command wrote then cannot be known, so one that names a file
   * still uncommitted counts.
   */
  return (data: unknown, early: boolean): boolean => {
    const parsed = itemDataSchema.safeParse(data);
    if (!parsed.success) return false;
    const { item } = parsed.data;
    if (item.type === "fileChange")
      return (
        item.status === "completed" &&
        item.changes.some(({ path, movePath }) =>
          [path, movePath].some((each) => each !== undefined && isUncommitted(each)),
        )
      );
    // A shell command quoted inside another escapes its quotes.
    const command = item.command.replaceAll("\\", "");
    if (created?.test(command)) return true;
    if (/\bcommit\b/.test(command) && commits.some(({ said }) => said.test(command))) return true;
    for (const [, made] of (item.aggregatedOutput ?? "").matchAll(COMMIT_MADE))
      if (commits.some(({ id }) => id.startsWith(made!))) return true;
    return early && [...uncommitted].some((path) => command.includes(path));
  };
}

/** What a thread shows of its checkout: its work, nothing, or not known yet. */
export type Shown = "work" | "nothing" | "unknown";

/** From the store alone, so every client and a restarted bb get the same answer. */
export function shownOf(
  store: Pick<Store, "placement" | "threadWork" | "local">,
  threadId: string,
): Shown {
  const where = store.placement(threadId);
  if (where?.state !== "checkout" || where.shared === false) return "work";
  const { hostId, path } = where.placement;
  const work = where.shared ? store.threadWork(threadId, where.placement) : null;
  if (!work || work.judgedAt === 0) return "unknown";
  const branch = store.local(hostId, path).read?.value.checkedOut ?? null;
  return branch !== null && work.branches.includes(branch) ? "work" : "nothing";
}

export function createOwnWork(deps: { bb: BbPluginApi; store: Store; share: Share }) {
  const { bb, store } = deps;
  const logs = Semaphore.makeUnsafe(CONCURRENT_LOGS);

  /** Whether an event since `after` made the branch checked out, newest first. */
  const madeSince = Effect.fnUntraced(function* (
    threadId: string,
    after: number,
    matches: ReturnType<typeof workMatcher>,
  ) {
    let beforeSeq: number | undefined;
    while (true) {
      const page = yield* Effect.tryPromise((signal) =>
        bb.sdk.threads.events.list({
          threadId,
          // A command that has started may have done its work already. A log read for the
          // first time can be long, and the next read judges what had only started.
          types: after === 0 ? ["item/completed"] : ["item/started", "item/completed"],
          order: "desc",
          limit: PAGE,
          ...(beforeSeq === undefined ? {} : { beforeSeq }),
          signal,
        }),
      );
      for (const event of page) {
        if (event.createdAt <= after) return false;
        if (matches(event.data, event.createdAt < store.workKnownSince)) return true;
      }
      const oldest = page.at(-1);
      if (!oldest || page.length < PAGE) return false;
      beforeSeq = oldest.seq;
    }
  });

  const rememberedBranch = (threadId: string): string | null => {
    const change = store.lastChange(threadId);
    const key = change ? parseChangeKey(change.key) : null;
    return key?.kind === "gh" ? key.branch : null;
  };

  const judgeNow = (threadId: string, placement: Placement, readFrom: number) =>
    deps.share(
      `own-work:${threadId}`,
      logs.withPermit(
        Effect.gen(function* () {
          const workspace = store.local(placement.hostId, placement.path).read?.value;
          const branch = workspace?.checkedOut;
          if (!workspace || !branch) return;
          const before = store.threadWork(threadId, placement);
          if (before && before.judgedAt >= readFrom) return;
          const branches = before?.branches ?? [];
          const known = branches.includes(branch);
          const made =
            known ||
            (yield* madeSince(
              threadId,
              before?.judgedAt ?? 0,
              workMatcher(workspace, placement.path),
            ));
          store.setThreadWork(threadId, placement, {
            branches: made && !known ? [...branches, branch] : branches,
            judgedAt: readFrom,
          });
          // Remembered from this checkout before bb asked whose work was there. One for
          // another branch may be the thread's own, so it stays.
          if (before?.judgedAt === 0 && !made && rememberedBranch(threadId) === branch)
            store.forgetChange(threadId);
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning(`Could not read what ${threadId} did in its checkout`, error),
          ),
        ),
      ),
    );

  return {
    /**
     * Judge the thread against the checkout's read that began at `readFrom`.
     * Events after that are judged again with the next read, as the read may
     * not hold what they did. A log bb cannot serve leaves the last answer.
     */
    judge: (threadId: string, placement: Placement, readFrom: number) => {
      const judged = judgeNow(threadId, placement, readFrom);
      // It may have joined a judgement against an older read.
      return Effect.andThen(
        judged,
        Effect.suspend(() =>
          (store.threadWork(threadId, placement)?.judgedAt ?? 0) < readFrom ? judged : Effect.void,
        ),
      );
    },
  };
}

export type OwnWork = ReturnType<typeof createOwnWork>;
