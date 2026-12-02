// The plugin's server: yoji's task functions on the plugin's own SQLite database, behind one RPC contract.
import { experimental_PluginRpcRefusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import { workspaceRpcContract } from "./contract";
import { changes, init, snapshot } from "./data";
import { Docs, MIGRATIONS } from "./docs";
import { EditConflict, runOps, TaskGone, WorkspaceError } from "./lib";
import * as projects from "./projects";
import * as tags from "./tags";
import { finishUndo, restoreEntries } from "./undo";
import type { UndoBefore, UndoEntry } from "./validators";
import { RESTORE_LIMIT } from "../shared/limits";
import { plain } from "../shared/plain";
import { CHANGED_CHANNEL } from "../shared/realtime";

export function createWorkspace(db: Docs["db"]) {
  const docs = new Docs(db);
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
  /** Runs a write as one transaction and answers with its result, its finished undo entries and the revision it left. */
  const write = <R extends { undo: UndoBefore[] }>(
    fn: () => R,
    wid?: string,
  ): Omit<R, "undo"> & { undo: UndoEntry[]; revision: number } =>
    as(wid, () =>
      plain(
        docs.transaction(() => {
          // A resent request (its write id already applied) writes nothing again.
          if (wid !== undefined && !docs.claimWrite(wid))
            return { undo: [], revision: docs.revision() } as unknown as Omit<R, "undo"> & {
              undo: UndoEntry[];
              revision: number;
            };
          const r = fn();
          const undo = finishUndo(docs, r.undo);
          // An action undo couldn't put back is refused before it lands (the throw rolls the transaction back).
          if (undo.length > RESTORE_LIMIT)
            throw new WorkspaceError(
              `This would change ${undo.length} items at once; one undoable change can touch at most ${RESTORE_LIMIT}`,
            );
          return { ...r, undo, revision: docs.revision() };
        }),
      ),
    );
  const restoreWrite = (entries: UndoEntry[], wid?: string) =>
    as(wid, () =>
      plain(
        docs.transaction(() => {
          if (wid !== undefined && !docs.claimWrite(wid))
            return {
              revision: docs.revision(),
              revs: entries.map((e) => docs.rowRev(e.table, e.id)),
            };
          const revs = restoreEntries(docs, entries);
          return { revision: docs.revision(), revs };
        }),
      ),
    );
  return {
    docs,
    snapshot: () => plain(snapshot(docs)),
    changes: (since: number) => plain(changes(docs, since)),
    run: (op: Parameters<typeof runOps>[1][number], wid?: string) =>
      write(() => runOps(docs, [op]), wid),
    batch: (ops: Parameters<typeof runOps>[1], wid?: string) => write(() => runOps(docs, ops), wid),
    restore: restoreWrite,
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
    project: ({ call }) => publish(() => ws.project(call)),
    tag: ({ call }) => publish(() => ws.tag(call)),
  });
}
