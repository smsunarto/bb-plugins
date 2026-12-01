// The plugin's server: yoji's task functions on the plugin's own SQLite database, behind one RPC contract.
import { experimental_PluginRpcRefusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import { workspaceRpcContract } from "./contract";
import { init, snapshot } from "./data";
import { Docs, MIGRATIONS } from "./docs";
import { runOps, WorkspaceError } from "./lib";
import * as projects from "./projects";
import * as tags from "./tags";
import { restoreEntries } from "./undo";
import { CHANGED_CHANNEL } from "../shared/realtime";

/**
 * A result as the RPC sends it: bb refuses an answer holding `undefined` anywhere, and yoji's functions leave optional
 * fields undefined (no task id for an edit, an unset field in an undo entry's document).
 */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export function createWorkspace(db: Docs["db"]) {
  const docs = new Docs(db);
  docs.transaction(() => init(docs));
  /** Runs a write as one transaction and answers with its result and the revision it left. */
  const write = <R extends object>(fn: () => R): R & { revision: number } =>
    plain(docs.transaction(() => ({ ...fn(), revision: docs.revision() })));
  return {
    docs,
    snapshot: () => plain(snapshot(docs)),
    run: (op: Parameters<typeof runOps>[1][number]) => write(() => runOps(docs, [op])),
    batch: (ops: Parameters<typeof runOps>[1]) => write(() => runOps(docs, ops)),
    restore: (entries: Parameters<typeof restoreEntries>[1]) =>
      write(() => restoreEntries(docs, entries)),
    project: (call: Parameters<typeof callProject>[1]) => write(() => callProject(docs, call)),
    tag: (call: Parameters<typeof callTag>[1]) => write(() => callTag(docs, call)),
  };
}

type Call =
  | { kind: "create"; name: string; color: string }
  | { kind: "update"; id: string; name?: string; color?: string; order?: number }
  | { kind: "remove"; id: string };

function callProject(
  docs: Docs,
  call: Call,
): { id?: string; undo: ReturnType<typeof projects.remove>["undo"] } {
  if (call.kind === "create") return projects.create(docs, call);
  if (call.kind === "update") return projects.update(docs, call);
  return projects.remove(docs, call);
}

function callTag(
  docs: Docs,
  call: Call,
): { id?: string; undo: ReturnType<typeof tags.remove>["undo"] } {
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
        throw new experimental_PluginRpcRefusal({ code: "invalid", message: e.message });
      throw e;
    }
  };
  bb.rpc.register(workspaceRpcContract, {
    snapshot: () => ws.snapshot(),
    run: ({ op }) => publish(() => ws.run(op)),
    batch: ({ ops }) => publish(() => ws.batch(ops)),
    restore: ({ entries }) => publish(() => ws.restore(entries)),
    project: ({ call }) => publish(() => ws.project(call)),
    tag: ({ call }) => publish(() => ws.tag(call)),
  });
}
