// Saves every title and description edit (the task page's fields, the list's inline rename and its Rename menu), and
// keeps what was typed until the server has it. One rule covers them all:
//
// - A save replaces only text this window showed. Each draft's `from` starts as the text the field displayed when
//   typing began; after a save is confirmed it becomes that saved text. The server writes only when the task still
//   holds one of those (the op's `from`, required by the contract for title and notes) and otherwise refuses with
//   `conflict`; the draft is then kept and waits for Keep mine or Use theirs, so both texts survive.
// - Each tab owns its drafts. They're stored per tab (`scott-workspace.draft:<tab>:<task>:<field>`), and only the
//   owner sends or removes them. A tab that closed or reloaded leaves its drafts behind; the next tab to load adopts
//   them once the owner's lock is gone (Web Locks), so reopening brings the text back instead of another tab dropping
//   it. Without Web Locks a tab adopts every other tab's drafts: the owner still holds its copy, and the server check
//   turns a duplicate into a drop (same text) or a conflict.
// - Absence isn't loss. A draft for a task this page shows as gone waits until the server's own snapshot says so (an
//   optimistic delete or undo may be refused), and even then the text stays until it's copied. Undo refuses outright
//   to remove a task this tab holds unsaved text for.
//
// A draft is sent after a pause in typing, one request per field at a time with the latest text winning. A failed save
// keeps the draft, marked failed for Retry, and every waiting draft is tried again after each read that reaches the
// server.
import { useSyncExternalStore } from "react";
import { t as tr } from "../../shared/i18n";
import { documentText } from "../../shared/documentContent";
import { restoreNote, type NoteDraft } from "../../shared/noteDrafts";
import type { UndoEntry } from "../../shared/sync";
import {
  confirmedHas,
  errorText,
  getConn,
  getModel,
  guardUndo,
  onOwnDelete,
  onServerReached,
  refresh,
  run,
  type OpReturn,
} from "./data";
import { toast } from "./store";

export type Field = "title" | "notes";

export interface Draft extends NoteDraft {
  /** Why the last save failed, until the next attempt. */
  failed?: string;
  /** The field changed elsewhere too: waits for Keep mine or Use theirs instead of sending. */
  conflict?: true;
  /** Its task was deleted on this page: held in memory only, in case undo brings the task back. */
  aside?: true;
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

/** This tab's drafts by `${task}:${field}`. */
const drafts = new Map<string, Draft>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const inFlight = new Set<string>();
const listeners = new Set<() => void>();
/** What to do when a draft sent from a rename editor is sent or conflicts; not stored, so gone after a reload. */
const hooks = new Map<string, SaveHooks>();
/** Drafts for tasks the server has deleted that this page already told the person about. */
const told = new Set<string>();
/** Tasks this page deleted itself. */
const deletedHere = new Set<string>();
/**
 * Without Web Locks: where each copied draft came from. The original stays (its tab may be alive) until this tab's copy
 * settles with the same text, which loses nothing.
 */
const sources = new Map<string, string>();

export interface SaveHooks {
  /** Called with the write once it's sent, as the list's rename puts it on the undo stack. */
  sent?: (p: Promise<OpReturn>) => void;
  /** Called when the save waits for Keep mine or Use theirs, as the list's rename opens the task to ask. */
  conflict?: () => void;
}

const key = (id: string, field: Field) => `${id}:${field}`;
const parse = (k: string): [string, Field] => {
  const at = k.lastIndexOf(":");
  return [k.slice(0, at), k.slice(at + 1) as Field];
};
const storageKey = (k: string) => `${PREFIX}${tabId}:${k}`;
/** This page's localStorage, read once (reading it can throw where storage is blocked). */
const storage: Storage | undefined = (() => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
})();
const store = (): Storage | undefined => storage;

/** Stores one of this tab's drafts, or removes it once it's gone or set aside, and redraws. */
function changed(k: string): void {
  try {
    const d = drafts.get(k);
    if (d && !d.aside) store()?.setItem(storageKey(k), JSON.stringify(d));
    else store()?.removeItem(storageKey(k));
  } catch {
    // Storage full or unavailable: the draft still lives for this session.
  }
  for (const l of listeners) l();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** The draft for a field, if one is waiting for the server. */
export const draftOf = (id: string, field: Field): Draft | undefined => drafts.get(key(id, field));

/** The draft for a field, or what `pick` takes from it, redrawing only when that changes. */
export function useDraft(id: string, field: Field): Draft | undefined;
export function useDraft<T>(id: string, field: Field, pick: (d: Draft | undefined) => T): T;
export function useDraft(
  id: string,
  field: Field,
  pick: (d: Draft | undefined) => unknown = (d) => d,
): unknown {
  const snap = () => pick(drafts.get(key(id, field)));
  return useSyncExternalStore(subscribe, snap, snap);
}

/**
 * Records `value`, typed in a field that showed `shown` just before, and sends it after a pause. `shown` starts a new
 * draft's `from`; a draft already waiting keeps its own, and stays in conflict until Keep mine or Use theirs.
 */
export function edit(id: string, field: Field, value: string, shown: string): void {
  startSaver();
  const k = key(id, field);
  let d = drafts.get(k);
  // Typing builds on a draft only when the field showed it. Otherwise (a rename over a draft the task page holds, or a
  // draft taken over while the field was focused) that text goes back to storage unowned, for the next page to ask about.
  if (d && d.notes !== shown) {
    park(k, d);
    d = undefined;
  }
  drafts.set(
    k,
    d ? { ...d, notes: value, at: Date.now() } : { notes: value, from: [shown], at: Date.now() },
  );
  // Stored at once, so a reload or a phone suspending the page inside the pause keeps what was typed.
  changed(k);
  clearTimeout(timers.get(k));
  timers.set(
    k,
    setTimeout(() => {
      timers.delete(k);
      void send(k);
    }, SAVE_PAUSE_MS),
  );
}

/** Saves `value` now, typed over `shown`: what a rename editor does when it's submitted. */
export function save(
  id: string,
  field: Field,
  value: string,
  shown: string,
  on: SaveHooks = {},
): void {
  hooks.set(key(id, field), on);
  edit(id, field, value, shown);
  flush(id, field);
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

/** Sends every draft that isn't being typed, sent or asked about: what a reconnect does. */
function resume(): void {
  for (const [k, d] of drafts) if (!d.conflict && !timers.has(k)) void send(k);
}

/** Sends a field's failed draft again. */
export function retryField(id: string, field: Field): void {
  void send(key(id, field));
}

/** Drops a field's draft, keeping what the task holds. */
export function discard(id: string, field: Field): void {
  const k = key(id, field);
  clearTimeout(timers.get(k));
  timers.delete(k);
  hooks.delete(k);
  told.delete(k);
  if (drafts.has(k)) settled(k, null);
}

/**
 * A draft is done with: drops it. When the server holds its text (`text`), the copy it was taken from with that text
 * goes too; a discarded copy (null) leaves the original to its tab, which may still want it.
 */
function settled(k: string, text: string | null): void {
  drafts.delete(k);
  hooks.delete(k);
  changed(k);
  const from = sources.get(k);
  sources.delete(k);
  if (!from || text === null) return;
  try {
    const raw = store()?.getItem(from);
    if (raw && (JSON.parse(raw) as Draft).notes === text) store()?.removeItem(from);
  } catch {
    // Unreadable: leave it.
  }
}

/** Puts a draft back in storage under no tab, and lets it go from this one. */
function park(k: string, d: Draft): void {
  clearTimeout(timers.get(k));
  timers.delete(k);
  hooks.delete(k);
  try {
    store()?.setItem(
      `${PREFIX}parked_${Math.random().toString(36).slice(2, 8)}:${k}`,
      JSON.stringify({ ...d, conflict: undefined, failed: undefined, aside: undefined }),
    );
  } catch {
    // Storage unavailable: this page keeps no second copy.
  }
  drafts.delete(k);
  sources.delete(k);
}

/**
 * Keeps a conflicting draft over what the task holds now, and sends it. Reads first, so "now" is the other window's
 * save rather than what this page held when the server refused; until a read lands, the server refuses again.
 */
export async function keepMine(id: string, field: Field): Promise<void> {
  await refresh();
  const k = key(id, field);
  const d = drafts.get(k),
    now = held(id, field);
  if (!d || now === undefined) return;
  drafts.set(k, { ...d, conflict: undefined, from: addBase(d.from, now) });
  changed(k);
  void send(k);
}

/**
 * Adds a value the field may have been saved as. The first base, what the field showed when typing began, always stays,
 * so failed sends while typing on can't push it out and make the task look changed elsewhere; at most four are kept
 * (validators.ts bounds `from` the same).
 */
function addBase(from: readonly string[], value: string): string[] {
  if (from.includes(value)) return [...from];
  const [first, ...rest] = from;
  return first === undefined ? [value] : [first, ...[...rest, value].slice(-3)];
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

/** What the task holds for a field now; undefined when the page shows the task as gone. */
const held = (id: string, field: Field): string | undefined => getModel().task(id)?.[field];

/** Checks a draft against the task before it's sent, dropping it or marking a conflict as restoreNote says. */
function decide(k: string): Decision {
  const d = drafts.get(k);
  if (!d) return "none";
  if (d.conflict) return "conflict";
  if (!getConn().ready) return "wait";
  const [id, field] = parse(k);
  const now = held(id, field);
  if (now === undefined) {
    // Gone only on the server's word; an optimistic removal may yet be refused. A task this page deleted keeps its
    // draft in memory only, so undoing the delete brings the text back and a reload lets it go.
    if (deletedHere.has(id)) {
      if (!d.aside) {
        drafts.set(k, { ...d, aside: true });
        changed(k);
      }
    } else if (confirmedHas(id) === false) goneElsewhere(k, d, field);
    return "wait";
  }
  if (d.aside) {
    drafts.set(k, { ...d, aside: undefined });
    changed(k);
  }
  const r = restoreNote(d, now);
  if (r === "clear") {
    settled(k, d.notes);
    return "none";
  }
  if (r === "conflict") ask(k, d);
  return r;
}

/** Marks a draft as waiting for Keep mine or Use theirs, and tells whoever started it. */
function ask(k: string, d: Draft): void {
  drafts.set(k, { ...d, failed: undefined, conflict: true });
  changed(k);
  const on = hooks.get(k);
  hooks.delete(k);
  on?.conflict?.();
}

/**
 * The task was deleted in another window: the text stays until the person copies or dismisses it, and hears about it
 * once per page. Where the clipboard isn't available the action only dismisses.
 */
function goneElsewhere(k: string, d: Draft, field: Field): void {
  if (told.has(k)) return;
  told.add(k);
  const text = field === "notes" ? documentText(d.notes) : d.notes;
  const clipboard = globalThis.navigator?.clipboard;
  toast(tr("tasks.save.gone"), false, "error", {
    label: tr(clipboard ? "tasks.save.copy" : "tasks.save.dismiss"),
    run: () =>
      void (clipboard ? clipboard.writeText(text) : Promise.resolve())
        .then(() => discard(...parse(k)))
        .catch(() => undefined),
  });
}

/** The server refused a save because the field changed elsewhere (EditConflict, refusal code `conflict`). */
const isConflict = (e: unknown): boolean =>
  typeof e === "object" && e !== null && (e as { code?: unknown }).code === "conflict";

async function send(k: string): Promise<void> {
  if (inFlight.has(k) || decide(k) !== "apply") return;
  const d = drafts.get(k)!;
  const [id, field] = parse(k);
  const value = d.notes;
  inFlight.add(k);
  // While the save is out, typing builds on text that may or may not have landed, so either is an acceptable base.
  drafts.set(k, { ...d, failed: undefined, from: addBase(d.from, value) });
  changed(k);
  const on = hooks.get(k);
  try {
    const p = run({ kind: "updateTask", id, patch: { [field]: value }, from: { [field]: d.from } });
    on?.sent?.(p);
    if (on) hooks.set(k, { conflict: on.conflict });
    await p;
    hooks.delete(k);
    const now = drafts.get(k);
    // Saved: that text is now the only base, so a later save can't replace a revert made elsewhere meanwhile.
    if (now && now.notes === value && !timers.has(k)) settled(k, value);
    else if (now) drafts.set(k, { ...now, from: [value] });
  } catch (e) {
    const now = drafts.get(k);
    // Another window saved first: keep the draft and ask, with the bases from before this send, and read the other
    // save so Use theirs shows it and Keep mine replaces it.
    if (now && isConflict(e)) {
      ask(k, { ...now, from: d.from });
      void refresh();
    } else if (now) drafts.set(k, { ...now, failed: errorText(e) });
  } finally {
    inFlight.delete(k);
    changed(k);
  }
  // Typed again while this one was out: send the newer text, unless a pause timer will.
  const next = drafts.get(k);
  if (next && !next.failed && !next.conflict && next.notes !== value && !timers.has(k))
    void send(k);
}

/** Undo's guard: refuses an undo that would remove a task this tab holds unsaved text for. */
function unsavedIn(entries: UndoEntry[]): string | null {
  for (const e of entries)
    if (e.table === "tasks" && e.before === null)
      for (const field of ["title", "notes"] as const)
        if (drafts.has(key(e.id, field))) return tr("tasks.save.undoUnsaved");
  return null;
}

/**
 * Takes over drafts left by tabs that are gone (their lock is released), parked drafts and drafts stored by earlier
 * versions, then sends or asks about each as a reopen would. Runs one tab at a time, when the page starts and again at
 * its first server read (a reloaded page's old lock may outlive the first pass); a live page never takes drafts later,
 * so the tab that reopens is the one that gets them back. A draft for a field this tab already has one for stays where
 * it is until this tab's is settled.
 */
async function adopt(): Promise<void> {
  const s = store();
  if (!s) return;
  const take = async (): Promise<string[]> => {
    const live = locks
      ? new Set(((await locks.query()).held ?? []).map((l) => l.name ?? ""))
      : null;
    const legacy = s.getItem(LEGACY_KEY);
    if (legacy) {
      try {
        for (const [k, d] of Object.entries(JSON.parse(legacy) as Record<string, Draft>))
          s.setItem(PREFIX + k, JSON.stringify(d));
      } catch {
        // Unreadable: nothing to move.
      }
      s.removeItem(LEGACY_KEY);
    }
    const names: string[] = [];
    for (let i = 0; i < s.length; i++) {
      const name = s.key(i);
      if (name?.startsWith(PREFIX)) names.push(name);
    }
    const taken: string[] = [];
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
        d = JSON.parse(raw) as Draft;
      } catch {
        s.removeItem(name);
        continue;
      }
      const mine = drafts.get(k);
      if (mine && mine.notes !== d.notes) continue;
      if (!mine) {
        drafts.set(k, { ...d, failed: undefined, aside: undefined });
        changed(k);
        taken.push(k);
      }
      // A tab known to be gone hands its draft over; without Web Locks the owner may be alive, so it's only copied.
      if (live || !owner) s.removeItem(name);
      else sources.set(k, name);
    }
    return taken;
  };
  let taken: string[];
  try {
    taken = locks ? await locks.request(ADOPT_LOCK, take) : await take();
  } catch {
    return;
  }
  for (const k of taken) if (!timers.has(k)) void send(k);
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
  onOwnDelete((id) => void deletedHere.add(id));
  void adopt();
}
