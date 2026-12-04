// Saves every title and description edit (the task page's fields, the list's inline rename and its Rename menu), and
// keeps what was typed until the server has it. One rule covers them all: revisions decide, never text, and typed text
// is stored before anything can replace or unmount it.
//
// - One number per field. The server gives each title and description a revision (`r<rev>`, server/docs.ts) that every
//   write and every accepted save of the field raises, even a save of the text already there. An editor captures what
//   it shows as a `Shown`: the text with its revision (`base`), or the draft it's building on. A save names that one
//   revision and the server writes only while the field is still at it; otherwise it refuses with `conflict`, and the
//   draft waits for Keep mine or Use theirs.
// - Write ids are for idempotency only. A save sent without an answer stays the draft's `attempt` (its write id, text
//   and base) and goes again under the same id before anything newer: the server answers a resent request with what its
//   first run did, so the attempt's outcome is learned, never guessed.
// - A draft is cleared only by the reply to its own save of the very edit it holds (`edit`): a save the server checked
//   against the field's revision and took. No read clears a draft, whatever text or revision it shows: a draft whose
//   text the server already holds is sent anyway, and that save's reply clears it. A reply to an earlier edit only
//   moves the draft's base on, and the newer edit is sent over it. A reply updates only the draft it was sent for (`gen`).
// - Typed text is durable first. Every keystroke is stored, the inline rename's included (as an unsubmitted draft, so a
//   row removed under it still offers the text). A rename the page lost before it was submitted (its row removed, the
//   page reloaded) is submitted then by the same rules as Enter: trimmed, never blank (a blank one stays a draft that's
//   neither sent nor shown as the title), and undoable. A draft set aside for another is stored, and checked, before it's
//   replaced; when storage can't take it, the original stays and the person is told.
// - Each tab owns its drafts. They're stored per tab (`scott-workspace.draft:<tab>:<task>:<field>`), and only the
//   owner sends or removes them. A tab that closed or reloaded leaves its drafts behind; the next tab to load adopts
//   them once the owner's lock is gone (Web Locks). The original is removed only once the copy is stored. Without Web
//   Locks the owner may be alive, so a tab only copies other tabs' drafts and asks about each; it never sends one on its
//   own. Drafts stored before this scheme ask the same way.
// - Absence isn't loss. A draft for a task this page shows as gone waits until the server's own snapshot says so. A
//   task this page deleted keeps its draft in memory only, so undoing the delete brings it back; one deleted elsewhere
//   keeps its draft until it's copied. Undo refuses outright to remove a task this tab holds unsaved text for.
//
// A draft is sent after a pause in typing, one request per field at a time with the latest text winning. A failed save
// keeps the draft, marked failed for Retry, and every waiting draft is tried again after each read that reaches the
// server. A rename's callbacks (its Undo, its conflict prompt) stay with its draft through retries.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { t as tr } from "../../shared/i18n";
import { documentText } from "../../shared/documentContent";
import type { UndoEntry } from "../../shared/sync";
import {
  answerOf,
  confirmedTask,
  deletedBy,
  errorText,
  getConn,
  getModel,
  clearRedo,
  useLocked,
  guardUndo,
  landed,
  newWid,
  onServerReached,
  refresh,
  refusalOf,
  run,
  submission,
  step,
  whenWritten,
  type Submission,
  type Written,
} from "./data";
import { toast } from "./store";

export type Field = "title" | "notes";

/**
 * The draft format this saver writes. Format 5 records whether an inline rename opened on a draft (`openedOnDraft`);
 * format 4 didn't, so its open renames are asked about rather than guessed. Format 3 drafts are read with what they
 * say; older ones only ask.
 */
const FORMAT = 5;

/** A save sent whose answer never came: sent again under the same write id before anything newer. */
export interface Attempt {
  wid: string;
  text: string;
  base: number | null;
  /** The edit it sent (`Draft.edit`): only its reply to that same edit may settle the draft. */
  edit?: string;
}

export interface Draft {
  /** The typed text (named `notes` for both fields, as stored by earlier versions). */
  notes: string;
  /** The field revision this text may replace: what its editor showed, then what each of its answered saves left. */
  base: number | null;
  /** A save of this draft's whose outcome isn't known yet (see the header). */
  attempt?: Attempt;
  at: number;
  v?: number;
  /** Which draft this is: a save's reply, and an editor building on it, match it by this. */
  gen: string;
  /**
   * Which edit of the draft this text is: new on every change, typing back the same text included. A reply settles the
   * draft only when it answers this edit; one that answers an earlier edit moves its base on, and this edit is sent.
   */
  edit?: string;
  /** Why the last save failed, until the next attempt. */
  failed?: string;
  /** The field changed elsewhere too, or the draft came from a tab that may still be open: waits for Keep mine or Use theirs instead of sending. */
  conflict?: true;
  /** Its task was deleted on this page: held in memory only, in case undo brings the task back. */
  aside?: true;
  /** Still being typed in the inline rename: stored, not sent until it's submitted (`release` on the editor's loss). */
  unsubmitted?: true;
  /** What that rename opened with: a rename submitted unchanged saves nothing. */
  opened?: string;
  /**
   * That rename opened on this draft (an unsaved title) rather than on the task's saved text, so leaving it unchanged
   * puts the draft back as it was instead of dropping it, in this page or the one that adopts it after a reload.
   */
  openedOnDraft?: true;
  /**
   * An open inline rename stored before renames recorded what they opened on: asked about (`conflict`) rather than
   * guessed, and submitted by the rename's rules if kept (`keepMine`).
   */
  unsure?: true;
  /** A rename left blank: kept as typed, but never sent and never shown as the task's title. */
  invalid?: true;
  /** In memory only: the editors' view of this draft, which a reply updates (see `Shown`). */
  shown?: Shown;
  /** In memory only: the base is the revision of a write of this page's still waiting for its reply. */
  waiting?: true;
}

/**
 * What an editor shows: text with the field revision it was read at (null when unknown), or the draft it's building on
 * (`gen`). The saver keeps one per draft and updates it in place as the draft's saves are answered, so an editor that
 * goes on typing after its draft was saved builds on the revision that save left. `answer` settles with the revision
 * when the text shown is a write of this page's still waiting for its reply.
 */
export interface Shown {
  text: string;
  base: number | null;
  gen?: string;
  answer?: Promise<number | null>;
}

/** How long typing pauses before the draft is sent. */
export const SAVE_PAUSE_MS = 400;
const PREFIX = "scott-workspace.draft:";
/** Round 1 kept every draft in one value; round 2 kept one key per task and field with no owner. Both are adopted. */
const LEGACY_KEY = "scott-workspace.drafts";
const LOCK_PREFIX = "scott-workspace.tab:";
const ADOPT_LOCK = "scott-workspace.adopt";

/** This tab's id: a new one per page load, so a reload hands its drafts over like a closed tab does. */
export const tabId = `w_${Math.random().toString(36).slice(2, 10)}`;
const locks = (globalThis.navigator as Navigator | undefined)?.locks;
// Held for the page's life; the browser releases it when the page goes, which is what marks its drafts as left behind.
void locks?.request(LOCK_PREFIX + tabId, () => new Promise<never>(() => undefined));

/** This tab's drafts by `${task}:${field}`. Every other map below holds entries only for drafts here or being told. */
const drafts = new Map<string, Draft>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const inFlight = new Set<string>();
/** Who redraws when a field's draft changes, by `${task}:${field}`. */
const listeners = new Map<string, Set<() => void>>();
/** A rename's callbacks, by the draft they were given for; they stay through retries until the draft is done. */
const hooks = new Map<string, { gen: string; on: SaveHooks }>();
/**
 * Drafts for tasks the server has deleted that this page already told the person about, each with the edit it was told
 * about: a newer one (typed on after a Restore, then deleted again) is told about again.
 */
const told = new Map<string, string>();
/**
 * Without Web Locks: where each copied draft came from. The original stays (its tab may be alive) until this tab's copy
 * is saved, which loses nothing.
 */
const sources = new Map<string, string>();
/** Submissions waiting for the send that carries their text, by `${task}:${field}`. */
const submits = new Map<string, Submission[]>();

/** The person submitted the draft `k`: out from now, and on the undo stack when `on` puts it there. */
function submit(k: string, on?: SaveHooks): Submission {
  const s = submission(k);
  on?.sent?.(s.promise);
  awaitSend(k, s);
  return s;
}
/** `s` takes the answer of the next new send of `k`. */
const awaitSend = (k: string, s: Submission) => submits.set(k, [...(submits.get(k) ?? []), s]);

/** No send will carry `k`'s waiting submissions: their outcome isn't known, so each stays a barrier on the undo stack. */
function unsent(k: string): void {
  for (const s of submits.get(k) ?? []) s.fail(new Error("Not sent"));
  submits.delete(k);
}

export interface SaveHooks {
  /**
   * Called once the save is submitted (Enter, Keep mine), with its write's answer to come, as the list's rename puts
   * it on the undo stack then. A resend or an autosave is never a new submission.
   */
  sent?: (p: Promise<Written>) => void;
  /** Called when the save waits for Keep mine or Use theirs, as the list's rename opens the task to ask. */
  conflict?: () => void;
  /**
   * Called when a save attempt failed (offline, refused, or no room to store it), with what Retry should do: send the
   * draft again, or for text storage couldn't take, try that same text over the same revision again.
   */
  failed?: (error: string, retry: () => void) => void;
}

/** The callbacks a title submitted without its editor gets (Undo, the conflict prompt): the rename's own (actions.tsx). */
let renameHooks: ((id: string) => SaveHooks) | null = null;
export function setRenameHooks(fn: (id: string) => SaveHooks): void {
  renameHooks = fn;
}

const key = (id: string, field: Field) => `${id}:${field}`;
const parse = (k: string): [string, Field] => {
  const at = k.lastIndexOf(":");
  return [k.slice(0, at), k.slice(at + 1) as Field];
};
const storageKey = (k: string) => `${PREFIX}${tabId}:${k}`;
const newGen = () => Math.random().toString(36).slice(2, 10);
/** The revision in `r<rev>`, or null for anything else (a write id this page's pending write shows). */
const revOf = (v: string | undefined): number | null =>
  v !== undefined && /^r\d+$/.test(v) ? Number(v.slice(1)) : null;
/** This page's localStorage, read once (reading it can throw where storage is blocked). */
const storage: Storage | undefined = (() => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
})();
const store = (): Storage | undefined => storage;

/**
 * Writes `value` under `name` and reads it back: false when storage is unavailable or full. A failed write to a `fresh`
 * key leaves nothing behind; one over an existing value leaves that value as it was.
 */
function put(name: string, value: string, fresh = false): boolean {
  const s = store();
  if (!s) return false;
  try {
    s.setItem(name, value);
    if (s.getItem(name) === value) return true;
  } catch {
    // Full or blocked.
  }
  if (fresh)
    try {
      s.removeItem(name);
    } catch {
      // Nothing to undo.
    }
  return false;
}

/** A draft as stored: without what lives in memory only. */
const stored = (d: Draft): string =>
  JSON.stringify(d, (k, v: unknown) => (k === "shown" || k === "waiting" ? undefined : v));

/**
 * Stores one of this tab's drafts, or removes it once it's gone or set aside, and redraws the field. Answers whether
 * storage now holds it: false when the write failed, and the draft lives for this session only.
 */
function changed(k: string): boolean {
  const d = drafts.get(k);
  let ok = true;
  if (d && !d.aside) ok = put(storageKey(k), stored(d));
  else
    try {
      store()?.removeItem(storageKey(k));
    } catch {
      // Unavailable.
    }
  for (const l of listeners.get(k) ?? []) l();
  return ok;
}

/**
 * Text typed in an editor whose text the saver doesn't send (a subtask being added or renamed, the Add link and rename
 * dialogs), by `${task}:${slot}`. Stored on every change, under this tab like a draft and handed over the same way on a
 * reload (`adopt`), so the row can go (an Undo, a Redo, a deletion anywhere) without losing it; the Undo guard counts it
 * as unsaved text (`unsavedIn`). `opened` is what the editor opened on, `at` which item it edits.
 *
 * Two rules keep it from being lost or sent unasked:
 * - A stored copy goes only once its write is confirmed (`sendLocal`). The editor empties at once, but what it sent
 *   stays stored beside what's typed next until the write is answered; a write that fails puts the text back. A copy
 *   taken from another tab's storage goes then too, and only while that tab's key still holds what was copied.
 * - Text this page didn't type in the field (`held`: another tab's, moved here by the page, or put back after a failed
 *   write) is sent only when the person chooses to (Enter, a pick), never by a blur. Typing over it makes it their own.
 */
export interface LocalText {
  text: string;
  opened?: string;
  at?: number;
  /** A subtask rename's: the id of the subtask it renames. A rename kept before subtask ids has none (`bindLocal`). */
  sub?: string;
  /** Sent only by the person's own choice (see above). */
  held?: true;
  /**
   * Typed in a dialog, before its pick: not an edit yet, so it neither clears Redo nor holds back an Undo or Redo that
   * removes the task (`unsavedIn`); storage keeps it through the removal either way.
   */
  dialog?: true;
}
/** A text sent and not yet answered, with the other tabs' copies it was taken from (name to what was copied). */
interface Sent {
  v: LocalText;
  from?: Map<string, string>;
}
const LOCAL_PREFIX = "scott-workspace.local:";
const locals = new Map<string, LocalText>();
/** What each slot sent whose write isn't answered yet: stored with the slot's text (`sent`). */
const localSent = new Map<string, Sent[]>();
const localListeners = new Set<() => void>();
/** Raised on every change to `locals`, so a reader of several slots knows when to read them again (`useLocalsOf`). */
let localVersion = 0;
const localNotify = (): void => {
  localVersion++;
  for (const l of localListeners) l();
};
/**
 * Without Web Locks: every key a slot's text was copied from (its tab may be alive, so the original stays), with the
 * value copied. Each goes once that text's write is confirmed, if it still holds that value (`sendLocal`).
 */
const localSources = new Map<string, Map<string, string>>();
/** This tab's keys whose text a slot now holds too (`moveLocal`): they go once the slot is stored, or let go. */
const localAlso = new Map<string, Set<string>>();
const localKey = (k: string) => `${LOCAL_PREFIX}${tabId}:${k}`;
const removeStored = (names: Iterable<string>): void => {
  try {
    for (const name of names) store()?.removeItem(name);
  } catch {
    // Unavailable.
  }
};
/** Stores slot `k` (its text and what it sent), or removes it once it holds neither, and redraws its editors. */
function localChanged(k: string): boolean {
  const v = locals.get(k),
    out = localSent.get(k);
  let ok = true;
  if (v || out) {
    ok = put(
      localKey(k),
      JSON.stringify(out ? { ...(v ?? { text: "" }), sent: out.map((x) => x.v) } : v),
    );
  } else {
    removeStored([localKey(k)]);
    localSources.delete(k);
  }
  // The text those keys held is stored here now, or let go with it.
  if (ok) {
    removeStored(localAlso.get(k) ?? []);
    localAlso.delete(k);
  }
  localNotify();
  return ok;
}
/**
 * Keeps what an editor of task `id` holds in `slot` now; nothing to keep (blank, or what it opened on) lets it go. Text
 * typed in a field is a new edit, as typing in a title is: Redo can't put an undone step back over it.
 */
export function keepLocal(id: string, slot: string, v: LocalText): void {
  startSaver();
  const k = `${id}:${slot}`;
  if (!v.text.trim() || v.text === v.opened) return dropLocal(id, slot);
  if (!v.dialog) clearRedo();
  locals.set(k, v);
  localChanged(k);
}
/** The editor cancelled what it holds in `slot`; what it sent stays until answered. */
export function dropLocal(id: string, slot: string): void {
  const k = `${id}:${slot}`;
  told.delete(`local:${k}`);
  const had = locals.delete(k);
  if (localSources.delete(k) || had) localChanged(k);
}
/**
 * The editor submitted what it holds in `slot`, written by `write`: a promise of a value once written, or of null (or a
 * rejection) when not. The editor empties now; the text stays stored until the write is confirmed, then goes with the
 * other tabs' copies it came from that still hold what was copied. A write that fails, which may still have landed, puts
 * the text back in the slot, after anything typed since, to send again by hand (`held`): never resent on its own.
 */
export function sendLocal(id: string, slot: string, write: unknown): void {
  const k = `${id}:${slot}`;
  const v = locals.get(k);
  if (!v) return;
  const s: Sent = { v, from: localSources.get(k) };
  locals.delete(k);
  localSources.delete(k);
  localSent.set(k, [...(localSent.get(k) ?? []), s]);
  localChanged(k);
  const answered = (ok: boolean) => {
    const left = (localSent.get(k) ?? []).filter((x) => x !== s);
    if (left.length) localSent.set(k, left);
    else localSent.delete(k);
    if (ok) {
      const s0 = store();
      const unchanged = [...(s.from ?? [])].filter(([name, raw]) => s0?.getItem(name) === raw);
      removeStored(unchanged.map(([name]) => name));
    } else {
      const now = locals.get(k);
      locals.set(k, { ...(now ?? s.v), text: join(now?.text, s.v.text), held: true });
      for (const [name, raw] of s.from ?? []) sourcesOf(k).set(name, raw);
    }
    localChanged(k);
  };
  Promise.resolve(write).then(
    (r) => answered(r !== null && r !== undefined),
    () => answered(false),
  );
}
const join = (...texts: (string | undefined)[]): string =>
  texts.filter((x): x is string => !!x?.trim()).join(" ");
const sourcesOf = (k: string): Map<string, string> => {
  let m = localSources.get(k);
  if (!m) localSources.set(k, (m = new Map()));
  return m;
};
/**
 * Moves the text kept in `from` to the end of `into`'s, as text the person didn't type there (`held`). The copy stored
 * for `from` goes once the joined text is stored, so storage that can't take it loses nothing.
 */
export function moveLocal(id: string, from: string, into: string): void {
  const kf = `${id}:${from}`,
    ki = `${id}:${into}`;
  const v = locals.get(kf);
  if (!v) return;
  locals.set(ki, { text: join(locals.get(ki)?.text, v.text), held: true });
  locals.delete(kf);
  for (const [name, raw] of localSources.get(kf) ?? []) sourcesOf(ki).set(name, raw);
  localSources.delete(kf);
  // What `from` sent is still out, so its record stays: it drops the moved text only once `into` holds it in storage.
  if (localSent.has(kf)) {
    if (localChanged(ki)) localChanged(kf);
    return;
  }
  let also = localAlso.get(ki);
  if (!also) localAlso.set(ki, (also = new Set()));
  also.add(localKey(kf));
  localChanged(ki);
}
/**
 * Records which subtask (`sub`, its id) a rename kept before subtask ids belongs to, found once by its text, so it stays
 * on that subtask. Not an edit: it doesn't clear Redo.
 */
export function bindLocal(id: string, slot: string, sub: string): void {
  const k = `${id}:${slot}`;
  const v = locals.get(k);
  if (!v || v.sub === sub) return;
  locals.set(k, { ...v, sub });
  localChanged(k);
}
export const localOf = (id: string, slot: string): LocalText | undefined =>
  locals.get(`${id}:${slot}`);
/** Whether any editor of task `id` holds text kept here, sent or not; `fields` only, not a dialog's text. */
export const hasLocal = (id: string, { fields = false } = {}): boolean => {
  for (const [k, v] of locals)
    if (k.slice(0, k.lastIndexOf(":")) === id && !(fields && v.dialog)) return true;
  for (const k of localSent.keys()) if (k.slice(0, k.lastIndexOf(":")) === id) return true;
  return false;
};
/** `localOf`, for an editor: re-renders when it changes (a reload's text adopted after the editor opened, too). */
export const useLocal = (id: string, slot: string): LocalText | undefined =>
  useSyncExternalStore(
    (f) => (localListeners.add(f), () => void localListeners.delete(f)),
    () => locals.get(`${id}:${slot}`),
    () => undefined,
  );

const NO_LOCALS: [string, LocalText][] = [];
/** Every text kept for task `id` in a slot whose name starts with `prefix`, as [slot, text]; redraws as they change. */
export function useLocalsOf(id: string, prefix: string): [string, LocalText][] {
  const read = useRef<{ v: number; out: [string, LocalText][] } | null>(null);
  return useSyncExternalStore(
    (f) => (localListeners.add(f), () => void localListeners.delete(f)),
    () => {
      if (read.current?.v !== localVersion) {
        const at = `${id}:${prefix}`;
        read.current = {
          v: localVersion,
          out: [...locals].flatMap(([k, v]): [string, LocalText][] =>
            k.startsWith(at) ? [[k.slice(id.length + 1), v]] : [],
          ),
        };
      }
      return read.current.out;
    },
    () => NO_LOCALS,
  );
}

/**
 * A subtask editor of task `id` (the task page's or the list's): what it holds in `slot`, kept as it's typed, and
 * whether its row is busy (an Undo or Redo of it is out), when it takes no typing. The one hook those editors read.
 */
export function useRowText(id: string, slot: string) {
  const kept = useLocal(id, slot);
  const busy = useLocked(id);
  return {
    kept,
    busy,
    keep: (v: LocalText) => keepLocal(id, slot, v),
    drop: () => dropLocal(id, slot),
    send: (write: unknown) => sendLocal(id, slot, write),
  };
}

/**
 * A dialog's text over task `keep.id` (Add link, rename), kept in `keep.slot` as it's typed, so a reload, a close the
 * person didn't aim at the dialog (a notification's button, a context menu going), or the task's removal loses none of
 * it: the dialog opens on it next time. It shows what the slot holds, text that comes back while it's open included (a
 * failed pick's, a reload's). `pick` runs the dialog's choice with the text and sends it (`sendLocal`); `discard` (Esc)
 * lets go of the text it shows, as a tap outside a modal dialog does (Layers.tsx). Without `keep`, a plain field
 * starting at `initial`.
 */
export function useDialogText(keep: { id: string; slot: string } | undefined, initial: string) {
  const id = keep?.id ?? "",
    slot = keep?.slot ?? "";
  const kept = useLocal(id, slot);
  const [q, setQ] = useState(() => kept?.text ?? initial);
  // What the dialog shows, as the slot last held it or as typed.
  const shown = useRef(q);
  // The slot changed from elsewhere: its text holds what this dialog kept, so showing it replaces nothing.
  useEffect(() => {
    if (!kept || kept.text === shown.current) return;
    shown.current = kept.text;
    setQ(kept.text);
  }, [kept]);
  return {
    q,
    set: (v: string) => {
      shown.current = v;
      setQ(v);
      if (keep) keepLocal(id, slot, { text: v, opened: initial, dialog: true });
    },
    pick: (run: () => unknown) => {
      const r = run();
      if (keep) sendLocal(id, slot, r);
    },
    discard: () => {
      if (keep && localOf(id, slot)?.text === shown.current) dropLocal(id, slot);
    },
  };
}

/** Sets a field's draft, keeps its editors' view in step, and stores it. */
function setDraft(k: string, d: Draft): boolean {
  if (d.shown) Object.assign(d.shown, { text: d.notes, base: d.base, gen: d.gen });
  drafts.set(k, d);
  return changed(k);
}

/** The draft for a field, if one is waiting for the server. */
export const draftOf = (id: string, field: Field): Draft | undefined => drafts.get(key(id, field));

/** The draft for a field, or what `pick` takes from it, redrawing only when that field's draft changes. */
export function useDraft(id: string, field: Field): Draft | undefined;
export function useDraft<T>(id: string, field: Field, pick: (d: Draft | undefined) => T): T;
export function useDraft(
  id: string,
  field: Field,
  pick: (d: Draft | undefined) => unknown = (d) => d,
): unknown {
  const k = key(id, field);
  // One subscription per field for the component's life: a new function each render would resubscribe every render.
  const subscribe = useCallback((l: () => void) => subscribeTo(k, l), [k]);
  const snap = () => pick(drafts.get(k));
  return useSyncExternalStore(subscribe, snap, snap);
}

/** Listens for changes to one field's draft. */
function subscribeTo(k: string, l: () => void): () => void {
  let set = listeners.get(k);
  if (!set) listeners.set(k, (set = new Set()));
  set.add(l);
  return () => {
    set.delete(l);
    if (!set.size) listeners.delete(k);
  };
}

/**
 * What a field shows outside its own editor (a list row, the task page): this tab's text while its save waits or
 * failed. Not a draft waiting for Keep mine or Use theirs, which may be another tab's, nor a blank rename.
 */
export const pendingText = (d: Draft | undefined): string | undefined =>
  d && !d.conflict && !d.invalid ? d.notes : undefined;

/**
 * What a field shows now, to capture when an editor opens or redisplays: this tab's draft, else the task's text as this
 * page holds it, with its revision. A `rename` opens on a blank rename left before but not on a draft waiting for Keep
 * mine or Use theirs; the task page the other way round.
 */
export function shownOf(id: string, field: Field, mode: "page" | "rename" = "page"): Shown {
  const d = drafts.get(key(id, field));
  if (d && (mode === "rename" ? !d.conflict : !d.invalid))
    return (d.shown ??= { text: d.notes, base: d.base, gen: d.gen });
  const t = getModel().task(id);
  const v = t?._v?.[field];
  const base = revOf(v);
  if (base !== null || !v) return { text: t?.[field] ?? "", base };
  // A write of this page's not answered yet: its reply names the revision the text will be at.
  const answer = answerOf(v)?.then((r) => r?.[id]?.[field] ?? null);
  return { text: t?.[field] ?? "", base: null, ...(answer ? { answer } : {}) };
}

/**
 * Records `value`, typed in an editor that showed `shown` just before, and sends it after a pause (not while
 * `editing`, the inline rename's unsubmitted text). Answers what the editor shows now, to pass with the next change: the
 * same object, kept in step with the draft. Answers null when a draft the editor didn't show couldn't be set aside
 * (storage full): that draft stays, and unless `quiet`, the person is told and offered a Copy of `value`.
 */
export function edit(
  id: string,
  field: Field,
  value: string,
  shown: Shown,
  { editing = false, quiet = false }: { editing?: boolean; quiet?: boolean } = {},
): Shown | null {
  startSaver();
  // A new edit, sent or not: Redo can't put an undone step back over it.
  clearRedo();
  const k = key(id, field);
  let d = drafts.get(k);
  // Typing builds on a draft only when the editor showed it. Otherwise (a rename over a draft the task page holds, or a
  // draft taken over while the field was focused) that text is stored apart, unowned, for the next page to ask about.
  // A blank rename holds nothing to keep, so it simply goes.
  if (d && d.gen !== shown.gen) {
    if (d.invalid) drop(k);
    else if (!park(k, d)) {
      if (!quiet) noRoom(field, value);
      return null;
    }
    d = undefined;
  }
  const next: Draft = d
    ? { ...d, notes: value, at: Date.now(), edit: newGen() }
    : {
        notes: value,
        base: shown.base,
        at: Date.now(),
        v: FORMAT,
        gen: newGen(),
        edit: newGen(),
        shown,
      };
  delete next.invalid;
  next.shown ??= shown;
  if (editing) {
    next.unsubmitted = true;
    if (next.opened === undefined) {
      next.opened = shown.text;
      if (d) next.openedOnDraft = true;
    }
  } else {
    delete next.unsubmitted;
    delete next.opened;
    delete next.openedOnDraft;
  }
  if (!d && next.base === null && shown.answer) {
    next.waiting = true;
    waitFor(k, next.gen, shown.answer);
  }
  setDraft(k, next);
  clearTimeout(timers.get(k));
  timers.delete(k);
  if (!editing)
    timers.set(
      k,
      setTimeout(() => {
        timers.delete(k);
        void send(k);
      }, SAVE_PAUSE_MS),
    );
  return next.shown;
}

/** A draft typed over this page's write still waiting for its reply takes that write's revision once it's answered. */
function waitFor(k: string, gen: string, answer: Promise<number | null>): void {
  void answer.then((rev) => {
    const d = drafts.get(k);
    if (!d || d.gen !== gen) return;
    delete d.waiting;
    if (rev !== null && d.base === null) setDraft(k, { ...d, base: rev });
    if (!timers.has(k)) void send(k);
  });
}

/** Tells the person a new text couldn't be kept beside an unsaved one, with a Copy of it. */
function noRoom(field: Field, value: string): void {
  const text = field === "notes" ? documentText(value) : value;
  const clipboard = globalThis.navigator?.clipboard;
  toast(
    tr("tasks.save.noRoom", {
      what: tr(field === "title" ? "tasks.save.title" : "tasks.save.notes"),
    }),
    false,
    "error",
    clipboard
      ? {
          label: tr("tasks.save.copy"),
          run: () => void clipboard.writeText(text).catch(() => undefined),
        }
      : undefined,
  );
}

/**
 * The inline rename went away unsubmitted (its row was removed, or the page that had it reloaded): its text is
 * submitted by the rules Enter follows. Trimmed; unchanged from what it opened with (`opened`), it saves nothing; blank,
 * it stays a draft that's neither sent nor shown as the title; otherwise it's saved with the rename's callbacks, so it's
 * undoable, and offered for Copy if the task is gone.
 */
export function release(
  id: string,
  field: Field,
  opened: Shown,
  on?: SaveHooks,
  submitted = false,
): void {
  const k = key(id, field);
  const d = drafts.get(k);
  if (!d?.unsubmitted) return;
  const text = field === "title" ? d.notes.trim() : d.notes;
  const { unsubmitted, opened: was, openedOnDraft, ...rest } = d;
  void unsubmitted;
  void was;
  void openedOnDraft;
  const given = on ?? (field === "title" ? renameHooks?.(id) : undefined);
  // Left blank or unchanged over a draft it opened on (an unsaved title): that draft goes back, as Esc or Enter would
  // put it, and is sent as the rename it was, with the rename's Undo.
  if (opened.gen === d.gen && (!text || text === opened.text)) {
    if (given && !hooksOf(k, d)) hooks.set(k, { gen: d.gen, on: given });
    if (given && !submitted) submit(k, given);
    return cancel(id, field, opened);
  }
  if (!text) {
    // Blank: nothing is sent, so a submission of it (Keep mine) ends now.
    setDraft(k, { ...rest, invalid: true });
    return unsent(k);
  }
  if (text === opened.text) return cancel(id, field, opened);
  setDraft(k, { ...rest, notes: text, edit: newGen() });
  if (given) hooks.set(k, { gen: d.gen, on: given });
  if (given && !submitted) submit(k, given);
  flush(id, field);
}

/**
 * The inline rename was cancelled: the text it held goes, and a draft it opened on goes back to what it was (`opened`,
 * captured when the editor opened).
 */
export function cancel(id: string, field: Field, opened: Shown): void {
  const k = key(id, field);
  const d = drafts.get(k);
  if (!d?.unsubmitted) return;
  if (d.gen !== opened.gen) return discard(id, field);
  const { unsubmitted, opened: was, openedOnDraft, ...rest } = d;
  void unsubmitted;
  void was;
  void openedOnDraft;
  const blank = field === "title" && !opened.text.trim();
  setDraft(k, {
    ...rest,
    notes: opened.text,
    edit: newGen(),
    ...(blank ? { invalid: true as const } : {}),
  });
  if (!blank) flush(id, field);
  else unsent(k);
}

/**
 * Saves `value` now, typed over `shown`: what a rename editor does when it's submitted. When storage can't take it
 * beside an unsaved draft the person hasn't settled, nothing changes and `on.failed` gets a Retry of this same text over
 * the same revision. Answers whether storage holds the text now, as this field's draft: from then on the draft's own
 * rules keep it until the server has it.
 */
export function save(
  id: string,
  field: Field,
  value: string,
  shown: Shown,
  on: SaveHooks = {},
): boolean {
  const opened = { ...shown };
  const next = edit(id, field, value, shown, { quiet: on.failed !== undefined });
  if (!next) {
    if (on.failed)
      on.failed(
        tr("tasks.save.noRoom", {
          what: tr(field === "title" ? "tasks.save.title" : "tasks.save.notes"),
        }),
        () => void save(id, field, value, { ...opened }, on),
      );
    return false;
  }
  const k = key(id, field);
  hooks.set(k, { gen: next.gen!, on });
  submit(k, on);
  flush(id, field);
  try {
    const raw = store()?.getItem(storageKey(k));
    return !!raw && (JSON.parse(raw) as Draft).notes === value;
  } catch {
    return false;
  }
}

/** Sends a field's draft now, as leaving the field or the task does. */
export function flush(id: string, field: Field): void {
  const k = key(id, field);
  clearTimeout(timers.get(k));
  timers.delete(k);
  void send(k);
}

/** Sends every failed draft again. */
export function retry(): void {
  for (const [k, d] of drafts) if (d.failed) void send(k);
}

/**
 * Sends every draft that isn't being typed or sent: what a reconnect does. A draft waiting for Keep mine or Use theirs
 * isn't sent, but is checked again, so its task's deletion elsewhere still offers its text.
 */
function resume(): void {
  for (const k of drafts.keys()) if (!timers.has(k)) void send(k);
  for (const k of locals.keys()) localGone(k);
}

/**
 * Kept text (`keepLocal`) for a task deleted in another window, which no editor here can open any more: offered for Copy
 * once per text, as a draft is (`goneElsewhere`), and kept until it's copied or dismissed. A task this page deleted
 * keeps its text for Restore, which brings it back.
 */
function localGone(k: string): void {
  const v = locals.get(k);
  const [id, slot] = [k.slice(0, k.lastIndexOf(":")), k.slice(k.lastIndexOf(":") + 1)];
  if (!v || getModel().task(id) || deletedBy(id) !== "elsewhere") return;
  if (told.get(`local:${k}`) === v.text) return;
  told.set(`local:${k}`, v.text);
  goneNotice(`local:${k}`, v.text, () => {
    // Only the text the notification was about: a newer one typed since stays.
    if (locals.get(k)?.text === v.text) dropLocal(id, slot);
  });
}

/**
 * Tells the person that text kept for a task deleted elsewhere can't be saved, one notice per draft (`key`), with the
 * text in it so it can be read anywhere. Copy text copies it and lets it go (`drop`); where the clipboard isn't available
 * (not a secure context) the action is Dismiss.
 */
function goneNotice(key: string, text: string, drop: () => void): void {
  const clipboard = globalThis.navigator?.clipboard;
  toast(
    tr("tasks.save.gone"),
    false,
    "error",
    {
      label: tr(clipboard ? "tasks.save.copy" : "tasks.save.dismiss"),
      run: () =>
        void (clipboard ? clipboard.writeText(text) : Promise.resolve())
          .then(drop)
          .catch(() => undefined),
    },
    { key, text },
  );
}

/** Sends a field's failed draft again. */
export function retryField(id: string, field: Field): void {
  void send(key(id, field));
}

/**
 * Which draft a notification was made for: its generation and edit. A notification's action (Copy, Dismiss, Retry) acts
 * only on that draft; once its task and field hold a newer one (typed on, restored, or made again), the action leaves it
 * alone, and Copy still copies the text the notification was about.
 */
type DraftMark = { k: string; gen: string; edit: string | undefined; notes: string };
const markOf = (k: string, d: Draft): DraftMark => ({
  k,
  gen: d.gen,
  edit: d.edit,
  notes: d.notes,
});
function stillDraft(m: DraftMark): boolean {
  const d = drafts.get(m.k);
  return !!d && d.gen === m.gen && d.edit === m.edit && d.notes === m.notes;
}

/** Drops a field's draft, keeping what the task holds. */
export function discard(id: string, field: Field): void {
  const k = key(id, field);
  told.delete(k);
  if (drafts.has(k)) settled(k, null);
  else drop(k);
}

/** Forgets a field's draft and everything kept for it. */
function drop(k: string): void {
  unsent(k);
  clearTimeout(timers.get(k));
  timers.delete(k);
  hooks.delete(k);
  sources.delete(k);
  drafts.delete(k);
  changed(k);
}

/** The hooks given for draft `d`, if it's still the draft they were given for. */
const hooksOf = (k: string, d: Draft | undefined): SaveHooks | undefined => {
  const h = hooks.get(k);
  return h && d && h.gen === d.gen ? h.on : undefined;
};

/**
 * A draft is done with: drops it. When the server holds its text at revision `rev`, its editors build on that revision
 * next, and the copy it was taken from goes too; a discarded draft (null) leaves the original to its tab.
 */
function settled(k: string, rev: number | null): void {
  const d = drafts.get(k);
  const from = sources.get(k);
  drop(k);
  if (!d) return;
  // Its text is on the server: a submission of it that Undo couldn't confirm says so.
  if (rev !== null) landed(k);
  if (d.shown) {
    delete d.shown.gen;
    d.shown.text = d.notes;
    if (rev !== null) d.shown.base = rev;
  }
  if (!from || rev === null) return;
  try {
    const raw = store()?.getItem(from);
    if (raw && (JSON.parse(raw) as Draft).notes === d.notes) store()?.removeItem(from);
  } catch {
    // Unreadable: leave it.
  }
}

/**
 * Stores a draft apart, under no tab, and lets it go from this one; reads it back first. False, changing nothing, when
 * storage can't take it.
 */
function park(k: string, d: Draft): boolean {
  const { conflict, failed, aside, unsubmitted, opened, openedOnDraft, shown, waiting, ...rest } =
    d;
  void openedOnDraft;
  void conflict;
  void failed;
  void aside;
  void unsubmitted;
  void opened;
  void shown;
  void waiting;
  if (
    !put(
      `${PREFIX}parked_${Math.random().toString(36).slice(2, 8)}:${k}`,
      JSON.stringify(rest),
      true,
    )
  )
    return false;
  drop(k);
  // Its editor no longer holds a draft: what it types next starts one of its own.
  if (d.shown) delete d.shown.gen;
  // drop() removed this tab's stored copy; the parked one is the draft now.
  return true;
}

/**
 * Keeps a conflicting draft over what the task holds now, and sends it. Reads first, so "now" is the other window's
 * save rather than what this page held when the server refused. The send is a new save over the revision just read: an
 * earlier attempt whose outcome wasn't known is let go, since this save replaces whatever it did.
 */
export async function keepMine(id: string, field: Field): Promise<void> {
  const k = key(id, field);
  const d0 = drafts.get(k);
  // Submitted now, before the read: Undo waits for it from the click. It waits for a send only after the read, which
  // may try (and refuse) the draft still asked about.
  const s = submission(k);
  // A step of its own either way (the rename's, or a plain one): Undo then puts back what it writes over.
  (
    (
      hooksOf(k, d0) ??
      (field === "title" && (d0?.unsure || d0?.unsubmitted) ? renameHooks?.(id) : undefined)
    )?.sent ?? step
  )(s.promise);
  await refresh();
  awaitSend(k, s);
  const d = drafts.get(k),
    now = revOf(confirmedTask(id)?._v?.[field]);
  // Only the draft the click chose is kept: one discarded and typed anew meanwhile was never submitted.
  if (!d || now === null || d.gen !== d0?.gen || d.edit !== d0?.edit) return unsent(k);
  const { attempt, conflict, ...rest } = d;
  void attempt;
  void conflict;
  const gen = d.gen ?? newGen();
  setDraft(k, { ...rest, v: FORMAT, base: now, gen });
  // A rename from before renames said what they opened on, kept: submitted by the rename's rules, trimmed and with its
  // Undo. Kept as it is even when it reads as what it opened on, since that may be an unsaved title it held.
  if (rest.unsure) return keepUnsure(id, field, k, { ...rest, base: now, gen });
  // Another tab's inline rename, still being typed: kept by the rules its own editor would have submitted it by.
  if (rest.unsubmitted)
    return release(
      id,
      field,
      { text: rest.opened ?? "", base: now, ...(rest.openedOnDraft ? { gen } : {}) },
      undefined,
      true,
    );
  void send(k);
}

/** Keeps an `unsure` rename (`askIfRenaming`): trimmed, never blank, sent with the rename's callbacks. */
function keepUnsure(id: string, field: Field, k: string, d: Draft): void {
  const { unsure, unsubmitted, opened, ...rest } = d;
  void unsure;
  void unsubmitted;
  void opened;
  const text = field === "title" ? rest.notes.trim() : rest.notes;
  if (!text) {
    setDraft(k, { ...rest, invalid: true });
    return unsent(k);
  }
  setDraft(k, { ...rest, notes: text, edit: newGen() });
  const given = field === "title" ? renameHooks?.(id) : undefined;
  if (given) hooks.set(k, { gen: rest.gen, on: given });
  void send(k);
}

type Decision = "none" | "apply" | "conflict" | "wait";

/**
 * Opening a task decides what to do with a draft left from before: send it, drop it, or ask. Answers `wait` while the
 * draft is still being typed or sent, or before the workspace has loaded.
 */
export function reopen(id: string, field: Field): Decision {
  startSaver();
  const k = key(id, field);
  if (inFlight.has(k) || timers.has(k)) return "wait";
  const r = decide(k);
  if (r === "apply") void send(k);
  return r;
}

/**
 * Checks a draft against the server's confirmed snapshot before it's sent, by revision: sends it when the field may
 * still be at the revision it was typed over (the server checks), and asks when someone else saved since. A read never
 * drops a draft: only its own save's reply does (`send`).
 */
function decide(k: string): Decision {
  const d = drafts.get(k);
  if (!d) return "none";
  if (!getConn().ready) return "wait";
  const [id, field] = parse(k);
  const held = confirmedTask(id);
  // A task this page made that the server hasn't confirmed yet: the save waits for its create.
  if (!held && getModel().task(id)) return "wait";
  if (!held) {
    // Gone only on the server's word; checked before a conflict, so a draft waiting for an answer still gets its Copy.
    const by = deletedBy(id);
    if (d.invalid) {
      // A blank rename holds nothing to offer.
      if (by === "elsewhere") drop(k);
    } else if (by === "here") {
      // This page deleted it or moved it to the trash (an action, an Undo, a Redo): the text stays stored, as for a
      // deletion elsewhere, so Restore or Undo brings it back, after a reload too. Recently removed says it's kept.
      if (d.aside) setDraft(k, { ...d, aside: undefined });
    } else if (by === "elsewhere") goneElsewhere(k, d, field);
    return "wait";
  }
  if (d.aside) setDraft(k, { ...d, aside: undefined });
  // This page shows the task removed (its own delete or undo isn't answered yet): wait for the server's word.
  if (!getModel().task(id)) return "wait";
  if (d.invalid) return "wait";
  if (d.conflict) return "conflict";
  if (d.unsubmitted) return "wait";
  // Stored before this scheme: no revision to go by, so the person decides.
  if (d.v !== FORMAT) {
    ask(k, d);
    return "conflict";
  }
  // A save whose outcome isn't known goes again first, under its own write id (see the header).
  if (d.attempt) return "apply";
  const at = revOf(held._v?.[field]);
  if (at === null) return "wait";
  if (d.waiting) return "wait";
  // No revision to save over, or someone else saved since: the person decides. A stale snapshot (below the base)
  // decides nothing; the server checks.
  if (d.base === null || at > d.base) {
    ask(k, d);
    return "conflict";
  }
  return "apply";
}

/** Marks a draft as waiting for Keep mine or Use theirs, and tells whoever started it. */
function ask(k: string, d: Draft): void {
  const on = hooksOf(k, d);
  setDraft(k, { ...d, failed: undefined, conflict: true });
  on?.conflict?.();
}

/**
 * The task was deleted in another window: the text stays until the person copies or dismisses it, and hears about it
 * once per page. Where the clipboard isn't available the action only dismisses.
 */
function goneElsewhere(k: string, d: Draft, field: Field): void {
  const stamp = `${d.gen}:${d.edit ?? ""}`;
  if (told.get(k) === stamp) return;
  told.set(k, stamp);
  const mark = markOf(k, d);
  goneNotice(k, field === "notes" ? documentText(d.notes) : d.notes, () => {
    if (stillDraft(mark)) discard(...parse(k));
  });
}

async function send(k: string): Promise<void> {
  if (inFlight.has(k)) return;
  const decision = decide(k);
  if (decision !== "apply") {
    // Asked about or gone, or waiting with no write out whose answer could let it go (a create, a delete): no send will
    // carry what was submitted.
    if (submits.has(k) && (decision !== "wait" || !whenWritten(() => void send(k)))) unsent(k);
    return;
  }
  const [id, field] = parse(k);
  const d0 = drafts.get(k)!;
  // The attempt is stored before the request, so a tab that closes before the reply still resends it under its id.
  const attempt = d0.attempt ?? {
    wid: newWid(),
    text: d0.notes,
    base: d0.base,
    edit: (d0.edit ??= newGen()),
  };
  const d = { ...d0, attempt, failed: undefined };
  setDraft(k, d);
  inFlight.add(k);
  const on = hooksOf(k, d);
  // Retry from a notification sends this draft again, never a newer one typed since (its own editor sends that).
  const mark = markOf(k, d);
  const again = () => void (stillDraft(mark) && retryField(id, field));
  try {
    const p = run(
      {
        kind: "updateTask",
        id,
        patch: { [field]: attempt.text },
        from: { [field]: attempt.base === null ? [] : [`r${attempt.base}`] },
      },
      attempt.wid,
    );
    // A new attempt carries the newest text: the submissions waiting take its answer. A resend answers only its own.
    if (!d0.attempt) {
      for (const s of submits.get(k) ?? []) s.follow(p);
      submits.delete(k);
    }
    const r = await p;
    const rev = r.versions?.[id]?.[field];
    const now = drafts.get(k);
    // Only this draft's reply settles it: one that replaced it meanwhile (a rename over it) keeps its own.
    if (now && now.gen === d.gen) {
      const { attempt: done, ...rest } = now;
      void done;
      if (rev === undefined) {
        // A reply that doesn't name the revision it left can't confirm anything: read, and let the person decide.
        ask(k, rest);
        void refresh();
      } else {
        // An answer never moves the draft back to an older revision than one it already knows.
        const base = Math.max(rev, now.base ?? rev);
        // Settled only by the reply to the very edit the draft holds: text typed again after this send (the same string
        // included) waits on its own revisions, so a peer's save read meanwhile is asked about, not overwritten.
        if (
          attempt.edit !== undefined &&
          now.edit === attempt.edit &&
          !timers.has(k) &&
          !now.unsubmitted
        ) {
          if (now.shown) now.shown.base = base;
          settled(k, base);
        } else {
          // Typed again since (the same text included): the newer edit builds on this revision and is sent over it below,
          // so the server decides it; its own reply clears it, or a peer's save since is asked about.
          setDraft(k, { ...rest, base });
        }
      }
    }
  } catch (e) {
    const now = drafts.get(k);
    if (now && now.gen === d.gen) {
      const code = refusalOf(e);
      if (code === undefined) {
        // No answer: the save may have landed or not. It stays the attempt, sent again under the same id.
        setDraft(k, { ...now, failed: errorText(e) });
        on?.failed?.(errorText(e), again);
      } else {
        // Refused: it wrote nothing, so the attempt is over.
        const { attempt: done, ...rest } = now;
        void done;
        if (code === "conflict") {
          // Another window saved first: keep the draft and ask, and read the other save so Use theirs shows it and Keep
          // mine replaces it.
          ask(k, rest);
          void refresh();
        } else {
          setDraft(k, { ...rest, failed: errorText(e) });
          on?.failed?.(errorText(e), again);
          // Gone: read, so the server's snapshot says so and the person is offered the text.
          if (code === "not_found") void refresh();
        }
      }
    }
  } finally {
    inFlight.delete(k);
    if (drafts.has(k)) changed(k);
  }
  // Typed again while this one was out, or this was an earlier attempt resent: send the newest edit, unless a pause
  // timer will. Text typed back to what was sent goes too: only its own save's reply clears it.
  const next = drafts.get(k);
  if (
    next &&
    !next.failed &&
    !next.conflict &&
    !next.unsubmitted &&
    !next.attempt &&
    next.edit !== attempt.edit &&
    !timers.has(k)
  )
    void send(k);
  // Failed, asked about or done, with nothing more to send: what was submitted meanwhile has no send to carry it.
  else if (!timers.has(k)) unsent(k);
}

/** Undo's guard: refuses an undo that would remove a task this tab holds unsaved text for (a blank rename isn't text). */
function unsavedIn(entries: UndoEntry[]): string | null {
  for (const e of entries)
    if (e.table === "tasks" && e.before === null) {
      if (hasLocal(e.id, { fields: true })) return tr("tasks.save.undoUnsaved");
      for (const field of ["title", "notes"] as const) {
        const d = drafts.get(key(e.id, field));
        if (d && !d.invalid) return tr("tasks.save.undoUnsaved");
      }
    }
  return null;
}

/**
 * When the first format-5 saver went live (BBP-250 round 4's build, 2026-12-03 01:47:51 UTC). A format-5 draft typed
 * before then was converted from format 4 by that build, which dropped an open rename's markers (`converted`).
 */
const FORMAT_5_LIVE = Date.UTC(2026, 11, 3, 1, 47, 51);

/**
 * Whether a format-5 title draft may be an open inline rename that round 4's build converted from format 4: it kept
 * such a rename as a conflict but dropped what said it was one. Such a draft is one typed before format 5 went live (or
 * stored with no time), waiting for Keep mine or Use theirs, and not marked as a rename. A draft from then that waits for
 * an ordinary conflicting save matches too, and is kept as a rename: trimmed, never blank, with the rename's Undo.
 */
const converted = (d: Draft, field: Field): boolean =>
  field === "title" &&
  d.v === FORMAT &&
  d.conflict === true &&
  !d.unsubmitted &&
  !d.unsure &&
  !(typeof d.at === "number" && d.at >= FORMAT_5_LIVE);

/** A draft stored by an earlier format, read as this one: format 3's versions and unsubmitted rename carry over. */
function upgrade(
  raw: Draft & { sent?: string[]; editing?: true; base: unknown; wrote?: unknown },
  field: Field,
): Draft {
  // Stored before edits had ids: a new one, which no reply answers, so only its revisions settle it.
  raw.edit ??= newGen();
  // Round 5 recorded the revision an earlier edit's save left, for a read to settle by; reads settle nothing now.
  delete raw.wrote;
  if (converted(raw, field)) return { ...raw, unsure: true };
  if (raw.v === FORMAT) return raw;
  if (raw.v === 4) return askIfRenaming({ ...raw, v: FORMAT });
  const out: Draft & { sent?: string[]; editing?: true } = { ...raw, base: null };
  delete out.sent;
  delete out.editing;
  if (raw.editing) out.unsubmitted = true;
  if (raw.v === 3) {
    const revs = (Array.isArray(raw.base) ? (raw.base as string[]) : [])
      .map((v) => revOf(v))
      .filter((n): n is number => n !== null);
    out.base = revs.length ? Math.max(...revs) : null;
    out.v = FORMAT;
    // Its saves sent without an answer were named by write ids, which name no revision now: the person decides.
    if (raw.sent?.length) out.conflict = true;
  }
  return askIfRenaming(out);
}

/**
 * An open inline rename stored before renames recorded what they opened on: it may hold the only copy of an unsaved
 * title, so it's kept and asked about (Keep mine, Use theirs), never submitted or dropped by a guess. It stays a
 * rename (`unsure`), so keeping it submits it as one. Left blank, the text it opened with is what's kept.
 */
function askIfRenaming(d: Draft): Draft {
  if (!d.unsubmitted) return d;
  const out: Draft = {
    ...d,
    notes: d.notes.trim() ? d.notes : (d.opened ?? d.notes),
    conflict: true,
    unsure: true,
  };
  delete out.openedOnDraft;
  if (!out.notes.trim()) out.invalid = true;
  return out;
}

/**
 * Takes over a closed tab's local text (`keepLocal`) as `adopt` takes its drafts: moved with Web Locks, copied without.
 * It comes as `held` text, sent only when the person here chooses to. What that tab sent without an answer may or may
 * not have landed, so it comes back as text too, after what the field held.
 */
function adoptLocal(s: Storage, name: string, live: Set<string> | null): void {
  const parts = name.slice(LOCAL_PREFIX.length).split(":");
  if (parts.length !== 3) return;
  const [owner, id, slot] = parts as [string, string, string];
  if (owner === tabId || live?.has(LOCK_PREFIX + owner)) return;
  const k = `${id}:${slot}`;
  const raw = s.getItem(name);
  let texts: LocalText[];
  try {
    const rec = JSON.parse(raw ?? "") as LocalText & { sent?: LocalText[] };
    texts = [rec, ...(Array.isArray(rec.sent) ? rec.sent : [])].filter(
      (x) => typeof x?.text === "string" && x.text.trim(),
    );
    if (typeof rec?.text !== "string") throw new Error("not text");
  } catch {
    return;
  }
  const first = texts[0];
  if (!first || raw === null) return;
  const { sent: _sent, ...rest } = first as LocalText & { sent?: unknown };
  void _sent;
  const v: LocalText = { ...rest, text: join(...texts.map((x) => x.text)), held: true };
  const mine = locals.get(k);
  if (mine) {
    // Another copy of the same text goes with this tab's; a different one waits for a later pass.
    if (live === null && mine.text === v.text) sourcesOf(k).set(name, raw);
    return;
  }
  locals.set(k, v);
  const kept = put(localKey(k), JSON.stringify(v));
  if (live !== null && kept) s.removeItem(name);
  else if (live === null) sourcesOf(k).set(name, raw);
  localNotify();
}

/**
 * Takes over drafts left by tabs that are gone (their lock is released), parked drafts and drafts stored by earlier
 * versions, then sends or asks about each as a reopen would. A rename left unsubmitted is submitted by Enter's rules
 * (`release`). Runs one tab at a time, when the page starts and again at its first server read (a reloaded page's old
 * lock may outlive the first pass); a live page never takes drafts later, so the tab that reopens is the one that gets
 * them back. A draft for a field this tab already has one for stays where it is until this tab's is settled.
 */
async function adopt(): Promise<void> {
  const s = store();
  if (!s) return;
  const take = async (): Promise<{ taken: string[]; renames: [string, Shown][] }> => {
    const live = locks
      ? new Set(((await locks.query()).held ?? []).map((l) => l.name ?? ""))
      : null;
    const legacy = s.getItem(LEGACY_KEY);
    if (legacy) {
      try {
        for (const [k, d] of Object.entries(JSON.parse(legacy) as Record<string, Draft>))
          if (!put(PREFIX + k, JSON.stringify(d), true)) throw new Error("no room");
        s.removeItem(LEGACY_KEY);
      } catch {
        // Unreadable, or no room to move it: leave it for a later pass.
      }
    }
    const names: string[] = [];
    // The names first: adopting a kept text stores it under this tab and removes the old copy, which moves every later
    // key's index, so reading keys by index while adopting would skip some.
    const all = Array.from({ length: s.length }, (_, i) => s.key(i));
    for (const name of all) {
      if (name?.startsWith(PREFIX)) names.push(name);
      else if (name?.startsWith(LOCAL_PREFIX)) adoptLocal(s, name, live);
    }
    const taken: string[] = [],
      renames: [string, Shown][] = [];
    for (const name of names) {
      const parts = name.slice(PREFIX.length).split(":");
      // `<tab>:<task>:<field>`, or round 2's `<task>:<field>` with no owner.
      const owner = parts.length === 3 ? parts[0]! : null;
      if (owner === tabId || (owner && live?.has(LOCK_PREFIX + owner))) continue;
      const k = parts.slice(-2).join(":");
      const raw = s.getItem(name);
      if (!raw) continue;
      let d: Draft;
      try {
        d = upgrade(JSON.parse(raw) as Draft & { base: unknown }, parse(k)[1]);
      } catch {
        s.removeItem(name);
        continue;
      }
      const mine = drafts.get(k);
      if (mine && mine.notes !== d.notes) continue;
      // A tab known to be gone hands its draft over; without Web Locks the owner may be alive, so it's only copied, and
      // asked about rather than sent: its owner may be sending it too.
      const handed = live !== null || !owner;
      // This tab's own copy is in storage (a copy that failed to store is retried on the next pass, not trusted).
      let kept = mine !== undefined && s.getItem(storageKey(k)) !== null;
      if (!mine) {
        const copy: Draft = { ...d, gen: d.gen ?? newGen() };
        delete copy.failed;
        delete copy.aside;
        // Another tab's inline rename keeps what it is, so Keep mine submits it by its rules (`keepMine`).
        if (!handed) copy.conflict = true;
        drafts.set(k, copy);
        kept = changed(k);
        taken.push(k);
        if (handed && copy.unsubmitted && !copy.unsure)
          renames.push([
            k,
            {
              text: copy.opened ?? "",
              base: null,
              ...(copy.openedOnDraft ? { gen: copy.gen } : {}),
            },
          ]);
      }
      // The original goes only once the copy is stored, so a failed copy can't lose the text.
      if (handed && kept) s.removeItem(name);
      else if (!handed) sources.set(k, name);
    }
    return { taken, renames };
  };
  let got: { taken: string[]; renames: [string, Shown][] };
  try {
    got = locks ? await locks.request(ADOPT_LOCK, take) : await take();
  } catch {
    return;
  }
  // An editor that opened on a draft (an unsaved title) left unchanged puts that draft back, failed save and all.
  for (const [k, opened] of got.renames) release(...parse(k), opened);
  for (const k of got.taken) if (!timers.has(k)) void send(k);
  for (const k of locals.keys()) localGone(k);
}

let started = false;
/**
 * Starts the saver for this page: adopts drafts left behind now, resumes every waiting draft after each read that
 * reaches the server, and guards undo. The Workspace page calls it on mount; every edit and reopen calls it too.
 */
export function startSaver(): void {
  if (started) return;
  started = true;
  let reached = false;
  onServerReached(() => {
    if (!reached) void adopt();
    reached = true;
    resume();
  });
  guardUndo(unsavedIn);
  void adopt();
}

/** For tests: how many entries each of the saver's tables holds, which drafts and live editors bound. */
export function retained(): Record<string, number> {
  return {
    drafts: drafts.size,
    timers: timers.size,
    inFlight: inFlight.size,
    listeners: listeners.size,
    hooks: hooks.size,
    told: told.size,
    locals: locals.size,
    localSent: localSent.size,
    localSources: localSources.size,
    localAlso: localAlso.size,
    sources: sources.size,
  };
}
