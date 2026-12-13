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
import { RESTORE_LIMIT, TASK_LIMIT, withinTaskLimit } from "../../shared/limits";
import { opDeps, type Op } from "../../shared/ops";
import {
  applyChanges,
  errorText,
  optimisticOps,
  optimisticProject,
  optimisticTag,
  rebaseUndo,
  REDO_CHANGED,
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
import { closeToast, dismissToast, getUI, holdToast, invalidateToastUndo, toast } from "./store";

export { errorText, type OpReturn };

/** Each task whose text a write wrote, with its field revisions after it (server.ts): a save's reply names its revision. */
/** By task, the revisions a write left for the text fields it wrote: only those fields. */
export type TextRevisions = Record<string, { title?: number; notes?: number }>;
/** What a task write answers: its result, the revision it left and the field revisions of the text it wrote. */
export type Written = OpReturn & { revision: number; versions?: TextRevisions };

/** A document an undo moved to the trash (undoing a create), which `untrash` puts back. */
export interface Trashed {
  table: UndoEntry["table"];
  id: string;
  /** Which trashed copy (server docs.ts `trash`); without it, the latest copy of `id`. */
  seq?: number;
}

/** A copy as "Recently removed" lists it: a task's number and title, or a project's or tag's name. */
export interface TrashEntry {
  seq: number;
  id: string;
  table: UndoEntry["table"];
  name: string;
  num: number | null;
  trashedAt: number;
  /** removed: taken out of the store; replaced: a version an undo or Redo wrote over, the document living on. */
  kind?: "removed" | "replaced";
}

/** What the page hands over: its RPC client's calls, typed by the server contract. */
export interface Client {
  snapshot(): Promise<Snap>;
  changes(since: number): Promise<WorkspaceChanges>;
  run(op: WorkspaceOp, wid: string): Promise<Written>;
  batch(ops: WorkspaceBatchOp[], wid: string): Promise<Written>;
  restore(
    entries: UndoEntry[],
    wid: string,
  ): Promise<{
    revision: number;
    revs: number[];
    trashed?: Trashed[];
    versions?: TextRevisions;
  }>;
  /** Redoes undo `of` (its write id) from the copies the server kept of what it wrote over. */
  redo(of: string, wid: string): Promise<Written>;
  untrash(
    items: Trashed[],
    wid: string,
  ): Promise<{ undo: UndoEntry[]; revision: number; versions?: TextRevisions }>;
  trash(input: { q?: string; before?: number }): Promise<{ items: TrashEntry[]; more?: boolean }>;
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
    // A repeated signal after our own refresh can reuse the model. Pending writes still need
    // reconciliation even on an empty delta (their answers may have just arrived).
    const unchanged = snap === confirmed && !pending.length;
    if (!confirmed || snap.revision >= confirmed.revision) {
      // Changes reconcile only the tasks they name; a whole snapshot reconciles every task it holds.
      if (delta) {
        for (const d of delta.deleted) if (d.table === "tasks") gone.set(d.id, d.wid);
        for (const t of delta.tasks) gone.delete(t._id);
      } else if (gone.size) for (const t of snap.tasks) gone.delete(t._id);
      confirmed = snap;
    }
    conn = { ready: true, error: null };
    if (unchanged) emit();
    else rebuild();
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
  const answer = (p.answer = sent.then(
    (r) => r.versions,
    () => undefined,
  ));
  track(answer);
  writing.add(answer);
  void answer.then(() => {
    writing.delete(answer);
    if (writing.size) return;
    const fns = afterWriting;
    afterWriting = [];
    for (const fn of fns) fn();
  });
  // A toast's Undo is for the latest action with no write out: none is, now.
  invalidateToastUndo();
  return sent;
}

/** This page's writes still out (not submissions waiting for one), and who waits until none is (`whenWritten`). */
const writing = new Set<Promise<unknown>>();
let afterWriting: (() => void)[] = [];
/** Runs `fn` once no write of this page's is out; false, running nothing, when none is out now. */
export function whenWritten(fn: () => void): boolean {
  if (!writing.size) return false;
  afterWriting.push(fn);
  return true;
}

/** This page's writes still waiting for their answers, and their steps: Undo runs only while there are none (`undo`). */
const outstanding = new Set<Promise<unknown>>();
const outListeners = new Set<() => void>();
const outChanged = () => {
  for (const f of outListeners) f();
};
/** Whether a write of this page's is out, so a toast's Undo waits (`undo`). */
export const useWritesOut = (): boolean =>
  useSyncExternalStore(
    (f) => (outListeners.add(f), () => void outListeners.delete(f)),
    () => outstanding.size > 0,
  );
function track(p: Promise<unknown>): void {
  outstanding.add(p);
  if (outstanding.size === 1) outChanged();
  const answered = () => {
    outstanding.delete(p);
    if (!outstanding.size) drained();
  };
  p.then(answered, answered);
}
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
  // A save that changed nothing (a resend or a retry included) still moved its task to a new version.
  if (op.kind === "updateTask")
    track(
      p.then(
        (r) => {
          if (changedNothing(op, r.undo))
            for (const e of r.undo) noops.set(`${e.table}:${e.id}@${e.beforeRev}`, e.afterRev);
        },
        () => undefined,
      ),
    );
  return p;
}

/** yoji uploaded images to Convex storage; this plugin has no file storage yet, so descriptions keep text only. */
export function uploadImage(_picked: File): Promise<string> {
  return Promise.reject(new Error(t("shell.noUploads")));
}

interface UndoItem {
  /** What its write changed, once its answer comes. */
  entries: UndoEntry[] | null;
  /** Its place among the page's actions: a step put back goes below every newer one (`putBack`). */
  seq: number;
  /** Its write failed, and may or may not have landed: a barrier Undo says so about and drops (`undo`). */
  failed?: true;
  /** The draft its submission saved (`submission`), and whether that text has landed since (`landed`). */
  tag?: string;
  landed?: true;
}
/** The undo stack, oldest first. */
const UNDO: UndoItem[] = [];
/** A step Undo took back, which Redo puts back from the copies the server kept of what that undo wrote over. */
interface RedoItem {
  /** The undo's write id, which names its copies on the server. */
  of: string;
  /** The tasks Redo takes out again (the action deleted them), for the unsaved-text guard. */
  removes: UndoEntry[];
  /** A Redo sent whose outcome isn't known: the next press sends it again under this write id. */
  wid?: string;
  /** Every task the undo wrote, which the Redo writes again: read-only while it's out (`lockRows`). */
  ids: string[];
}

/** The tasks an Undo or Redo of this page's is writing now, each with how many are: their rows are read-only. */
const locked = new Map<string, number>();
const lockListeners = new Set<() => void>();
/**
 * Makes `ids`' rows read-only (editors open `readOnly`) until `p` settles however it ends, so nothing is typed into a
 * row the Undo or Redo is about to overwrite or take away.
 */
function lockRows<T>(ids: readonly string[], p: Promise<T>): Promise<T> {
  if (!ids.length) return p;
  for (const id of ids) locked.set(id, (locked.get(id) ?? 0) + 1);
  for (const f of lockListeners) f();
  const unlock = () => {
    for (const id of ids) {
      const n = (locked.get(id) ?? 1) - 1;
      if (n > 0) locked.set(id, n);
      else locked.delete(id);
    }
    for (const f of lockListeners) f();
  };
  p.then(unlock, unlock);
  return p;
}
/** Whether an Undo or Redo of this page's is writing task `id` now. */
export const isLocked = (id: string): boolean => locked.has(id);
/** `isLocked`, for an editor of task `ids` (or of any of them): re-renders when it changes. The one hook every editor reads. */
export const useLocked = (ids: string | readonly string[] | undefined): boolean =>
  useSyncExternalStore(
    (f) => (lockListeners.add(f), () => void lockListeners.delete(f)),
    () => (typeof ids === "string" ? locked.has(ids) : !!ids?.some((id) => locked.has(id))),
  );
const taskIds = (entries: readonly UndoEntry[]): string[] =>
  entries.flatMap((e) => (e.table === "tasks" ? [e.id] : []));
/**
 * The redo stack, oldest first. An undo goes on it when it's sent, so any new action the person takes meanwhile or after
 * clears it (`remember`, and typing: `clearRedo`), as in any editor. Kept to UNDO_MAX steps. What it puts back lives on
 * the server, so a lost reply or a failed Redo loses nothing, and Recently removed lists it after a reload.
 */
const REDO: RedoItem[] = [];

/** Opens Recently removed (actions.tsx `openTrash`), for a toast that points there. */
let openRemoved: (() => void) | undefined;
export function onOpenRemoved(fn: () => void): void {
  openRemoved = fn;
}

/** A new edit: what Undo took back can't come back over it. Typing calls it before anything is sent. */
export function clearRedo(): void {
  REDO.length = 0;
}
/** How many steps the page keeps. */
const UNDO_MAX = 80;
let actions = 0;

/**
 * Puts a submitted write on the undo stack. A save (`saved`) whose answer shows it changed nothing isn't a step: it only
 * moved its task to a new version, which the steps expecting the one it found take once no write is out (`drained`).
 * A write the server refused wrote nothing, so its step goes; any other failure may have landed, so its step stays as a
 * barrier, for Undo to say so.
 */
function remember(p: Promise<{ undo: UndoEntry[] }>, saved = false, redoing = false): UndoItem {
  const item: UndoItem = { entries: null, seq: ++actions, tag: submittedFor.get(p) };
  UNDO.push(item);
  // A new action: what Undo took back can't come back over it.
  if (!redoing) REDO.length = 0;
  track(
    p.then(
      (r) => {
        const op = sentAs.get(p)?.op;
        if (saved && op && changedNothing(op, r.undo)) forget(item);
        else item.entries = r.undo;
        trim();
      },
      (e: unknown) => {
        if (refusalOf(e)) forget(item);
        else item.failed = true;
        trim();
      },
    ),
  );
  return item;
}

/**
 * The codes bb's RPC answers with when nothing ran or the server refused: nothing was written. Any other failure
 * (transport_error, invalid_response, handler_error, invalid_output…) may have written, so its outcome isn't known.
 */
const REFUSALS = new Set([
  "conflict",
  "not_found",
  "invalid",
  "forbidden",
  "invalid_json",
  "invalid_input",
  "unknown_method",
]);
/** Why the server refused a write, or undefined when its outcome isn't known. */
export const refusalOf = (e: unknown): string | undefined => {
  const code = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof code === "string" && REFUSALS.has(code) ? code : undefined;
};

/** A save the person submitted: out until it's answered (`follow`) or ends unsent (`fail`). */
export interface Submission {
  promise: Promise<Written>;
  /** Takes the answer of the write that carries its text. */
  follow(p: Promise<Written>): void;
  /** No write will answer it. */
  fail(why: unknown): void;
}
/** The draft each submission saves, for `landed`. */
const submittedFor = new WeakMap<Promise<unknown>, string>();

/**
 * Starts a submission for the draft `tag`: out from the click or Enter on, a read before its write included, so Undo
 * waits for it. Its step, if it's given one (`undoable`), is made now, above every earlier action.
 */
export function submission(tag: string): Submission {
  let answer!: (r: Written) => void, fail!: (e: unknown) => void;
  const promise = new Promise<Written>((a, b) => ((answer = a), (fail = b)));
  submittedFor.set(promise, tag);
  track(promise);
  return {
    promise,
    follow: (p) => {
      const sent = sentAs.get(p);
      if (sent) sentAs.set(promise, sent);
      p.then(answer, fail);
    },
    fail,
  };
}

/** The draft `tag`'s text is on the server after all: its barriers say the change can't be undone. */
export function landed(tag: string): void {
  for (const x of UNDO) if (x.failed && x.tag === tag) x.landed = true;
}

/** Versions saves that changed nothing moved their tasks from and to, for the steps that expected the first. */
const noops = new Map<string, number>();

/** Whether a save found its task already holding everything it wrote. */
function changedNothing(op: Op, undo: readonly UndoEntry[]): boolean {
  const before = undo.length === 1 ? (undo[0]!.before as Record<string, unknown> | null) : null;
  return (
    op.kind === "updateTask" &&
    before !== null &&
    Object.entries(op.patch).every(([k, v]) => JSON.stringify(before[k]) === JSON.stringify(v))
  );
}

/** Keeps at most UNDO_MAX answered steps, the oldest going. */
function trim(): void {
  const counted = UNDO.filter((x) => x.entries || x.failed);
  for (const x of counted.slice(0, Math.max(0, counted.length - UNDO_MAX))) forget(x);
}

/** Puts a step back on the stack where it was: above the older steps, below every action made after it. */
function putBack(item: UndoItem): void {
  const at = UNDO.findIndex((x) => x.seq > item.seq);
  if (at < 0) UNDO.push(item);
  else UNDO.splice(at, 0, item);
  trim();
}

/** The Undo a step's toast offers: that step only, while it's the latest and no write is out. */
const undoOf =
  (item: UndoItem): (() => unknown) =>
  () =>
    UNDO.at(-1) === item ? undo() : undefined;
/** The toast's Undo, if `item` is still the latest action when the toast shows. */
const offer = (item: UndoItem): false | (() => unknown) => UNDO.at(-1) === item && undoOf(item);
/** The Undo for the action just taken (as `act` returns), for a toast that names it after the fact. */
export const latestUndo = (): false | (() => unknown) => {
  const top = UNDO.at(-1);
  return !!top && undoOf(top);
};

/**
 * A sent write's failure, after `said`, the toast that said it was done (raised as it was sent): a refusal wrote
 * nothing, so that toast goes and the refusal shows instead.
 */
const toldUnlessRefused = <T>(p: Promise<T>, said: number | undefined): Promise<T | null> =>
  p.catch((e: unknown) => {
    if (said !== undefined && refusalOf(e)) closeToast(said);
    return failed(e);
  });

const failed = (e: unknown): null => {
  invalidateToastUndo();
  toast(errorText(e), false, "error");
  return null;
};

/**
 * Puts a saver's write already sent on the undo stack, with a toast once the server has taken it, offering Undo while
 * it's still the latest action. A save that changed nothing takes no step (`remember`), so its toast offers none.
 */
export function undoable(p: Promise<{ undo: UndoEntry[] }>, msg: ReactNode): void {
  invalidateToastUndo();
  const item = remember(p, true);
  p.then(
    () => toast(msg, offer(item)),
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

/** The tasks an op writes (session ops name sessions, not tasks). */
const TASK_OPS = new Set<Op["kind"]>([
  "updateTask",
  "setStatus",
  "setPriority",
  "setLength",
  "schedule",
  "unschedule",
  "setDay",
  "attach",
  "detach",
  "deleteTask",
]);
const opTasks = (op: Op): string[] =>
  !TASK_OPS.has(op.kind) ? [] : "ids" in op ? op.ids : "id" in op && op.id ? [op.id] : [];
/**
 * The one rule for a row an Undo or Redo of this page's is writing (`lockRows`): every action on it is refused, from
 * any view, menu, picker or key, so nothing is written under the Undo or Redo. A step that names it is refused whole.
 * Text typed meanwhile isn't an action: editors are read-only, and what gets in anyway is kept (saver.ts).
 */
function busy(ops: readonly Op[]): boolean {
  return busyIds(ops.flatMap(opTasks));
}
/** Refuses, saying why, when an Undo or Redo of this page's is writing any of tasks `ids` (`busy`). */
function busyIds(ids: readonly string[]): boolean {
  if (!locked.size || !ids.some((id) => locked.has(id))) return false;
  toast(t("tasks.lockedRow"), false, "error");
  return true;
}
/** `busy` for a menu over rows (MenuSpec `rows`): a pick is refused, and the menu keeps what was typed in it. */
export const busyRows = (spec: { rows?: string[] }): boolean => busyIds(spec.rows ?? []);

/** Runs an undoable op (the mockup's commit()), optionally with a toast. */
export function act(op: Op, msg?: ReactNode): Promise<OpReturn | null> {
  if (busy([op])) return Promise.resolve(null);
  const p = run(op);
  const item = remember(p);
  return toldUnlessRefused(p, msg ? toast(msg, undoOf(item)) : undefined);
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
  if (busy(ops)) return Promise.resolve(ops.map(() => null));
  if (ops.length > 1 && batchable(ops)) return actBatch(ops, msg).then((r) => [r]);
  if (ops.length === 1) return act(ops[0]!, msg).then((r) => [r]);
  const ps = ops.map((op) => run(op));
  const item = remember(
    Promise.allSettled(ps).then((rs) => ({
      undo: rs.flatMap((r) => (r.status === "fulfilled" ? r.value.undo : [])),
    })),
  );
  if (msg) toast(msg, undoOf(item));
  return Promise.all(
    ps.map((p) => p.catch((e: unknown) => (toast(errorText(e), false, "error"), null))),
  );
}

/** A bulk action on picked rows: every edit in one batch call, one toast, one ⌘Z. */
export function actBatch(ops: BatchOp[], msg?: ReactNode): Promise<OpReturn | null> {
  if (!ops.length || busy(ops)) return Promise.resolve(null);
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
  const item = remember(p);
  return toldUnlessRefused(p, msg ? toast(msg, undoOf(item)) : undefined);
}

/** The "Saving…" note a press made while a write was out, closed once none is (`drained`). */
/**
 * Puts a submitted save on the undo stack with no toast of its own: a Keep mine on the task page, which writes over
 * another window's text, so the next Undo puts that text back rather than reaching an earlier step.
 */
export function step(p: Promise<{ undo: UndoEntry[] }>): void {
  invalidateToastUndo();
  remember(p, true);
}

let busyNote: number | undefined;

/**
 * ⌘Z: puts back the documents the latest action changed. It runs only while no write of this page's is out (a save, a
 * resave, a retry, an earlier undo), so every step has its answer and the latest is the action it seems to be; a press
 * meanwhile changes nothing and says to press again.
 */
export function undo(): Promise<boolean> {
  // A press while a write is out does nothing else: the latest action's toast keeps its Undo.
  if (outstanding.size) {
    // One note however often ⌘Z is pressed: the store shows the same words once, and any other note is closed.
    const note = holdToast(t("shell.undoBusy"));
    if (busyNote !== undefined && busyNote !== note) closeToast(busyNote);
    busyNote = note;
    return Promise.resolve(false);
  }
  invalidateToastUndo();
  const item = UNDO.pop();
  if (!item || !client) {
    toast(t("shell.nothingToUndo"));
    return Promise.resolve(false);
  }
  // A barrier: its save may or may not have landed (or landed on a retry, with no step to undo). Only it goes.
  if (item.failed) {
    toast(t(item.landed ? "shell.cantUndoChange" : "shell.notConfirmed"), false, "error");
    return Promise.resolve(false);
  }
  return restore(item);
}

/**
 * The Undone toast's Redo: only while `back` is still the latest step undone, as a toast's Undo is only for the latest
 * action; after a new edit cleared it, the button says there's nothing to redo. Made out here so the toast keeps nothing of the undo that made it (its entries, the documents they hold).
 */
const redoAction = (back: RedoItem) => ({
  label: t("shell.redo"),
  run: () => void (REDO.at(-1) === back ? redo() : toast(t("shell.nothingToRedo"))),
});

/**
 * ⇧⌘Z: puts back what the latest Undo took back, from the copies the server kept of what that undo wrote over. A write
 * like Undo, by Undo's rules: only while no write of this page's is out, refused when anything it would write over
 * changed after that Undo (the copies stay, in Recently removed), and itself a step on the undo stack. A Redo whose
 * outcome isn't known stays on the stack, to be sent again under its write id.
 */
export async function redo(): Promise<boolean> {
  if (outstanding.size) {
    const note = holdToast(t("shell.redoBusy"));
    if (busyNote !== undefined && busyNote !== note) closeToast(busyNote);
    busyNote = note;
    return false;
  }
  invalidateToastUndo();
  const item = REDO.pop();
  if (!item || !client) {
    toast(t("shell.nothingToRedo"));
    return false;
  }
  const guarded = undoGuard?.(item.removes);
  if (guarded) {
    REDO.push(item);
    toast(guarded, false, "error");
    return false;
  }
  const wid = item.wid ?? newWid();
  if (item.removes.length) ownDeletes.add(wid);
  const p = lockRows(
    item.ids,
    write(
      (s) => s,
      (c) => c.redo(item.of, wid),
      wid,
    ),
  );
  const step = remember(p, false, true);
  try {
    await p;
    toast(t("shell.redone"), offer(step), "success");
    return true;
  } catch (e) {
    // Not refused: it may have landed, so the next press asks again under the same id and hears what it did. Refused
    // for its id alone, it goes again as a new write after the read this starts.
    if (replayRefused(e)) {
      REDO.push({ ...item, wid: undefined });
      await refresh();
    } else if (!refusalOf(e)) REDO.push({ ...item, wid });
    const text = errorText(e);
    // The copies stay in Recently removed: Show opens it, so a phone that cuts the message off still gets there.
    const show = text === REDO_CHANGED && openRemoved;
    toast(text, false, "error", show ? { label: t("shell.showRemoved"), run: show } : undefined);
    return false;
  }
}

/** Every write is answered: steps take the versions saves that changed nothing moved their tasks to. */
function drained(): void {
  if (noops.size)
    for (const x of UNDO)
      for (const e of x.entries ?? [])
        for (let to; (to = noops.get(`${e.table}:${e.id}@${e.afterRev}`)) !== undefined;)
          e.afterRev = to;
  noops.clear();
  if (busyNote !== undefined) closeToast(busyNote);
  busyNote = undefined;
  outChanged();
}

/**
 * Undoes one step: refused by the unsaved-text guard or for its write id alone, it goes back where it was; refused for
 * a change since, it's dropped.
 */
async function restore(item: UndoItem): Promise<boolean> {
  const entries = item.entries!;
  const guarded = undoGuard?.(entries);
  if (guarded) {
    // The step stays: once the text is saved or discarded, the server decides as usual.
    putBack(item);
    toast(guarded, false, "error");
    return false;
  }
  const wid = newWid();
  if (entries.some((e) => e.table === "tasks" && e.before === null)) ownDeletes.add(wid);
  // On the redo stack from now on, so a new action while it's out clears it, and a lost reply doesn't lose it: the
  // server keeps what this undo writes over under its write id, in the same transaction. The tasks the action deleted
  // (gone from the page now) are the ones Redo takes out again.
  const back: RedoItem = {
    of: wid,
    ids: taskIds(entries),
    removes: entries.flatMap((e) =>
      e.table === "tasks" && e.before !== null && confirmedHas(e.id) === false
        ? [{ ...e, before: null } as UndoEntry]
        : [],
    ),
  };
  REDO.push(back);
  if (REDO.length > UNDO_MAX) REDO.splice(0, REDO.length - UNDO_MAX);
  try {
    const r = await lockRows(
      taskIds(entries),
      write(restoreLocal(entries), (c) => c.restore(entries, wid), wid),
    );
    // What this undo put back is what older steps left, at a new version: let them accept it.
    rebaseUndo(
      UNDO.map((x) => x.entries),
      entries,
      r.revs,
    );
    // Undoing a create moved it to the trash: say so, with Restore, so an undo of the wrong step loses nothing.
    if (r.trashed?.length) noteTrashed(r.trashed);
    else
      toast(
        t("shell.undone"),
        false,
        "success",
        REDO.includes(back) ? redoAction(back) : undefined,
      );
    return true;
  } catch (e) {
    // Refused, it wrote nothing and kept nothing: there's nothing to redo.
    if (refusalOf(e) && REDO.includes(back)) REDO.splice(REDO.indexOf(back), 1);
    // Refused for its write id alone (the server says so: `too-old`), judging nothing about the step: the step stays
    // where it was, for an undo after the read this starts.
    if (replayRefused(e)) {
      putBack(item);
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

/** The "Moved to trash" toast showing, and everything its Restore puts back. */
let trashNote: { id: number; items: Trashed[] } | undefined;

/**
 * Says what an undo moved to the trash, with Restore. While the last such toast is still up, it's replaced by one that
 * counts both ("Moved 3 to trash") with one Restore for all, so no Restore is lost to a newer toast. "Recently removed"
 * (Display) lists them all, toast or not.
 */
function noteTrashed(items: Trashed[]): void {
  const up =
    trashNote !== undefined &&
    getUI().toasts.some((x) => x.id === trashNote!.id && !x.leaving) &&
    trashNote.items.length + items.length <= RESTORE_LIMIT;
  const all = up ? [...trashNote!.items, ...items] : items;
  if (up) dismissToast(trashNote!.id);
  const id = toast(
    all.length === 1 ? t("shell.movedToTrash") : t("shell.movedNToTrash", { n: all.length }),
    false,
    "success",
    { label: t("shell.restoreTrashed"), run: () => void untrash(all) },
  );
  trashNote = { id, items: all };
}

/**
 * A page of trashed copies, newest first, for "Recently removed": those older than `before` (a `seq`) whose label holds
 * every word of `q`, searched on the server across the whole trash.
 */
export async function trashPage(
  q: string,
  before?: number,
): Promise<{ items: TrashEntry[]; more: boolean }> {
  if (!client) throw new Error(t("shell.notConnected"));
  const r = await client.trash({
    ...(q ? { q: q.slice(0, 100) } : {}),
    ...(before !== undefined ? { before } : {}),
  });
  return { items: r.items, more: r.more ?? false };
}

/**
 * Puts back what an undo moved to the trash, as one undoable action (its undo moves them to the trash again). A copy
 * already put back is skipped. When it fails, the error toast keeps Restore, and "Recently removed" still lists them.
 */
export async function untrash(items: Trashed[], wid = newWid()): Promise<boolean> {
  invalidateToastUndo();
  try {
    const p = write(
      (s) => s,
      (c) => c.untrash(items, wid),
      wid,
    );
    const item = remember(p);
    const r = await p;
    // Nothing came back (each copy was back already): no step, and no Undo that would do nothing.
    if (!r.undo.length) {
      forget(item);
      toast(t("shell.alreadyRestored"));
      return true;
    }
    toast(t("shell.restoredTrashed"), offer(item), "success");
    return true;
  } catch (e) {
    // A retry of a Restore whose outcome isn't known goes under the same write id: had it landed, the server answers
    // with what it did then, so its Undo undoes that. A refused one wrote nothing and goes as a new write.
    const again = refusalOf(e) ? newWid() : wid;
    toast(errorText(e), false, "error", {
      label: t("shell.restoreTrashed"),
      run: () => void untrash(items, again),
    });
    return false;
  }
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
    const item = remember(p);
    const r = await p;
    if (msg) toast(msg, offer(item));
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
  const item = remember(p);
  try {
    const r = await p;
    if (msg) toast(msg, offer(item));
    return { id: r.id ?? null, error: null };
  } catch (e) {
    return { id: null, error: errorText(e) };
  }
}
