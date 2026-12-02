// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/data.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// The connection to the plugin's server: the snapshot, ops that apply the shared rules optimistically, and the undo
// stack. yoji's Convex client held the confirmed snapshot and replayed pending optimistic updates over it; here the
// same happens by hand. Each write stays pending, applied over the server's snapshot, until a snapshot at or past the
// revision the write's answer named arrives; an older snapshot never replaces a newer one.
//
// The module keeps its state across page visits, so returning to the page draws the last snapshot at once and
// refreshes behind it. `connect` (called by the page with its RPC client) starts it; nothing runs at import.
import { useSyncExternalStore, type ReactNode } from "react";
import type { WorkspaceBatchOp, WorkspaceOp } from "../../server/contract";
import { t } from "../../shared/i18n";
import { Model } from "../../shared/model";
import { TASK_LIMIT, withinTaskLimit } from "../../shared/limits";
import { opDeps, type Op } from "../../shared/ops";
import {
  applyChanges,
  errorText,
  optimisticOps,
  optimisticProject,
  optimisticTag,
  restoreLocal,
  type BatchOp,
  type OpReturn,
  type ProjectCall,
  type Snap,
  type TagCall,
  type UndoEntry,
  type WorkspaceChanges,
} from "../../shared/sync";
import { invalidateToastUndo, toast } from "./store";

export { errorText, type OpReturn };

/** What the page hands over: its RPC client's calls, typed by the server contract. */
export interface Client {
  snapshot(): Promise<Snap>;
  changes(since: number): Promise<WorkspaceChanges>;
  run(op: WorkspaceOp): Promise<OpReturn & { revision: number }>;
  batch(ops: WorkspaceBatchOp[]): Promise<OpReturn & { revision: number }>;
  restore(entries: UndoEntry[]): Promise<{ revision: number }>;
  project(call: ProjectCall): Promise<{ id?: string; undo: UndoEntry[]; revision: number }>;
  tag(call: TagCall): Promise<{ id?: string; undo: UndoEntry[]; revision: number }>;
}

/** A write not yet in the confirmed snapshot: how it changes a snapshot, and once answered, the revision it reached. */
interface Pending {
  apply: (snap: Snap) => Snap;
  revision?: number;
}

let client: Client | null = null;
let confirmed: Snap | null = null;
let pending: Pending[] = [];
let model = Model.empty();
let conn: { ready: boolean; error: string | null } = { ready: false, error: null };
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

export const getModel = (): Model => model;

/**
 * Whether the server's last confirmed snapshot holds the task, ignoring this page's pending writes; null before the
 * first read. An optimistic removal (a pending delete or undo) isn't the server's answer, so it can't settle a draft.
 */
export function confirmedHas(id: string): boolean | null {
  if (!confirmed) return null;
  if (confirmedIds?.snap !== confirmed)
    confirmedIds = { snap: confirmed, ids: new Set(confirmed.tasks.map((x) => x._id)) };
  return confirmedIds.ids.has(id);
}
let confirmedIds: { snap: Snap; ids: Set<string> } | null = null;
export const useModel = (): Model => useSyncExternalStore(subscribe, getModel);
export { subscribe as subscribeModel };
export const getConn = (): { ready: boolean; error: string | null } => conn;
export const useConn = (): { ready: boolean; error: string | null } =>
  useSyncExternalStore(subscribe, getConn);

/** Rebuilds the model from the confirmed snapshot and every pending write, dropping writes the snapshot already has. */
function rebuild(): void {
  if (!confirmed) return;
  const at = confirmed.revision;
  pending = pending.filter((p) => p.revision === undefined || p.revision > at);
  let snap = confirmed;
  for (const p of pending) {
    try {
      snap = p.apply(snap);
    } catch {
      // A write that no longer applies (its task is gone) shows nothing until the server answers.
    }
  }
  model = new Model(snap);
  emit();
}

/** Called after each read that reached the server. */
const reached = new Set<() => void>();
/**
 * Runs `fn` after each read that reaches the server, as the first one after an outage does (a realtime reconnect or the
 * page coming back reads again); returns a function that stops it.
 */
export function onServerReached(fn: () => void): () => void {
  reached.add(fn);
  return () => void reached.delete(fn);
}

let fetching: Promise<void> | null = null;
let again = false;

/**
 * Fetches the snapshot and keeps it if it's newer than the one held. Calls while one fetch runs coalesce into one more
 * fetch after it, so a burst of change signals costs two reads.
 */
export function refresh(): Promise<void> {
  if (!client) return Promise.resolve();
  if (fetching) {
    again = true;
    return fetching;
  }
  fetching = load(client).finally(() => {
    fetching = null;
    if (again) {
      again = false;
      void refresh();
    }
  });
  return fetching;
}

/**
 * One read: what changed since the held snapshot, or the whole snapshot when none is held or the changes don't line up.
 * Kept when it's no older than the one held, and only while `c` is still the page's client.
 */
async function load(c: Client): Promise<void> {
  try {
    let snap: Snap | null = null;
    if (confirmed) {
      const held = confirmed;
      const ch = await c.changes(held.revision);
      if (c !== client) return;
      // Another read may have moved the held snapshot on meanwhile; then these changes start from the wrong place.
      snap = confirmed === held ? applyChanges(held, ch) : null;
    }
    snap ??= await c.snapshot();
    if (c !== client) return;
    if (!confirmed || snap.revision >= confirmed.revision) confirmed = snap;
    conn = { ready: true, error: null };
    rebuild();
    for (const fn of reached) fn();
  } catch (e) {
    conn = { ready: conn.ready, error: errorText(e) };
    emit();
  }
}

/**
 * Points the store at the page's RPC client and refetches. The page calls it on each mount: realtime signals aren't
 * heard while the page is away, so the snapshot it kept may be stale; it still draws at once while the read runs.
 */
export function connect(next: Client): void {
  client = next;
  void refresh();
}

/** Applies `apply` now and sends `send`; the write stays pending until a snapshot at its revision arrives. */
function write<R extends { revision: number }>(
  apply: (snap: Snap) => Snap,
  send: (c: Client) => Promise<R>,
): Promise<R> {
  if (!client) return Promise.reject(new Error(t("shell.notConnected")));
  const p: Pending = { apply };
  pending.push(p);
  rebuild();
  return send(client).then(
    (r) => {
      p.revision = r.revision;
      void refresh();
      return r;
    },
    (e: unknown) => {
      pending = pending.filter((x) => x !== p);
      rebuild();
      throw e;
    },
  );
}

/** The ops this plugin's server takes: yoji's, without calendar sessions. */
function serverOp(op: Op): WorkspaceOp {
  if (op.kind === "createTask") {
    if (op.sessionId || op.time != null) throw new Error(t("shell.noCalendar"));
    return {
      kind: "createTask",
      task: op.task,
      ...(op.day ? { day: op.day } : {}),
      ...(op.id ? { id: op.id } : {}),
    };
  }
  if (op.kind === "schedule") {
    if (op.time != null) throw new Error(t("shell.noCalendar"));
    return { ...op, time: null };
  }
  if (
    op.kind === "updateTask" ||
    op.kind === "setStatus" ||
    op.kind === "setPriority" ||
    op.kind === "setLength" ||
    op.kind === "unschedule" ||
    op.kind === "setDay" ||
    op.kind === "deleteTask"
  )
    return op;
  throw new Error(t("shell.noCalendar"));
}

/** A new task id in the store's shape (Docs.newId), so a task keeps one id from the moment it's made. */
export function newTaskId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return "t_" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Creates the server hasn't answered yet, by task id. A write naming one of these tasks waits for its create. */
const creating = new Map<string, Promise<unknown>>();

/** Sends `send` once every create it depends on has been answered (or failed), and tracks it if it creates. */
function ordered<R>(ops: readonly Op[], send: () => Promise<R>): Promise<R> {
  const waits = ops.flatMap((op) => opDeps(op).tasks.flatMap((id) => creating.get(id) ?? []));
  const sent = (waits.length ? Promise.allSettled(waits).then(send) : send()) as Promise<R>;
  for (const op of ops) {
    if (op.kind !== "createTask" || !op.id) continue;
    const id = op.id;
    creating.set(id, sent);
    void sent
      .catch(() => undefined)
      .finally(() => {
        if (creating.get(id) === sent) creating.delete(id);
      });
  }
  return sent;
}

/** Gives each create an id of its own, so two creates in flight never share one. */
const withIds = (ops: readonly Op[]): Op[] =>
  ops.map((op) => (op.kind === "createTask" && !op.id ? { ...op, id: newTaskId() } : op));

/** Runs an op now (optimistically) without recording it for undo. */
export function run(raw: Op): Promise<OpReturn> {
  invalidateToastUndo();
  const [op] = withIds([raw]) as [Op];
  if (!withinTaskLimit([op]))
    return Promise.reject(new Error(t("shell.tooManyTasks", { count: TASK_LIMIT })));
  let sent: WorkspaceOp;
  try {
    sent = serverOp(op);
  } catch (e) {
    return Promise.reject(e);
  }
  deleting([op]);
  return write(optimisticOps([op]), (c) => ordered([op], () => c.run(sent)));
}

/** yoji uploaded images to Convex storage; this plugin has no file storage yet, so descriptions keep text only. */
export function uploadImage(_picked: File): Promise<string> {
  return Promise.reject(new Error(t("shell.noUploads")));
}

interface UndoItem {
  entries: UndoEntry[] | null;
  ready: Promise<void>;
}
const UNDO: UndoItem[] = [];
const UNDO_MAX = 80;

function remember(p: Promise<{ undo: UndoEntry[] }>): void {
  const item: UndoItem = { entries: null, ready: Promise.resolve() };
  item.ready = p.then(
    (r) => void (item.entries = r.undo),
    () => undefined,
  );
  UNDO.push(item);
  if (UNDO.length > UNDO_MAX) UNDO.shift();
}

const failed = (e: unknown): null => {
  invalidateToastUndo();
  toast(errorText(e), false, "error");
  return null;
};

/** Puts a write already sent on the undo stack, with a toast offering Undo once the server has taken it. */
export function undoable(p: Promise<{ undo: UndoEntry[] }>, msg: ReactNode): void {
  invalidateToastUndo();
  remember(p);
  p.then(
    () => toast(msg, true),
    () => undefined,
  );
}

/** Told of each task this page deletes, before the delete is sent (saver.ts sets its drafts aside). */
let deleteHook: ((id: string) => void) | null = null;
export function onOwnDelete(fn: (id: string) => void): void {
  deleteHook = fn;
}
const deleting = (ops: readonly Op[]) => {
  for (const op of ops) if (op.kind === "deleteTask") deleteHook?.(op.id);
};

/**
 * Asked before each undo is applied, even optimistically: a reason to refuse it, or null. saver.ts uses it so undo never
 * removes a task whose text this tab hasn't saved yet.
 */
let undoGuard: ((entries: UndoEntry[]) => string | null) | null = null;
export function guardUndo(fn: (entries: UndoEntry[]) => string | null): void {
  undoGuard = fn;
}

/** Runs an undoable op (the mockup's commit()), optionally with a toast. */
export function act(op: Op, msg?: ReactNode): Promise<OpReturn | null> {
  const p = run(op);
  remember(p);
  if (msg) toast(msg, true);
  return p.catch(failed);
}

const BATCHABLE = new Set<Op["kind"]>([
  "updateTask",
  "setStatus",
  "setPriority",
  "schedule",
  "unschedule",
  "deleteTask",
]);
const batchable = (ops: readonly Op[]): ops is BatchOp[] =>
  ops.every((op) => BATCHABLE.has(op.kind));

/**
 * Runs several ops as one undoable step: one toast, one ⌘Z. Workspace: ops the batch RPC takes go as one batch, so the
 * step lands whole or not at all and its undo holds each task once (a drag into another group sets rank and status).
 */
export function actMany(ops: Op[], msg?: ReactNode): Promise<(OpReturn | null)[]> {
  if (ops.length > 1 && batchable(ops)) return actBatch(ops, msg).then((r) => [r]);
  if (ops.length === 1) return act(ops[0]!, msg).then((r) => [r]);
  const ps = ops.map((op) => run(op));
  remember(
    Promise.allSettled(ps).then((rs) => ({
      undo: rs.flatMap((r) => (r.status === "fulfilled" ? r.value.undo : [])),
    })),
  );
  if (msg) toast(msg, true);
  return Promise.all(
    ps.map((p) => p.catch((e: unknown) => (toast(errorText(e), false, "error"), null))),
  );
}

/** A bulk action on picked rows: every edit in one batch call, one toast, one ⌘Z. */
export function actBatch(ops: BatchOp[], msg?: ReactNode): Promise<OpReturn | null> {
  if (!ops.length) return Promise.resolve(null);
  invalidateToastUndo();
  if (!withinTaskLimit(ops))
    return Promise.resolve(failed(new Error(t("shell.tooManyTasks", { count: TASK_LIMIT }))));
  let sent: WorkspaceBatchOp[];
  try {
    sent = ops.map((op) => serverOp(op) as WorkspaceBatchOp);
  } catch (e) {
    return Promise.resolve(failed(e));
  }
  deleting(ops);
  const p = write(optimisticOps(ops), (c) => ordered(ops, () => c.batch(sent)));
  remember(p);
  if (msg) toast(msg, true);
  return p.catch(failed);
}

/** ⌘Z: puts back the documents the latest action changed. */
export async function undo(): Promise<boolean> {
  invalidateToastUndo();
  const item = UNDO.pop();
  if (!item || !client) {
    toast(t("shell.nothingToUndo"));
    return false;
  }
  await item.ready;
  const entries = item.entries;
  if (!entries) {
    toast(t("shell.nothingToUndo"));
    return false;
  }
  const refused = undoGuard?.(entries);
  if (refused) {
    // The step stays: once the text is saved or discarded, the server decides as usual.
    UNDO.push(item);
    toast(refused, false, "error");
    return false;
  }
  try {
    await write(restoreLocal(entries), (c) => c.restore(entries));
    toast(t("shell.undone"), false, "success");
  } catch (e) {
    // All or nothing: the server refuses ("Can't undo: changed since") when anything changed after the action, and
    // the step is dropped, since it can't succeed later either.
    toast(errorText(e), false, "error");
    return false;
  }
  return true;
}

/** Project create, edit and delete: applied optimistically and undoable with ⌘Z. */
export async function projectAct(call: ProjectCall, msg?: ReactNode): Promise<string | null> {
  invalidateToastUndo();
  try {
    const p = write(optimisticProject(call), (c) => c.project(call));
    remember(p);
    const r = await p;
    if (msg) toast(msg, true);
    return r.id ?? null;
  } catch (e) {
    toast(errorText(e), false, "error");
    return null;
  }
}

/** Tag create, edit and delete: applied optimistically and undoable with ⌘Z. Rejections come back as the error text. */
export async function tagAct(
  call: TagCall,
  msg?: ReactNode,
): Promise<{ id: string | null; error: string | null }> {
  invalidateToastUndo();
  const p = write(optimisticTag(call), (c) => c.tag(call));
  const item = UNDO.length;
  remember(p);
  try {
    const r = await p;
    if (msg) toast(msg, true);
    return { id: r.id ?? null, error: null };
  } catch (e) {
    UNDO.splice(item, 1);
    return { id: null, error: errorText(e) };
  }
}
