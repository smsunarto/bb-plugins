// The plugin's server: yoji's task functions on the plugin's own SQLite database, behind one RPC contract.
import { experimental_PluginRpcRefusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import { RECENT_TRASH, workspaceRpcContract } from "./contract";
import { changes, init, snapshot } from "./data";
import { beforeMigrations, Docs, MIGRATIONS, type WriteLimits } from "./docs";
import { EditConflict, ReplayRefused, runOps, TaskGone, WorkspaceError } from "./lib";
import * as projects from "./projects";
import * as tags from "./tags";
import {
  finishUndo,
  keepStaleUndo,
  redoUndo,
  restoreEntries,
  STALE_UNDO,
  staleUndo,
  untrash,
  type Trashed,
} from "./undo";
import type { UndoBefore, UndoEntry } from "./validators";
import { RESTORE_LIMIT } from "../shared/limits";
import { plain } from "../shared/plain";
import { CHANGED_CHANNEL } from "../shared/realtime";

export function createWorkspace(db: Docs["db"], limits?: WriteLimits) {
  const docs = new Docs(db, limits);
  docs.transaction(() => init(docs));
  /** Runs `fn` with `wid` as the writer its versions and tombstones name (Docs.writer). */
  const as = <R>(wid: string | undefined, fn: () => R): R => {
    docs.writer = wid ?? null;
    try {
      return fn();
    } finally {
      docs.writer = null;
    }
  };
  /**
   * Runs `fn` as one transaction under write id `wid`. The first run's result is kept with the id; a request naming it
   * again (a resend whose first reply was lost) gets that result back and writes nothing, so it learns the revisions
   * its first run left rather than later ones. A replay whose result wasn't kept, or an id too old to tell whether it
   * ran (Docs.expired), is refused as a conflict rather than run again: a delete sent long ago must not land twice.
   */
  const once = <R>(wid: string | undefined, fn: () => R): R =>
    as(wid, () =>
      plain(
        docs.transaction(() => {
          if (wid === undefined) return fn();
          const seen = docs.replayOf(wid);
          if (seen === null)
            throw new ReplayRefused(
              "This change was sent before, and what it did is no longer known; read the task again",
            );
          if (seen) return seen.result as R;
          const r = fn();
          docs.claimWrite(wid, r);
          return r;
        }),
      ),
    );
  /**
   * Runs a write and answers with its result, its finished undo entries, the revision it left and the field revisions of
   * each task whose text it wrote (a save's reply carries its own revision).
   */
  const write = <R extends { undo: UndoBefore[] }>(fn: () => R, wid?: string) =>
    once(wid, () => {
      const r = fn();
      const undo = finishUndo(docs, r.undo);
      // An action undo couldn't put back is refused before it lands (the throw rolls the transaction back).
      if (undo.length > RESTORE_LIMIT)
        throw new WorkspaceError(
          `This would change ${undo.length} items at once; one undoable change can touch at most ${RESTORE_LIMIT}`,
        );
      if (wid !== undefined) docs.advance();
      return { ...r, undo, revision: docs.revision(), versions: docs.textRevisions() };
    });
  const restoreWrite = (entries: UndoEntry[], wid?: string) => {
    // An Undo a page opened before subtask ids held: refused, its text kept in Recently removed (committed first).
    const stale =
      (wid === undefined || docs.replayOf(wid) === undefined) && staleUndo(docs, entries);
    if (stale && stale.length) {
      as(undefined, () => docs.transaction(() => keepStaleUndo(docs, stale)));
      throw new EditConflict(STALE_UNDO);
    }
    return once(wid, () => {
      const { revs, trashed } = restoreEntries(docs, entries);
      if (wid !== undefined) docs.advance();
      return { revision: docs.revision(), revs, trashed, versions: docs.textRevisions() };
    });
  };
  return {
    docs,
    snapshot: () => plain(snapshot(docs)),
    changes: (since: number) => plain(changes(docs, since)),
    run: (op: Parameters<typeof runOps>[1][number], wid?: string) =>
      write(() => runOps(docs, [op]), wid),
    batch: (ops: Parameters<typeof runOps>[1], wid?: string) => write(() => runOps(docs, ops), wid),
    restore: restoreWrite,
    /** Redoes undo `of` from the copies it kept on the server; undoing that is a step like any write's. */
    redo: (of: string, wid?: string) => write(() => redoUndo(docs, of), wid),
    /** Puts back what undo moved to the trash; undoing that moves it there again. */
    untrash: (items: Trashed[], wid?: string) => write(() => untrash(docs, items), wid),
    /** The latest removed or replaced copies, for "Recently removed". */
    trash: (input?: { q?: string; before?: number } | null) =>
      plain(docs.searchTrash({ ...input, limit: RECENT_TRASH })),
    project: (call: Parameters<typeof callProject>[1]) => write(() => callProject(docs, call)),
    tag: (call: Parameters<typeof callTag>[1]) => write(() => callTag(docs, call)),
  };
}

type Call =
  | { kind: "create"; name: string; color: string }
  | { kind: "update"; id: string; name?: string; color?: string; order?: number }
  | { kind: "remove"; id: string };

function callProject(docs: Docs, call: Call): { id?: string; undo: UndoBefore[] } {
  if (call.kind === "create") return projects.create(docs, call);
  if (call.kind === "update") return projects.update(docs, call);
  return projects.remove(docs, call);
}

function callTag(docs: Docs, call: Call): { id?: string; undo: UndoBefore[] } {
  if (call.kind === "create") return tags.create(docs, call);
  if (call.kind === "update") return tags.update(docs, call);
  return tags.remove(docs, call);
}

export default function plugin(bb: BbPluginApi): void {
  const db = bb.storage.database();
  beforeMigrations(db);
  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  /** Tells every window the store moved on, then answers; a refusal keeps its message for the person. */
  const publish = <R extends { revision: number }>(fn: () => R): R => {
    try {
      const r = fn();
      bb.realtime.publish(CHANGED_CHANNEL, { revision: r.revision });
      return r;
    } catch (e) {
      if (e instanceof WorkspaceError)
        throw new experimental_PluginRpcRefusal({
          code:
            e instanceof EditConflict
              ? "conflict"
              : e instanceof TaskGone
                ? "not_found"
                : "invalid",
          message: e.message,
          ...(e instanceof ReplayRefused ? { issues: e.issues } : {}),
        });
      throw e;
    }
  };
  bb.rpc.register(workspaceRpcContract, {
    snapshot: () => ws.snapshot(),
    changes: ({ since }) => ws.changes(since),
    run: ({ op, wid }) => publish(() => ws.run(op, wid)),
    batch: ({ ops, wid }) => publish(() => ws.batch(ops, wid)),
    restore: ({ entries, wid }) => publish(() => ws.restore(entries, wid)),
    redo: ({ of, wid }) => publish(() => ws.redo(of, wid)),
    untrash: ({ items, wid }) => publish(() => ws.untrash(items, wid)),
    trash: (input) => ws.trash(input),
    project: ({ call }) => publish(() => ws.project(call)),
    tag: ({ call }) => publish(() => ws.tag(call)),
  });
}
