// Saves every title and description edit (the task page's fields, the list's inline rename and its Rename menu), and
// keeps what was typed until the server has it. One rule covers them all: versions decide, never text, and typed text is
// stored before anything can replace or unmount it.
//
// - A save replaces only a version its editor showed. The server gives each title and description a version, the
//   revision that last changed its text (`r<rev>`, server/docs.ts), which only rises. An editor captures what it shows
//   as a `Shown`: the text with its version, or the draft it's building on. A draft keeps the versions it may replace
//   (`base`: what the editor showed, then the write id of each save the server answered, which the server takes as the
//   field's version while that write is the field's latest) apart from the write ids of saves sent and not yet answered
//   (`sent`), so failed retries never push out what was shown. The server writes only while the field is
//   at one of those and otherwise refuses with `conflict`; the draft then waits for Keep mine or Use theirs.
// - A draft is cleared only on version evidence: its own save's reply, or a confirmed snapshot whose version is this
//   draft's own write, or newer than every version it knows, holding its text. A snapshot older than what the draft
//   knows (a read that hasn't caught up) decides nothing. A reply updates only the draft it was sent for (`gen`).
// - Typed text is durable first. Every keystroke is stored, the inline rename's included (as an unsent draft until it's
//   submitted, so a row removed under it still offers the text). A draft set aside for another is stored, and checked,
//   before it's replaced; when storage can't take it, the original stays and the person is told.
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
import { useCallback, useSyncExternalStore } from "react";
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

/** The draft format this saver writes; anything else in storage is from before it and only asks. */
const FORMAT = 3;

export interface Draft {
  /** The typed text (named `notes` for both fields, as stored by earlier versions). */
  notes: string;
  /**
   * The field versions this text may replace: what its editor showed, and the write id of each save the server
   * answered since (the field's version while that write is its latest; a save of text already there leaves the old one).
   */
  base: string[];
  /** Write ids of saves sent and not answered: each is the version that save leaves, if it landed. */
  sent: string[];
  at: number;
  v?: typeof FORMAT;
  /** Which draft this is: a save's reply, and an editor building on it, match it by this. */
  gen: string;
  /** Why the last save failed, until the next attempt. */
  failed?: string;
  /** The field changed elsewhere too, or the draft came from a tab that may still be open: waits for Keep mine or Use theirs instead of sending. */
  conflict?: true;
  /** Its task was deleted on this page: held in memory only, in case undo brings the task back. */
  aside?: true;
  /** Still being typed in the inline rename: stored, not sent until it's submitted or its editor goes. */
  editing?: true;
}

/** What an editor shows: text, with the versions it was read at, or the draft it's building on (`gen`). */
export interface Shown {
  text: string;
  versions: string[];
  gen?: string;
}

/** How long typing pauses before the draft is sent. */
export const SAVE_PAUSE_MS = 400;
/** How many confirmed versions and unanswered write ids a draft keeps; validators.ts bounds `from` at their sum. */
const MAX_BASE = 4,
  MAX_SENT = 8;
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
/** Who redraws when a field's draft changes, by `${task}:${field}`. */
const listeners = new Map<string, Set<() => void>>();
/** A rename's callbacks, by the draft they were given for; they stay through retries until the draft is done. */
const hooks = new Map<string, { gen: string; on: SaveHooks }>();
/** Drafts for tasks the server has deleted that this page already told the person about. */
const told = new Set<string>();
/**
 * Without Web Locks: where each copied draft came from. The original stays (its tab may be alive) until this tab's copy
 * is saved, which loses nothing.
 */
const sources = new Map<string, string>();
/**
 * The store's revision in each answered write's reply: no lower than the version that write left, so a snapshot's
 * version above it is someone else's later write.
 */
const acked = new Map<string, number>();
/** The versions a settled draft's text is held at, by its gen, for an editor that goes on typing after it settled. */
const settledAs = new Map<string, string[]>();

export interface SaveHooks {
  /** Called with each attempt once it's sent, as the list's rename puts it on the undo stack. */
  sent?: (p: Promise<OpReturn>) => void;
  /** Called when the save waits for Keep mine or Use theirs, as the list's rename opens the task to ask. */
  conflict?: () => void;
  /** Called when a save attempt failed (offline, refused), as the list's rename says so where its editor closed. */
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

/**
 * Stores one of this tab's drafts, or removes it once it's gone or set aside, and redraws the field. Answers whether
 * storage now holds it: false when the write failed, and the draft lives for this session only.
 */
function changed(k: string): boolean {
  const d = drafts.get(k);
  let ok = true;
  if (d && !d.aside) ok = put(storageKey(k), JSON.stringify(d));
  else
    try {
      store()?.removeItem(storageKey(k));
    } catch {
      // Unavailable.
    }
  for (const l of listeners.get(k) ?? []) l();
  return ok;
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
 * What a field shows outside its own editor (a list row, a rename editor opening): this tab's text while its save
 * waits or failed. Not a draft waiting for Keep mine or Use theirs, which may be another tab's and isn't the task's.
 */
export const pendingText = (d: Draft | undefined): string | undefined =>
  d && !d.conflict ? d.notes : undefined;

/**
 * What a field shows now, to capture when an editor opens or redisplays: this tab's draft (a conflicting one only with
 * `conflicts`), else the task's text as this page holds it, with its version.
 */
export function shownOf(id: string, field: Field, conflicts = true): Shown {
  const d = drafts.get(key(id, field));
  if (d && (conflicts || !d.conflict)) return { text: d.notes, versions: [], gen: d.gen };
  const t = getModel().task(id);
  return { text: t?.[field] ?? "", versions: t?._v ? [t._v[field]] : [] };
}

/** A version as this page orders it: an answered write id becomes the revision it landed at. */
const resolve = (v: string): string => {
  const at = acked.get(v);
  return at === undefined ? v : `r${at}`;
};
/** The revision in `r<rev>`, or NaN for a write id not answered yet (unordered). */
const revOf = (v: string): number => (/^r\d+$/.test(v) ? Number(v.slice(1)) : NaN);
/** Whether `at` is a version newer than every one in `known`, all of them ordered. */
function newer(at: string | undefined, known: readonly string[]): boolean {
  if (at === undefined || !known.length) return false;
  const revs = known.map((v) => revOf(resolve(v)));
  if (revs.some(Number.isNaN)) return false;
  return revOf(at) > Math.max(...revs);
}

/** The versions a new draft may replace: what its editor showed, or what the draft it built on was saved at. */
function baseOf(shown: Shown): string[] {
  if (shown.versions.length) return [...shown.versions];
  return (shown.gen && settledAs.get(shown.gen)) || [];
}

/**
 * Records `value`, typed in an editor that showed `shown` just before, and sends it after a pause (not while
 * `editing`, the inline rename's unsubmitted text). Answers what the editor shows now, to pass with the next change; or
 * null when a draft the editor didn't show couldn't be set aside (storage full), which stays and is said.
 */
export function edit(
  id: string,
  field: Field,
  value: string,
  shown: Shown,
  { editing = false }: { editing?: boolean } = {},
): Shown | null {
  startSaver();
  const k = key(id, field);
  let d = drafts.get(k);
  // Typing builds on a draft only when the editor showed it. Otherwise (a rename over a draft the task page holds, or a
  // draft taken over while the field was focused) that text is stored apart, unowned, for the next page to ask about.
  if (d && d.gen !== shown.gen) {
    if (!park(k, d)) {
      noRoom(field, value);
      return null;
    }
    d = undefined;
  }
  const next: Draft = d
    ? { ...d, notes: value, at: Date.now() }
    : { notes: value, base: baseOf(shown), sent: [], at: Date.now(), v: FORMAT, gen: newGen() };
  if (editing) next.editing = true;
  else delete next.editing;
  drafts.set(k, next);
  // Stored at once, so a reload, a phone suspending the page or the row going away inside the pause keeps it.
  changed(k);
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
  return { text: value, versions: [], gen: next.gen };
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
 * The inline rename's editor went away without being submitted or cancelled (its row was removed): its text becomes an
 * ordinary draft, sent like a blur would, or offered for Copy if the task is gone.
 */
export function release(id: string, field: Field, gen: string | undefined): void {
  const k = key(id, field);
  const d = drafts.get(k);
  if (!d?.editing || d.gen !== gen) return;
  const { editing, ...rest } = d;
  void editing;
  drafts.set(k, rest);
  changed(k);
  flush(id, field);
}

/**
 * The inline rename was cancelled: the text it held goes, and a draft it opened on goes back to what it was (`opened`,
 * captured when the editor opened).
 */
export function cancel(id: string, field: Field, opened: Shown): void {
  const k = key(id, field);
  const d = drafts.get(k);
  if (!d?.editing) return;
  if (d.gen === opened.gen) {
    const { editing, ...rest } = d;
    void editing;
    drafts.set(k, { ...rest, notes: opened.text });
    changed(k);
    flush(id, field);
  } else discard(id, field);
}

/** Saves `value` now, typed over `shown`: what a rename editor does when it's submitted. */
export function save(
  id: string,
  field: Field,
  value: string,
  shown: Shown,
  on: SaveHooks = {},
): void {
  const next = edit(id, field, value, shown);
  if (!next) {
    on.failed?.(tr("tasks.save.noRoom", { what: tr("tasks.save.title") }));
    return;
  }
  hooks.set(key(id, field), { gen: next.gen!, on });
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
 * A draft is done with: drops it. When the server holds its text at `version`, an editor that goes on typing builds on
 * that version, and the copy it was taken from goes too; a discarded copy (null) leaves the original to its tab.
 */
function settled(k: string, versions: string[] | null): void {
  const d = drafts.get(k);
  drafts.delete(k);
  hooks.delete(k);
  changed(k);
  if (d && versions) settledAs.set(d.gen, versions);
  const from = sources.get(k);
  sources.delete(k);
  if (!from || versions === null || !d) return;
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
  const { conflict, failed, aside, editing, ...rest } = d;
  void conflict;
  void failed;
  void aside;
  void editing;
  if (
    !put(
      `${PREFIX}parked_${Math.random().toString(36).slice(2, 8)}:${k}`,
      JSON.stringify(rest),
      true,
    )
  )
    return false;
  clearTimeout(timers.get(k));
  timers.delete(k);
  hooks.delete(k);
  drafts.delete(k);
  sources.delete(k);
  return true;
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
  // A draft stored before this scheme has no versions; Keep mine starts it over on the version just read.
  const current = d.v === FORMAT;
  drafts.set(k, {
    ...d,
    v: FORMAT,
    conflict: undefined,
    base: addBase(current ? d.base : [], now),
    sent: current ? d.sent : [],
    gen: d.gen ?? newGen(),
  });
  changed(k);
  void send(k);
}

/** Adds a version the field may be at, keeping the latest MAX_BASE. Versions are never reused, so any is safe to keep. */
function addBase(base: readonly string[], version: string): string[] {
  if (base.includes(version)) return [...base];
  return [...base, version].slice(-MAX_BASE);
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
 * Checks a draft against the server's confirmed snapshot before it's sent, by version: drops it when the snapshot holds
 * its text at its own write or a newer version than it knows, sends it when the field may still be at a version it
 * knows (the server checks), and otherwise asks.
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
  if (d.editing) return "wait";
  if (d.conflict) return "conflict";
  // Stored before this scheme: no versions to go by, so the person decides.
  if (d.v !== FORMAT) {
    ask(k, d);
    return "conflict";
  }
  const at = held._v?.[field],
    by = held._w?.[field];
  const mine = by !== undefined && (d.sent.includes(by) || d.base.includes(by));
  if (held[field] === d.notes && (mine || newer(at, d.base))) {
    settled(k, at === undefined ? null : [at]);
    return "none";
  }
  // Newer than anything this draft knows, and not its own write: changed elsewhere. Otherwise the server decides.
  if (!mine && (newer(at, d.base) || !d.base.length)) {
    ask(k, d);
    return "conflict";
  }
  return "apply";
}

/** Marks a draft as waiting for Keep mine or Use theirs, and tells whoever started it. */
function ask(k: string, d: Draft): void {
  const on = hooksOf(k, d);
  drafts.set(k, { ...d, failed: undefined, conflict: true });
  changed(k);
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
  // The write id goes in before the request, so a tab that closes before the reply still knows its own write.
  drafts.set(k, { ...d, failed: undefined, sent: [...d.sent, wid].slice(-MAX_SENT) });
  changed(k);
  const on = hooksOf(k, d);
  try {
    const p = run(
      {
        kind: "updateTask",
        id,
        patch: { [field]: value },
        from: { [field]: [...d.base, ...d.sent] },
      },
      wid,
    );
    on?.sent?.(p);
    const r = await p;
    acked.set(wid, r.revision);
    const now = drafts.get(k);
    // Only this draft's reply settles it: one that replaced it meanwhile (a rename over it) keeps its own.
    if (now && now.gen === d.gen) {
      // The field is now at this write (named by its id while it's the field's latest), or, when the text was already
      // there, still at a version the draft knew. The reply's revision is the store's, not the field's.
      const versions = addBase(now.base, wid);
      if (now.notes === value && !timers.has(k) && !now.editing) settled(k, versions);
      else {
        // Typed on while it was out: the next save builds on this one.
        drafts.set(k, {
          ...now,
          base: versions,
          sent: now.sent.filter((w) => w !== wid),
        });
        changed(k);
      }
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
        on?.failed?.(errorText(e));
        // Gone: read, so the server's snapshot says so and the person is offered the text.
        if (codeOf(e) === "not_found") void refresh();
      }
    }
  } finally {
    inFlight.delete(k);
    if (drafts.has(k)) changed(k);
  }
  // Typed again while this one was out: send the newer text, unless a pause timer will.
  const next = drafts.get(k);
  if (
    next &&
    !next.failed &&
    !next.conflict &&
    !next.editing &&
    next.notes !== value &&
    !timers.has(k)
  )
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
          if (!put(PREFIX + k, JSON.stringify(d), true)) throw new Error("no room");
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
        const copy: Draft = {
          ...d,
          base: d.v === FORMAT ? d.base : [],
          sent: d.v === FORMAT ? d.sent : [],
          gen: d.gen ?? newGen(),
        };
        delete copy.failed;
        delete copy.aside;
        delete copy.editing;
        if (!handed) copy.conflict = true;
        drafts.set(k, copy);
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
