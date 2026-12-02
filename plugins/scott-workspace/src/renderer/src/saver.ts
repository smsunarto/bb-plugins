// Saves every title and description edit (the task page's fields, the list's inline rename and its Rename menu), and
// keeps what was typed until the server has it. One rule covers them all:
//
// - A save replaces only a version this window showed or wrote. The server gives each title and description a version
//   that changes whenever its text does and is never reused (server/docs.ts). A draft's `from` starts as the version of
//   the text the field displayed when typing began, and gains the write id of each save it sends (the version that save
//   leaves). The server writes only while the field is still at one of those and otherwise refuses with `conflict`; the
//   draft is then kept and waits for Keep mine or Use theirs, so both texts survive. Comparing versions, not text, means
//   a revert to the same text elsewhere still counts as a change, and a reply that never came still names its write.
// - A draft is cleared only on the server's word: the reply to that draft's own save, or a confirmed snapshot (never
//   this page's optimistic one) holding its text. A reply updates only the draft it was sent for (`gen`).
// - Each tab owns its drafts. They're stored per tab (`scott-workspace.draft:<tab>:<task>:<field>`), and only the
//   owner sends or removes them. A tab that closed or reloaded leaves its drafts behind; the next tab to load adopts
//   them once the owner's lock is gone (Web Locks), so reopening brings the text back instead of another tab dropping
//   it. The original is removed only once the copy is stored. Without Web Locks the owner may be alive, so a tab only
//   copies other tabs' drafts and asks about each (Keep mine or Use theirs); it never sends one on its own. Drafts
//   stored before versions existed ask the same way.
// - Absence isn't loss. A draft for a task this page shows as gone waits until the server's own snapshot says so (an
//   optimistic delete or undo may be refused). A task this page deleted keeps its draft in memory only, so undoing the
//   delete brings it back; one deleted elsewhere keeps its draft until it's copied. Undo refuses outright to remove a
//   task this tab holds unsaved text for.
//
// A draft is sent after a pause in typing, one request per field at a time with the latest text winning. A failed save
// keeps the draft, marked failed for Retry, and every waiting draft is tried again after each read that reaches the
// server.
import { useSyncExternalStore } from "react";
import { t as tr } from "../../shared/i18n";
import { documentText } from "../../shared/documentContent";
import type { UndoEntry } from "../../shared/sync";
import {
  confirmedTask,
  deletedBy,
  errorText,
  getConn,
  getModel,
  guardUndo,
  newWid,
  onServerReached,
  refresh,
  run,
  type OpReturn,
} from "./data";
import { toast } from "./store";

export type Field = "title" | "notes";

export interface Draft {
  /** The typed text (named `notes` for both fields, as stored by earlier versions). */
  notes: string;
  /** The field versions this text may replace: what the field showed, and each save this draft sent. */
  from: string[];
  at: number;
  /** 2 when `from` holds versions; drafts stored before versions hold texts there and only ask. */
  v?: 2;
  /** Which draft this is: a save's reply updates the draft only while it's still the one that was sent. */
  gen?: string;
  /** Why the last save failed, until the next attempt. */
  failed?: string;
  /** The field changed elsewhere too, or the draft came from a tab that may still be open: waits for Keep mine or Use theirs instead of sending. */
  conflict?: true;
  /** Its task was deleted on this page: held in memory only, in case undo brings the task back. */
  aside?: true;
}

/** How long typing pauses before the draft is sent. */
export const SAVE_PAUSE_MS = 400;
/** How many versions a draft keeps; validators.ts bounds `from` the same. */
const MAX_BASES = 8;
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
/** What to do when a draft sent from a rename editor is sent, conflicts or fails, by the draft it was given for. */
const hooks = new Map<string, { gen: string | undefined; on: SaveHooks }>();
/** Drafts for tasks the server has deleted that this page already told the person about. */
const told = new Set<string>();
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
  /** Called when the save failed (offline, refused), as the list's rename offers Retry where its editor closed. */
  failed?: (error: string) => void;
}

const key = (id: string, field: Field) => `${id}:${field}`;
const parse = (k: string): [string, Field] => {
  const at = k.lastIndexOf(":");
  return [k.slice(0, at), k.slice(at + 1) as Field];
};
const storageKey = (k: string) => `${PREFIX}${tabId}:${k}`;
const newGen = () => Math.random().toString(36).slice(2, 10);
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
 * Stores one of this tab's drafts, or removes it once it's gone or set aside, and redraws. Answers whether storage now
 * matches: false when the write failed (storage full or unavailable), and the draft lives for this session only.
 */
function changed(k: string): boolean {
  let ok = true;
  try {
    const d = drafts.get(k);
    if (d && !d.aside) store()?.setItem(storageKey(k), JSON.stringify(d));
    else store()?.removeItem(storageKey(k));
    ok = store() !== undefined;
  } catch {
    ok = false;
  }
  for (const l of listeners) l();
  return ok;
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** The draft for a field, if one is waiting for the server. */
export const draftOf = (id: string, field: Field): Draft | undefined => drafts.get(key(id, field));

/**
 * What a field shows outside its own editor (a list row, a rename editor opening): this tab's text while its save
 * waits or failed. Not a draft waiting for Keep mine or Use theirs, which may be another tab's and isn't the task's.
 */
export const pendingText = (d: Draft | undefined): string | undefined =>
  d && !d.conflict ? d.notes : undefined;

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
 * The version of `shown`, the text a field displayed: the page's own when it still shows that text (an unanswered save
 * of this page's shows that save's write id), else the confirmed one when the server holds that text. None when
 * neither does (an optimistic undo showing text the server may refuse), so the save asks rather than guess.
 */
function shownVersions(id: string, field: Field, shown: string): string[] {
  for (const t of [getModel().task(id), confirmedTask(id)])
    if (t && t[field] === shown && t._v?.[field]) return [t._v[field]];
  return [];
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
    d
      ? { ...d, notes: value, at: Date.now() }
      : {
          notes: value,
          from: shownVersions(id, field, shown),
          at: Date.now(),
          v: 2,
          gen: newGen(),
        },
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
  edit(id, field, value, shown);
  const k = key(id, field);
  hooks.set(k, { gen: drafts.get(k)?.gen, on });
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

/**
 * Sends every draft that isn't being typed or sent: what a reconnect does. A draft waiting for Keep mine or Use theirs
 * isn't sent, but is checked again, so its task's deletion elsewhere still offers its text.
 */
function resume(): void {
  for (const k of drafts.keys()) if (!timers.has(k)) void send(k);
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

/** The hooks given for draft `d`, if it's still the draft they were given for. */
const hooksOf = (k: string, d: Draft | undefined): SaveHooks | undefined => {
  const h = hooks.get(k);
  return h && d && h.gen === d.gen ? h.on : undefined;
};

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
    now = confirmedTask(id)?._v?.[field];
  if (!d || now === undefined) return;
  // A draft stored before versions held texts in `from`; Keep mine starts it over on the version just read.
  const from = d.v === 2 ? d.from : [];
  drafts.set(k, { ...d, v: 2, conflict: undefined, from: addBase(from, now) });
  changed(k);
  void send(k);
}

/** Adds a version the field may be at, keeping the latest MAX_BASES. Versions are never reused, so any is safe to keep. */
function addBase(from: readonly string[], version: string): string[] {
  if (from.includes(version)) return [...from];
  return [...from, version].slice(-MAX_BASES);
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
 * Checks a draft against the server's confirmed snapshot before it's sent: drops it when the server holds its text,
 * sends it when the field is still at a version it may replace, and otherwise asks.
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
    if (by === "here") {
      // This page deleted it: keep the text in memory only, so undoing the delete brings it back and a reload lets it go.
      if (!d.aside) {
        drafts.set(k, { ...d, aside: true });
        changed(k);
      }
    } else if (by === "elsewhere") goneElsewhere(k, d, field);
    return "wait";
  }
  if (d.aside) {
    drafts.set(k, { ...d, aside: undefined });
    changed(k);
  }
  // This page shows the task removed (its own delete or undo isn't answered yet): wait for the server's word.
  if (!getModel().task(id)) return "wait";
  if (held[field] === d.notes) {
    settled(k, d.notes);
    return "none";
  }
  if (d.conflict) return "conflict";
  const at = held._v?.[field];
  if (d.v === 2 && at !== undefined && d.from.includes(at)) return "apply";
  ask(k, d);
  return "conflict";
}

/** Marks a draft as waiting for Keep mine or Use theirs, and tells whoever started it. */
function ask(k: string, d: Draft): void {
  const on = hooksOf(k, d);
  drafts.set(k, { ...d, failed: undefined, conflict: true });
  changed(k);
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

/** The server's refusal code: `conflict` when the field changed elsewhere, `not_found` when the task is gone. */
const codeOf = (e: unknown): unknown =>
  typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;

async function send(k: string): Promise<void> {
  if (inFlight.has(k) || decide(k) !== "apply") return;
  const d = drafts.get(k)!;
  const [id, field] = parse(k);
  const value = d.notes,
    wid = newWid();
  inFlight.add(k);
  // While the save is out, the field may or may not be at the version it leaves, so either is an acceptable base; the
  // write id goes in first, so a tab that closes before the reply still knows its own write.
  drafts.set(k, { ...d, failed: undefined, from: addBase(d.from, wid) });
  changed(k);
  const on = hooksOf(k, d);
  try {
    const p = run(
      { kind: "updateTask", id, patch: { [field]: value }, from: { [field]: d.from } },
      wid,
    );
    on?.sent?.(p);
    await p;
    const now = drafts.get(k);
    // Saved, and only this draft's reply settles it: one that replaced it meanwhile (a rename over it) keeps its own.
    if (now && now.gen === d.gen) {
      hooks.delete(k);
      if (now.notes === value && !timers.has(k)) settled(k, value);
    }
  } catch (e) {
    const now = drafts.get(k);
    if (now && now.gen === d.gen) {
      if (codeOf(e) === "conflict") {
        // Another window saved first: keep the draft and ask, and read the other save so Use theirs shows it and Keep
        // mine replaces it.
        ask(k, now);
        void refresh();
      } else {
        drafts.set(k, { ...now, failed: errorText(e) });
        hooks.delete(k);
        on?.failed?.(errorText(e));
        // Gone: read, so the server's snapshot says so and the person is offered the text.
        if (codeOf(e) === "not_found") void refresh();
      }
    }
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
        s.removeItem(LEGACY_KEY);
      } catch {
        // Unreadable, or no room to move it: leave it for a later pass.
      }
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
      // A tab known to be gone hands its draft over; without Web Locks the owner may be alive, so it's only copied, and
      // asked about rather than sent: its owner may be sending it too.
      const handed = live !== null || !owner;
      // This tab's own copy is in storage (a copy that failed to store is retried on the next pass, not trusted).
      let stored = mine !== undefined && s.getItem(storageKey(k)) !== null;
      if (!mine) {
        drafts.set(k, {
          ...d,
          gen: d.gen ?? newGen(),
          failed: undefined,
          aside: undefined,
          ...(handed ? {} : { conflict: true as const }),
        });
        stored = changed(k);
        taken.push(k);
      }
      // The original goes only once the copy is stored, so a failed copy can't lose the text.
      if (handed && stored) s.removeItem(name);
      else if (!handed) sources.set(k, name);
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
  void adopt();
}
