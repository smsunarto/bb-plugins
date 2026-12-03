// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/store.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// UI state, ported from the mockup's `ui` object, as a tiny external store.
import { setTimeFormat, setWeekStart, type TimeFormat } from "../../shared/time";
import {
  formatTag,
  languagePref,
  locale,
  resolveLanguage,
  setLanguage,
  type LanguagePref,
} from "../../shared/i18n";
import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";
import {
  NO_FILTERS,
  type Filters,
  type Grouping,
  type Layout,
  type Ordering,
} from "../../shared/tasksModel";
import type { Status } from "../../shared/types";
import { createToastTimers, TOAST_MS, toastDuration, type ToastTone } from "../../shared/toasts";

export type SettingsSection =
  | "profile"
  | "general"
  | "notifications"
  | "shortcuts"
  | "devices"
  | "tags"
  | "agents"
  | "integrations"
  | "chats"
  | "agent"
  | "models"
  | "tools";

export type Sel = { kind: "task" | "block"; id: string } | null;

export interface Ghost {
  day: string;
  start: number;
  end: number;
  label: string;
  c: string;
}

export interface MenuItem {
  label: string;
  /** Rich label; falls back to `label`. */
  node?: ReactNode;
  icon?: ReactNode;
  sub?: ReactNode;
  keys?: string[];
  current?: boolean;
  checked?: boolean;
  num?: number;
  sec?: string;
  /** Nesting depth, as in a folder tree. */
  indent?: number;
  /** What picking it does; a dialog that keeps its text (`MenuSpec.keep`) answers the write it starts. */
  run: () => unknown;
  /** The full text, shown on hover when the label is cut short. */
  title?: string;
  /** Picking it runs it and leaves the menu open (More, a row still loading). */
  stay?: true;
  /** A value picker that opens beside the menu on hover instead of running `run`. */
  submenu?: () => Picker | undefined;
}

/** A value picker for a context menu's hover card, or why it can't show yet (`ready` settles when it can). */
export type Picker = MenuSpec | { note: ReactNode; ready?: Promise<unknown> };

export interface MenuSpec {
  ctx?: ReactNode;
  placeholder: string;
  items: (q: string) => MenuItem[];
  numbers?: boolean;
  /** Before you type, an item's one-letter key (its `keys`) picks it, like S then D for Done. */
  letters?: boolean;
  multi?: boolean;
  width?: number;
  anchor?: { left: number; top: number };
  /** A text field instead of a search: starts as `initial` (selected), wraps long text, and Enter runs the first item. */
  text?: { initial: string };
  /**
   * The task whose text this dialog edits, and the slot its text is kept in as it's typed (saver.ts useDialogText), so
   * a reload or the task's removal loses none of it. A pick's `run` answers its write; the text goes once that's done.
   */
  keep?: { id: string; slot: string };
  /** Places shown as one row of chips above the list until you type. */
  chips?: MenuItem[];
  /** A plain action menu: no visible search field (typing still filters). */
  bare?: boolean;
  /** A search field: a magnifier before the input, and no list until you type unless there are items to show. */
  search?: boolean;
  /** Hears each query typed, as `items` gets it: for items the menu asks a server for. */
  onQuery?: (q: string) => void;
  /** Items that change without the workspace changing: the menu draws again whenever `subscribe` calls back. */
  watch?: { subscribe: (fn: () => void) => () => void; version: () => number };
  /** Rows a finger can hit: at least 44px tall under a coarse pointer. */
  touch?: boolean;
  /**
   * The tasks it edits. While an Undo or Redo of any of them is out (data.ts busy), a pick is refused and the menu stays
   * open with what was typed in it, as the row's other editors keep theirs.
   */
  rows?: string[];
}

/** A prefilled task for quick add to confirm or edit, e.g. from an inbox message; `onCreated` hears the new task's id. */
/** Prefills quick add; `pending` fills title, notes and deadline when it resolves, unless you've started typing, and its `aiDraft` goes on the task. */
export interface QuickDraft {
  title: string;
  notes: string;
  link: string;
  due?: string;
  pending?: Promise<{
    title: string;
    notes: string;
    due?: string;
    subtasks?: string[];
    aiDraft?: "claude";
  }>;
  onCreated?: (taskId: string) => void;
}

export type Layer =
  | { kind: "modal"; type: "menu"; key: number; spec: MenuSpec }
  | {
      kind: "modal";
      type: "quick";
      key: number;
      status: string;
      draft?: QuickDraft;
      project?: string | null;
    }
  | { kind: "modal"; type: "keys"; key: number }
  | { kind: "modal"; type: "tags"; key: number }
  | { kind: "modal"; type: "task"; key: number; id: string }
  | { kind: "popover"; type: "bpop"; key: number; id: string; focus?: "title" | "add" }
  | { kind: "popover"; type: "display"; key: number; right: number; top: number }
  | { kind: "popover"; type: "ctx"; key: number; x: number; y: number }
  | { kind: "popover"; type: "account"; key: number; left: number; bottom: number };

export interface Toast {
  id: number;
  msg: ReactNode;
  undoable: boolean;
  tone: ToastTone;
  /** Playing its exit animation, about to be removed. */
  leaving?: boolean;
  /** A button beside the message, like Reveal in Finder. */
  action?: { label: string; run: () => void };
  /**
   * The kept text a notice is about (a draft whose task went), shown under the message so it can be read where Copy
   * can't be offered; `key` names the draft, and only a notice about the same draft replaces this one.
   */
  about?: { key: string; text: string };
  /** What its Undo does, when it isn't ⌘Z: undo only the action it reports. */
  onUndo?: () => unknown;
}

export interface Display {
  prio: boolean;
  id: boolean;
  tags: boolean;
  project: boolean;
  when: boolean;
  due: boolean;
  length: boolean;
}

export interface Profile {
  name: string;
  title: string;
  /** A data URL of your photo, or empty for the initials avatar. */
  photo: string;
}

export type { DateFilter, Filters, Grouping, Layout, Ordering } from "../../shared/tasksModel";
export { NO_FILTERS };

export interface UI {
  page: "tasks" | "cal" | "documents" | "inbox" | "agents" | "task" | "settings" | "chat";
  document: string | null;
  /** The conversation (its Agents key) a chat page shows on its own, opened from Favorites. */
  chat: string | null;
  calView: "week" | "day" | "month";
  /** Any moment inside the visible week or day. */
  anchor: number;
  sel: Sel;
  layout: Layout;
  group: Grouping;
  order: Ordering;
  /** Done tasks are hidden unless this is on. */
  showEmpty: boolean;
  hidden: Status[];
  /** Subtasks show as nested rows under their task in the list. */
  showSubtasks: boolean;
  /** Tasks whose subtask rows are folded away in the list (clicked shut on the subtask pill), by task id. */
  folded: Record<string, boolean>;
  filters: Filters;
  /** Rows picked with a checkbox, ⌘-click, ⇧-click, X or ⇧↑/↓ for bulk edits: task ids, and "<task id>:<index>" for subtasks (shared/selection.ts). */
  picked: string[];
  /** The row ⇧-click and ⇧↑/↓ extend the picks from. */
  pickAnchor: string | null;
  /** The task whose title is being edited inline. */
  editing: string | null;
  /** The task shown while Space is held. */
  peek: string | null;
  tag: string | null;
  /** The project whose tasks the Tasks page shows. */
  project: string | null;
  /** The project tab picked above the Tasks overview (null for All); remembered across launches. */
  pjTab: string | null;
  collapsed: Record<string, boolean>;
  /** The task whose page is open. */
  detail: string | null;
  /** An Inbox item to select once Inbox shows (from a notification). */
  inboxFocus: string | null;
  /** The Inbox item on screen, which yoji Agent's chip names while the Inbox shows. */
  inboxItem: { id: string; label: string } | null;
  /** An Agents chat (its key) to open once Agents shows (from a notification or the Inbox). */
  agentFocus: string | null;
  /** A message to scroll to and flash once its chat (its key) shows, from an In flight row; `message` null is the chat's newest, `n` tells two clicks apart. */
  agentSeek: { chat: string; message: string | null; n: number } | null;
  /** The Agents chat or Captain (its key) the tab shows; each tab keeps its own. */
  agentChat: string | null;
  /** The chat or Captain the tab's pane is on when none was picked, so an update that reorders the list never moves it. */
  agentShown: string | null;
  /** The chat or Captain last on screen in Agents, in any tab and across launches: a tab that turns into Agents opens on it. */
  agentLast: string | null;
  ghost: Ghost | null;
  dropBlock: string | null;
  dropDay: string | null;
  lift: string | null;
  /** The task being dragged from the sidebar or All day row. */
  pill: string | null;
  /** Where a session or Google event being dragged or resized currently sits; `left` and `width` keep the place it had in its column when lifted. */
  moving: {
    id: string;
    day: string;
    start: number;
    end: number;
    left: string;
    width: string;
  } | null;
  layers: Layer[];
  /** yoji Agent's panel (⌘J) is open. */
  agent: boolean;
  /** The open panel is minimized to a pill in the corner, keeping its chat and draft. */
  agentMin: boolean;
  /** The left sidebar is hidden (⌘\); remembered across launches. */
  sideHidden: boolean;
  /** The sidebar's width after a drag on its edge, or null for the window's default; remembered across launches. */
  sideW: number | null;
  /** The In flight panel (⌘⇧\) is open at the right; remembered across launches. */
  flight: boolean;
  /** A connected agent tracks work items (agents:connections), so In flight has something to show; without one it's hidden and ⌘⇧\ does nothing. */
  flightOffered: boolean;
  /** The agents list's width after a drag on its edge (ListRail.tsx), or null for the default; remembered across launches. */
  agentListW: number | null;
  /** yoji Agent's docked column width after a drag on its edge (AgentColumn.tsx), or null for the default; remembered across launches. */
  agentW: number | null;
  /** The last settings section shown this session. */
  settingsSection: SettingsSection;
  toasts: Toast[];
  display: Display;
  density: "compact" | "comfortable";
  /** The first day of the week in calendars. */
  weekStart: "monday" | "sunday";
  /** 12 or 24 hour time; `auto` follows the language and region. */
  timeFormat: TimeFormat;
  /** The Language setting: this Mac's copy of the one in Convex prefs, read before the first paint. */
  language: LanguagePref;
  /** Your profile: this device's copy of the one in Convex prefs (integrationsData useSharedPrefs). */
  profile: Profile;
  /** Workspace: the task a quick add just created, kept mounted in the list window so it can be scrolled to (no fill). */
  reveal: string | null;
  /** Bumped every 20 seconds so time-based labels refresh. */
  tick: number;
}

/** localStorage keys carry the plugin id, so a copy published under another id keeps its own (yoji used `yoji.*`). */
const KEY = "scott-workspace";
const PREFS_KEY = `${KEY}.display`;

const PREF_KEYS = [
  "layout",
  "group",
  "order",
  "hidden",
  "showEmpty",
  "showSubtasks",
  "folded",
  "filters",
  "display",
  "density",
  "weekStart",
  "timeFormat",
  "language",
  "sideHidden",
  "sideW",
  "flight",
  "agentListW",
  "agentW",
  "pjTab",
] as const;
type Prefs = Pick<UI, (typeof PREF_KEYS)[number]>;

export const DEFAULT_PREFS: Prefs = {
  layout: "list",
  group: "status",
  order: "when",
  hidden: ["canceled"],
  showEmpty: false,
  showSubtasks: true,
  folded: {},
  filters: NO_FILTERS,
  display: {
    prio: true,
    id: true,
    tags: true,
    project: true,
    when: true,
    due: true,
    length: false,
  },
  density: "compact",
  weekStart: "monday",
  timeFormat: "auto",
  language: "system",
  sideHidden: false,
  sideW: null,
  flight: false,
  agentListW: null,
  agentW: null,
  pjTab: null,
};

function loadPrefs(): Prefs {
  try {
    const stored = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") as Record<string, unknown>;
    const p = Object.fromEntries(
      PREF_KEYS.filter((k) => k in stored).map((k) => [k, stored[k]]),
    ) as Partial<Prefs>;
    return {
      ...DEFAULT_PREFS,
      ...p,
      filters: { ...NO_FILTERS, ...p.filters },
      display: { ...DEFAULT_PREFS.display, ...p.display },
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

const prefs = loadPrefs();
setWeekStart(prefs.weekStart === "sunday");
applyLanguage(prefs.language);
setTimeFormat(prefs.timeFormat, locale());

/** Draws the app in the Language setting's language, or for System in the first of this Mac's languages yoji has. */
function applyLanguage(pref: LanguagePref): void {
  const tags = globalThis.navigator?.languages ?? [];
  const lang = resolveLanguage(languagePref(pref), tags);
  setLanguage(lang, formatTag(lang, tags));
}

const PROFILE_KEY = `${KEY}.profile`;
export const DEFAULT_PROFILE: Profile = { name: "", title: "", photo: "" };

const AGENT_LAST_KEY = `${KEY}.agentLast`;
function loadAgentLast(): string | null {
  try {
    return localStorage.getItem(AGENT_LAST_KEY);
  } catch {
    return null;
  }
}

function loadProfile(): Profile {
  try {
    return {
      ...DEFAULT_PROFILE,
      ...(JSON.parse(localStorage.getItem(PROFILE_KEY) || "{}") as Partial<Profile>),
    };
  } catch {
    return DEFAULT_PROFILE;
  }
}

let state: UI = {
  page: "tasks",
  calView: "week",
  anchor: Date.now(),
  sel: null,
  ...prefs,
  profile: loadProfile(),
  picked: [],
  pickAnchor: null,
  editing: null,
  peek: null,
  tag: null,
  inboxFocus: null,
  inboxItem: null,
  agentFocus: null,
  agentSeek: null,
  agentChat: null,
  agentShown: null,
  agentLast: loadAgentLast(),
  project: null,
  document: null,
  chat: null,
  collapsed: {
    "s-backlog": true,
    "s-done": true,
    "s-canceled": true,
    backlog: true,
    done: true,
    canceled: true,
  },
  detail: null,
  ghost: null,
  dropBlock: null,
  dropDay: null,
  lift: null,
  pill: null,
  moving: null,
  layers: [],
  agent: false,
  agentMin: false,
  flightOffered: true,
  settingsSection: "general",
  toasts: [],
  reveal: null,
  tick: 0,
};

const listeners = new Set<() => void>();

export const getUI = (): UI => state;

export function setUI(patch: Partial<UI> | ((s: UI) => Partial<UI>)): void {
  const p = typeof patch === "function" ? patch(state) : patch;
  state = { ...state, ...p };
  if (PREF_KEYS.some((k) => k in p))
    localStorage.setItem(
      PREFS_KEY,
      JSON.stringify(Object.fromEntries(PREF_KEYS.map((k) => [k, state[k]]))),
    );
  if ("profile" in p) localStorage.setItem(PROFILE_KEY, JSON.stringify(state.profile));
  if (p.agentLast) localStorage.setItem(AGENT_LAST_KEY, p.agentLast);
  if ("weekStart" in p) setWeekStart(state.weekStart === "sunday");
  if ("language" in p) applyLanguage(state.language);
  if ("timeFormat" in p || "language" in p) setTimeFormat(state.timeFormat, locale());
  for (const l of listeners) l();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
/** Calls `l` after every UI change; returns the unsubscribe. The bb page uses it to keep its URL on the UI's route. */
export { subscribe as subscribeUI };

/**
 * Split view (beta): the pane that isn't focused draws its own tab from this UI instead of the live one, so both tabs
 * show at once. Null everywhere else, and in the focused pane.
 */
export const PaneUI = createContext<UI | null>(null);

export const useUI = (): UI => {
  const pane = useContext(PaneUI),
    live = useSyncExternalStore(subscribe, getUI);
  return pane ?? live;
};

/** False inside a split view's unfocused pane: what acts on the window (keys, the live UI) is left to the focused pane. */
export const usePaneLive = (): boolean => useContext(PaneUI) === null;

/* ---------- layers ---------- */

let layerKey = 0;
type NewLayer = Layer extends infer L ? (L extends Layer ? Omit<L, "key"> : never) : never;

/** Where focus was when each layer opened, so closing it (Esc from ⌘K, a picker, a menu) puts you back where you were. */
const returnFocus = new Map<number, HTMLElement>();

export function pushLayer(l: NewLayer): number {
  const key = ++layerKey;
  const at =
    typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null);
  if (at && at !== document.body && typeof at.focus === "function") returnFocus.set(key, at);
  setUI((s) => ({ layers: [...s.layers, { ...l, key } as Layer] }));
  return key;
}

const closeHooks: ((l: Layer) => void)[] = [];
/** Runs when any layer closes (the session popover uses it to drop empty sessions). */
export const onLayerClose = (fn: (l: Layer) => void): void => {
  closeHooks.push(fn);
};

export function removeLayer(key: number): void {
  const l = state.layers.find((x) => x.key === key);
  if (!l) return;
  const back = returnFocus.get(key);
  returnFocus.delete(key);
  setUI((s) => ({ layers: s.layers.filter((x) => x.key !== key) }));
  for (const h of closeHooks) h(l);
  if (back)
    requestAnimationFrame(() => {
      const now = document.activeElement;
      if (back.isConnected && (!now || now === document.body)) back.focus({ preventScroll: true });
    });
}

export function closeTop(): boolean {
  const top = state.layers[state.layers.length - 1];
  if (!top) return false;
  removeLayer(top.key);
  return true;
}

export const layerOpen = (): boolean => state.layers.length > 0;
export const topLayer = (): Layer | undefined => state.layers[state.layers.length - 1];

/* ---------- settings ---------- */

/** The sidebar toggle at the left of the tab bar, and ⌘\. */

/** The In flight toggle at the right of the tab bar, F and ⌘⇧\. */
export const toggleFlight = (): void =>
  setUI((s) => (s.flightOffered ? { flight: !s.flight } : {}));

/* ---------- toasts ---------- */

let toastId = 0;
const toastTimers = createToastTimers(closeToast);

/**
 * Shows a toast, and answers its id (for `closeToast`). The same words while that toast is still up (⌘Z pressed three times on nothing) don't stack another
 * copy: the one showing moves to the front with the newest action and restarts its countdown.
 */
/**
 * Notices about kept text (`about`) that newer toasts pushed past the three shown before anyone acted on them: each
 * shows again as a toast leaves, so no draft's notice is lost to the limit.
 */
let waiting: Toast[] = [];

export function toast(
  msg: ReactNode,
  undoable: false | (() => unknown) = false,
  tone: Toast["tone"] = "info",
  action?: Toast["action"],
  about?: Toast["about"],
): number {
  const offers = typeof undoable === "function";
  const same =
    typeof msg === "string"
      ? state.toasts.find(
          (t) =>
            !t.leaving &&
            t.msg === msg &&
            t.tone === tone &&
            t.undoable === offers &&
            t.action?.label === action?.label &&
            t.about?.key === about?.key,
        )
      : undefined;
  if (about) waiting = waiting.filter((w) => w.about?.key !== about.key);
  const id = same?.id ?? ++toastId;
  const all = [
    ...state.toasts.filter((t) => t !== same),
    {
      id,
      msg,
      undoable: offers,
      tone,
      ...(typeof undoable === "function" ? { onUndo: undoable } : {}),
      ...(action ? { action } : {}),
      ...(about ? { about } : {}),
    },
  ];
  for (const dropped of all.slice(0, -3)) {
    toastTimers.clear(dropped.id);
    if (dropped.about) waiting.push(dropped);
  }
  setUI({ toasts: all.slice(-3) });
  toastTimers.start(id, toastDuration(tone, offers || !!action));
  return id;
}

/** Shows a toast with no countdown, until `closeToast`: a wait, as long as it lasts. */
export function holdToast(msg: string): number {
  const id = toast(msg);
  toastTimers.clear(id);
  return id;
}

/** Plays the exit animation, then removes the toast. */
export function closeToast(id: number): void {
  toastTimers.clear(id);
  if (!state.toasts.some((t) => t.id === id && !t.leaving)) return;
  setUI((s) => ({ toasts: s.toasts.map((t) => (t.id === id ? { ...t, leaving: true } : t)) }));
  setTimeout(() => dismissToast(id), TOAST_MS.exit);
}

export function dismissToast(id: number): void {
  toastTimers.clear(id);
  setUI((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  const next = state.toasts.length < 3 ? waiting.shift() : undefined;
  if (next) toast(next.msg, false, next.tone, next.action, next.about);
}

/** Hover or keyboard focus on the toasts freezes their countdowns. */
export const setToastsPaused = (paused: boolean): void => toastTimers.setPaused(paused);

export function invalidateToastUndo(): void {
  if (!state.toasts.some((t) => t.undoable)) return;
  setUI((s) => ({
    toasts: s.toasts.map((t) => (t.undoable ? { ...t, undoable: false, onUndo: undefined } : t)),
  }));
}
