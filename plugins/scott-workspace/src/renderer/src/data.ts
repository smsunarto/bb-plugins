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
  rebaseUndo,
  restoreLocal,
  type BatchOp,
  type OpReturn,
  type ProjectCall,
  type Snap,
  type TagCall,
  type UndoEntry,
  type WorkspaceChanges,
} from "../../shared/sync";
import type { Task } from "../../shared/types";
import { closeToast, holdToast, invalidateToastUndo, toast } from "./store";

export { errorText, type OpReturn };

/** Each task whose text a write wrote, with its field revisions after it (server.ts): a save's reply names its revision. */
/** By task, the revisions a write left for the text fields it wrote: only those fields. */
export type TextRevisions = Record<string, { title?: number; notes?: number }>;
/** What a task write answers: its result, the revision it left and the field revisions of the text it wrote. */
export type Written = OpReturn & { revision: number; versions?: TextRevisions };

/** What the page hands over: its RPC client's calls, typed by the server contract. */
export interface Client {
  snapshot(): Promise<Snap>;
  changes(since: number): Promise<WorkspaceChanges>;
  run(op: WorkspaceOp, wid: string): Promise<Written>;
  batch(ops: WorkspaceBatchOp[], wid: string): Promise<Written>;
  restore(
    entries: UndoEntry[],
    wid: string,
  ): Promise<{ revision: number; revs: number[]; versions?: TextRevisions }>;
  project(call: ProjectCall): Promise<{ id?: string; undo: UndoEntry[]; revision: number }>;
  tag(call: TagCall): Promise<{ id?: string; undo: UndoEntry[]; revision: number }>;
}

/**
 * A write not yet in the confirmed snapshot: how it changes a snapshot, its write id, and once answered, the revision it
 * reached and the field revisions it left, which then replace the write id the optimistic change showed as their version.
 */
interface Pending {
  apply: (snap: Snap) => Snap;
  wid?: string;
  revision?: number;
  versions?: TextRevisions;
  /** Settles with the field revisions the write left, or undefined if it failed. */
  answer?: Promise<TextRevisions | undefined>;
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
  return confirmedTask(id) !== undefined;
}

/**
 * The task as the server's last confirmed snapshot holds it, with its versions; undefined when that snapshot lacks it
 * or none has been read. saver.ts decides what a draft may replace, and when it's saved, only from this.
 */
export function confirmedTask(id: string): Task | undefined {
  if (!confirmed) return undefined;
  if (confirmedIds?.snap !== confirmed)
    confirmedIds = { snap: confirmed, ids: new Map(confirmed.tasks.map((x) => [x._id, x])) };
  return confirmedIds.ids.get(id);
}
let confirmedIds: { snap: Snap; ids: Map<string, Task> } | null = null;

/**
 * A new client write id (validators.ts writeId). It names the store revision this page has read (`wr_<rev>_<random>`):
 * any write it names lands after that revision, so the server can tell an id too old for it to remember from one that
 * never ran, and refuses the former rather than run a long-delayed resend twice (server/docs.ts expired). Its `wr_`
 * prefix is one no earlier server took, so no id an earlier caller chose can pass for one.
 */
export function newWid(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  const random = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `wr_${confirmed?.revision ?? 0}_${random}`;
}

/** Ids of this page's writes that deleted tasks (a delete, or undoing a create), so it knows its own deletions. */
const ownDeletes = new Set<string>();
/** Tasks the confirmed snapshot lost, with the write that deleted each when the server named it. */
const gone = new Map<string, string | undefined>();

/**
 * Who deleted a task the server's confirmed snapshot no longer holds: "here" when it was one of this page's writes,
 * "elsewhere" otherwise (or when a whole snapshot replaced the store, which doesn't say). Null while the confirmed
 * snapshot still holds it, or before the first read.
 */
export function deletedBy(id: string): "here" | "elsewhere" | null {
  if (confirmedHas(id) !== false) return null;
  const wid = gone.get(id);
  return wid !== undefined && ownDeletes.has(wid) ? "here" : "elsewhere";
}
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
      if (p.versions) snap = withVersions(snap, p.versions);
    } catch {
      // A write that no longer applies (its task is gone) shows nothing until the server answers.
    }
  }
  model = new Model(snap);
  emit();
}

/**
 * `snap` with the revisions an answered write left for the fields it wrote, in place of the write id each showed.
 * Fields the write didn't write keep the revision the page read with their text.
 */
function withVersions(snap: Snap, versions: TextRevisions): Snap {
  return {
    ...snap,
    tasks: snap.tasks.map((t) => {
      const v = versions[t._id];
      if (!v) return t;
      // A row this page put back (an undo) shows no revision: the reply's fields get theirs, the others stay unknown
      // ("" names none, so an editor on them asks rather than guesses).
      return {
        ...t,
        _v: {
          title: v.title === undefined ? (t._v?.title ?? "") : `r${v.title}`,
          notes: v.notes === undefined ? (t._v?.notes ?? "") : `r${v.notes}`,
        },
      };
    }),
  };
}

/** The text revisions a reply carries, or undefined when it carries none (most writes touch no text). */
const textIn = (v: TextRevisions | undefined): TextRevisions | undefined =>
  v && Object.keys(v).length ? v : undefined;

/**
 * The field revisions write `wid` leaves, once it's answered: what an editor that opened on that write's optimistic
 * text waits for. Undefined when no such write is waiting (it's answered and read already, or failed).
 */
/** Test-only probe (BBP-250 finding 8): writes still held for their answer or the snapshot that confirms them. */
export function retained(): { pending: number; creating: number } {
  return { pending: pending.length, creating: creating.size };
}

export function answerOf(wid: string): Promise<TextRevisions | undefined> | undefined {
  return pending.find((p) => p.wid === wid)?.answer;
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
    let delta: WorkspaceChanges | null = null;
    if (confirmed) {
      const held = confirmed;
      const ch = await c.changes(held.revision);
      if (c !== client) return;
      // Another read may have moved the held snapshot on meanwhile; then these changes start from the wrong place.
      snap = confirmed === held ? applyChanges(held, ch) : null;
      if (snap) delta = ch;
    }
    snap ??= await c.snapshot();
    if (c !== client) return;
    if (!confirmed || snap.revision >= confirmed.revision) {
      // Changes reconcile only the tasks they name; a whole snapshot reconciles every task it holds.
      if (delta) {
        for (const d of delta.deleted) if (d.table === "tasks") gone.set(d.id, d.wid);
        for (const t of delta.tasks) gone.delete(t._id);
      } else if (gone.size) for (const t of snap.tasks) gone.delete(t._id);
      confirmed = snap;
    }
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
function write<R extends { revision: number; versions?: TextRevisions }>(
  apply: (snap: Snap) => Snap,
  send: (c: Client) => Promise<R>,
  wid?: string,
): Promise<R> {
  if (!client) return Promise.reject(new Error(t("shell.notConnected")));
  const p: Pending = { apply, wid };
  pending.push(p);
  rebuild();
  const sent = send(client).then(
    (r) => {
      p.revision = r.revision;
      p.versions = textIn(r.versions);
      // Only text revisions change what the page shows; a reply without any waits for the read it starts.
      if (p.versions) rebuild();
      void refresh();
      return r;
    },
    (e: unknown) => {
      pending = pending.filter((x) => x !== p);
      rebuild();
      throw e;
    },
  );
  p.answer = sent.then(
    (r) => r.versions,
    () => undefined,
  );
  outstanding.add(sent);
  void p.answer.then(() => outstanding.delete(sent));
  return sent;
}

/** This page's writes still waiting for their answers: an undo runs only once there are none (`settled`). */
const outstanding = new Set<Promise<unknown>>();
/** What each write run() sent was, for its undo step (`remember`). */
const sentAs = new WeakMap<Promise<unknown>, { op: Op; wid: string }>();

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

/** Runs an op now (optimistically) without recording it for undo. `wid` names the write (newWid) when given. */
export function run(raw: Op, wid = newWid()): Promise<Written> {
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
  deleting([op], wid);
  const p = write(optimisticOps([op], wid), (c) => ordered([op], () => c.run(sent, wid)), wid);
  sentAs.set(p, { op, wid });
  return p;
}

/** yoji uploaded images to Convex storage; this plugin has no file storage yet, so descriptions keep text only. */
export function uploadImage(_picked: File): Promise<string> {
  return Promise.reject(new Error(t("shell.noUploads")));
}

interface UndoItem {
  entries: UndoEntry[] | null;
  ready: Promise<void>;
  /** Its place among the page's actions: a step put back goes below every newer one (`putBack`). */
  seq: number;
  /** The rename it records, which the same text saved again folds into (`remember`), until it's undone. */
  edit?: Extract<Op, { kind: "updateTask" }>;
  /** The writes it records, which the saver may send again: a resend answers for the step again. */
  wids: string[];
  /** Its save failed, and may or may not have landed: an undo that reaches it says so and moves on (`undoStep`). */
  failed?: true;
  /** Taken by a press, but a newer step went back meanwhile: it goes back too, below it (`stepBack`). */
  deferred?: true;
  /** Taken by a press when the history outgrew its limit: dropped rather than put back. */
  evicted?: true;
}
/** The undo stack, oldest first. */
const UNDO: UndoItem[] = [];
/** How many steps the page keeps, those taken by presses still waiting their turn included. */
const UNDO_MAX = 80;
let actions = 0;
/** Every step, on the stack or taken by a press still waiting its turn. */
const steps = () => [...UNDO, ...taken];

/**
 * Puts a sent write on the undo stack. A save (`saved`) of the text the newest rename of its task wrote, sent again, or
 * that rename sent again under its write id, folds into the rename's step: its answer moves the steps that expected the
 * version it found to the one it left. A one-shot action that fails leaves nothing to undo; a save that fails marks
 * its step, whose undo then says so (`undoStep`), until the saver sends it again.
 */
function remember(p: Promise<{ undo: UndoEntry[] }>, saved = false): void {
  const as = sentAs.get(p);
  const edit = saved && as?.op.kind === "updateTask" ? as.op : undefined;
  const last =
    edit &&
    steps()
      .filter((x) => x.edit?.id === edit.id)
      .sort((x, y) => x.seq - y.seq)
      .pop();
  const into =
    last && (last.wids.includes(as!.wid) || (!last.failed && samePatch(last.edit!, edit!)))
      ? last
      : undefined;
  const seq = ++actions;
  const item: UndoItem = into ?? { entries: null, ready: Promise.resolve(), seq, edit, wids: [] };
  if (as && !item.wids.includes(as.wid)) item.wids.push(as.wid);
  delete item.failed;
  // A save that changed nothing moves what the writes sent before it left, so it waits for their answers.
  const before = edit
    ? Promise.allSettled([item.ready, ...[...outstanding].filter((x) => x !== p)])
    : null;
  item.ready = Promise.all([p, before]).then(
    ([r]) => {
      if (edit && changedNothing(edit, r.undo)) {
        // It only moved its task to a new version: steps that expected the version it found take the new one.
        rebaseUndo(
          steps().map((x) => x.entries),
          r.undo,
          r.undo.map((e) => e.afterRev),
        );
        if (!item.entries) forget(item);
      } else if (!item.entries) item.entries = r.undo;
      // Saved again over a change since (Keep mine over a peer's title): it changed the task, so it's its own step.
      else putBack({ entries: r.undo, ready: Promise.resolve(), seq, edit, wids: [as!.wid] });
    },
    (e: unknown) => {
      // Refused, it wrote nothing: nothing to undo, and a step it would have folded into stands as it was.
      const code = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
      if (code !== undefined && code !== "transport_error") {
        if (!item.entries) forget(item);
      } else if (saved) item.failed = true;
      else forget(item);
    },
  );
  if (into) return;
  UNDO.push(item);
  trim();
}

const samePatch = (a: { patch: object }, b: { patch: object }) =>
  JSON.stringify(a.patch) === JSON.stringify(b.patch);

/** Whether an edit found its task already holding everything it wrote. */
function changedNothing(op: { patch: object }, undo: readonly UndoEntry[]): boolean {
  const before = undo.length === 1 ? (undo[0]!.before as Record<string, unknown> | null) : null;
  return (
    before !== null &&
    Object.entries(op.patch).every(([k, v]) => JSON.stringify(before[k]) === JSON.stringify(v))
  );
}
/**
 * Keeps at most UNDO_MAX steps, counting those presses have taken: the oldest go. A taken one can't be recalled from
 * its press, so it's marked to be dropped instead of put back.
 */
function trim(): void {
  const kept = [...UNDO, ...[...taken].filter((x) => !x.evicted)];
  const over = kept.length - UNDO_MAX;
  if (over <= 0) return;
  for (const x of kept.sort((x, y) => x.seq - y.seq).slice(0, over)) {
    if (taken.has(x)) x.evicted = true;
    else forget(x);
  }
}

/** Puts a step back on the stack where it was: above the older steps, below every action made after it. */
function putBack(item: UndoItem): void {
  taken.delete(item);
  if (item.evicted) return;
  const at = UNDO.findIndex((x) => x.seq > item.seq);
  if (at < 0) UNDO.push(item);
  else UNDO.splice(at, 0, item);
  trim();
}

const failed = (e: unknown): null => {
  invalidateToastUndo();
  toast(errorText(e), false, "error");
  return null;
};

/**
 * Puts a saver's write already sent on the undo stack, with a toast offering Undo once the server has taken it. The same
 * text saved again takes no step of its own (`remember`).
 */
export function undoable(p: Promise<{ undo: UndoEntry[] }>, msg: ReactNode): void {
  invalidateToastUndo();
  remember(p, true);
  p.then(
    () => toast(msg, true),
    () => undefined,
  );
}

/** Takes a step off the stack: its write wasn't taken, so there's nothing to undo. */
function forget(item: UndoItem): void {
  const at = UNDO.indexOf(item);
  if (at >= 0) UNDO.splice(at, 1);
}

/** Remembers a write that deletes tasks as this page's own, before it's sent. */
const deleting = (ops: readonly Op[], wid: string) => {
  if (ops.some((op) => op.kind === "deleteTask")) ownDeletes.add(wid);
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
  const wid = newWid();
  deleting(ops, wid);
  const p = write(optimisticOps(ops, wid), (c) => ordered(ops, () => c.batch(sent, wid)), wid);
  remember(p);
  if (msg) toast(msg, true);
  return p.catch(failed);
}

/**
 * Undos run one at a time, in the order pressed, each only once every write this page sent has its answer (`settled`),
 * so a step's versions are the ones its write and the undos before it left. Each takes its step when it's pressed
 * (`undo`), so one waiting behind another never picks up an action made after it was pressed.
 */
let undoing: Promise<unknown> = Promise.resolve();
/** Steps taken by presses still waiting their turn: an undo's new versions reach them too. */
const taken = new Set<UndoItem>();

/** ⌘Z: puts back the documents the latest action changed when it was pressed. */
export function undo(): Promise<boolean> {
  invalidateToastUndo();
  const item = UNDO.pop();
  if (item) taken.add(item);
  const wait = waiter();
  const r = undoing.then(() => undoStep(item, wait)).finally(() => wait(false));
  undoing = r.catch(() => undefined);
  return r;
}

/** Presses waiting their turn or for answers: "Waiting for save…" shows while any has waited 300ms. */
let waiters = 0;
let waitTimer: ReturnType<typeof setTimeout> | undefined;
let waitNote: number | undefined;
/** A press's share of `waiters`, waiting from the press until its first restore goes. */
function waiter(): (on: boolean) => void {
  let mine = false;
  const set = (on: boolean) => {
    if (on === mine) return;
    mine = on;
    waiters += on ? 1 : -1;
    if (waiters && waitTimer === undefined && waitNote === undefined)
      waitTimer = setTimeout(() => {
        waitTimer = undefined;
        waitNote = holdToast(t("shell.undoWaiting"));
      }, 300);
    if (waiters) return;
    clearTimeout(waitTimer);
    waitTimer = undefined;
    if (waitNote !== undefined) closeToast(waitNote);
    waitNote = undefined;
  };
  set(true);
  return set;
}

/** Waits until no write of this page's is waiting for its answer: an answer can send another (the saver's next edit). */
async function settled(): Promise<void> {
  while (outstanding.size) await Promise.allSettled(outstanding);
}

/** Undoes a press's step once every write is answered; past a failed save's step, the one below it. */
async function undoStep(item: UndoItem | undefined, wait: (on: boolean) => void): Promise<boolean> {
  for (let step = item; ;) {
    if (!step || !client) {
      if (step) putBack(step);
      if (step === item) toast(t("shell.nothingToUndo"));
      return false;
    }
    wait(true);
    // An answer can send another write: wait until a step's answer leaves none outstanding.
    do {
      await settled();
      await step.ready;
    } while (outstanding.size);
    wait(false);
    taken.delete(step);
    // A newer step went back, unjudged, while this one waited: this older one goes back below it, to be undone after it.
    if (step.deferred) {
      delete step.deferred;
      putBack(step);
      return false;
    }
    if (!step.failed) return restore(step);
    toast(t("shell.notConfirmed"), false, "error");
    // The step below it, never an action made since the press, and not one a press waiting its turn took.
    const seq = step.seq;
    step = steps()
      .filter((x) => x.seq < seq)
      .sort((x, y) => x.seq - y.seq)
      .pop();
    if (!step || taken.has(step)) return false;
    forget(step);
    taken.add(step);
  }
}

/**
 * Undoes one step, now that its write is answered: refused by the unsaved-text guard or for its write id alone, it
 * goes back where it was; refused for a change since, it's dropped.
 */
async function restore(item: UndoItem): Promise<boolean> {
  const entries = item.entries;
  if (!entries) {
    toast(t("shell.nothingToUndo"));
    return false;
  }
  const guarded = undoGuard?.(entries);
  if (guarded) {
    // The step stays: once the text is saved or discarded, the server decides as usual.
    stepBack(item);
    toast(guarded, false, "error");
    return false;
  }
  // Undone from here on: a save of the same text now changes the task again, so it's a step of its own.
  delete item.edit;
  const wid = newWid();
  if (entries.some((e) => e.table === "tasks" && e.before === null)) ownDeletes.add(wid);
  try {
    const r = await write(restoreLocal(entries), (c) => c.restore(entries, wid), wid);
    // What this undo put back is what older steps left, at a new version: let them accept it, the ones presses waiting
    // their turn took included.
    rebaseUndo(
      steps()
        .filter((x) => x !== item)
        .map((x) => x.entries),
      entries,
      r.revs,
    );
    toast(t("shell.undone"), false, "success");
    return true;
  } catch (e) {
    // Refused for its write id alone (the server says so: `too-old`), judging nothing about the step: the step stays
    // where it was, for an undo after the read this starts.
    if (replayRefused(e)) {
      stepBack(item);
      // The next press then names a current read (it reads nothing new when offline).
      await refresh();
      toast(errorText(e), false, "error");
      return false;
    }
    // All or nothing: the server refuses ("Can't undo: changed since") when anything changed after the action, and
    // the step is dropped, since it can't succeed later either.
    toast(errorText(e), false, "error");
    return false;
  }
}

/**
 * A step goes back unjudged, to where it was among the page's actions. Older steps that presses still waiting have
 * taken go back with it (`undoStep`), so none is undone while this newer one waits; a newer step a press took for an
 * action made since stays taken.
 */
function stepBack(item: UndoItem): void {
  for (const x of taken) if (x.seq < item.seq) x.deferred = true;
  putBack(item);
}

/** Whether the server refused a write for its id alone (server/lib.ts ReplayRefused), saying so in the refusal. */
function replayRefused(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const { code, issues } = e as { code?: unknown; issues?: unknown };
  return (
    code === "conflict" &&
    Array.isArray(issues) &&
    issues.some((i) => (i as { message?: unknown } | null)?.message === "too-old")
  );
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
  remember(p);
  try {
    const r = await p;
    if (msg) toast(msg, true);
    return { id: r.id ?? null, error: null };
  } catch (e) {
    return { id: null, error: errorText(e) };
  }
}
