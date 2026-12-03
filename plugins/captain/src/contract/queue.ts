/**
 * The Needs you queue as the app and the server share it: the item shapes and
 * the one order every reader shows them in. Pure, so the app bundle imports it
 * without the server.
 */

import type { BrowserSessionRef, ItemLink } from "./link.ts";
import type { ShipPath, ShipPreview } from "./ship.ts";
import type { Step, StepProgress } from "./steps.ts";

export type { BrowserSessionRef, ItemLink };

export const ASK_KINDS = ["decision", "ship", "access", "improve", "plan"] as const;
export type AskKind = (typeof ASK_KINDS)[number];

/**
 * How long the banner offers Undo after a Dismiss. The Captain hears of a
 * dismissed ask only once `DISMISS_WAKE_DELAY_MS` has passed, a little later,
 * so an Undo sent at the window's last moment still lands before the wake.
 */
export const DISMISS_UNDO_MS = 5_000;
export const DISMISS_WAKE_DELAY_MS = DISMISS_UNDO_MS + 3_000;

/** An open ask, or one answered and still `Sending…` to the Captain. */
export type AskItem = {
  kind: "ask";
  /** `ask:<id>`. */
  key: string;
  id: string;
  askKind: AskKind;
  text: string;
  detail: string;
  /** The first is recommended. */
  options: string[];
  /** Each option's one-line explanation, aligned with `options`; absent when none has one. */
  optionDetails?: (string | null)[];
  task: string | null;
  since: number;
  /** Set once answered; the item stays, `Sending…`, until the Captain has it. */
  answer: string | null;
  /** A plan ask's Request changes text, once answered; absent otherwise. */
  feedback?: string | null;
  /** Full 40-hex commit id a ship ask covers; null or absent for other kinds. */
  head?: string | null;
  /** Review verdict a ship ask covers; null or absent for other kinds. */
  verdict?: "passed" | "skipped" | null;
  /** Recorded ship path (`pr` or `direct`) when `verdict --ship` opened the ask. */
  shipPath?: ShipPath | null;
  /** Slim ship preview from the snapshot captured when `verdict --ship` opened the ask, if any. */
  ship?: ShipPreview | null;
  /** Captain message seq resolved once on thread.idle, if any. */
  messageSeq?: number | null;
  /** The Captain thread's own project id, for deep-linking `#msg=<seq>` across split panes. */
  captainProjectId?: string | null;
  /** An access ask's direct link, its primary button; absent when it has none. */
  link?: ItemLink | null;
  /** An access ask's browser-automation session, opened from the banner; absent when none. */
  browser?: BrowserSessionRef | null;
  /** A steps ask's steps, which the banner walks one at a time; absent for any other ask. */
  steps?: Step[];
  /** Where the user is in `steps`, saved on the server; absent until the first move. */
  stepProgress?: StepProgress;
  snoozedUntil: number | null;
  skipOrder: number | null;
};

/**
 * What a pending secret request asks for: the variable names and the purpose,
 * never a value. Read from the request's own form data.
 */
export type SecretRequestRef = {
  names: string[];
  purpose: string | null;
  /** The dotenv file the request writes, so a secret step finds its request; absent on older reads. */
  path?: string;
  /** Every variable the request names, before `names` is capped for the banner. */
  count?: number;
};

/**
 * What a pending `bb secret sudo` approval runs: the command, the machine and
 * the purpose, never the password. Read from the request's own form data.
 */
export type SudoRequestRef = { command: string; host: string | null; purpose: string | null };

/** A browser-automation session found open in a crew thread, for the item about its task. */
export type TaskSession = {
  task: string;
  browser: BrowserSessionRef;
  /** Sessions stored on this task's items that have ended; `browser` takes their place. */
  replaces?: string[];
};

/** A crew thread paused on a bb interaction: a form, an approval or a question. */
export type BlockedItem = {
  kind: "blocked";
  /** `blocked:<interaction id>`. */
  key: string;
  threadId: string;
  title: string;
  /** The interaction payload's kind, such as `approval` or `form`. */
  interactionKind: string;
  /**
   * Set for a pending `bb secret request` form, in a crew thread or in the
   * Captain's own (`threadId` is then the Captain's); absent otherwise.
   */
  secret?: SecretRequestRef | null;
  /**
   * The open steps ask and step this secret request is bound to (by
   * `bb captain ask bind`, stored on the ask); the banner shows it inline there.
   */
  claim?: { askId: string; step: number } | null;
  /** Set for a pending `bb secret sudo` approval, in a crew thread or the Captain's own. */
  sudo?: SudoRequestRef | null;
  /**
   * Set for a crew thread's pending plan-mode request: the plan's Markdown,
   * which the banner shows. The user still answers it in the thread's form.
   */
  plan?: string | null;
  /** An open browser-automation session the thread owns, found on its own; absent when none. */
  browser?: BrowserSessionRef | null;
  /** Its place among the thread's pending interactions, the order bb shows their forms in. */
  formIndex?: number;
  /**
   * What the interaction asks, as a short digest: a Dismiss hides the row only
   * while this stays the same, so a changed interaction shows again.
   */
  rev?: string;
  task: string | null;
  role: string | null;
  since: number;
  snoozedUntil: number | null;
  skipOrder: number | null;
};

export type HealthAction =
  | { kind: "retry-thread"; threadId: string }
  /** Send the ask's recorded answer again, by its id. */
  | { kind: "retry-answer"; askId: string }
  | { kind: "open-thread"; threadId: string };

/** Something wrong with the threads that watch everyone else. */
export type HealthItem = {
  kind: "health";
  /** `health:<…>`. */
  key: string;
  title: string;
  detail: string | null;
  task: string | null;
  since: number | null;
  action: HealthAction | null;
  snoozedUntil: number | null;
  skipOrder: number | null;
};

export const NOTE_KINDS = ["answer", "result", "blocker"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
/** Notes that only inform: they leave the banner on their own (see `noteExpiresAt`). */
const INFORM_KINDS: ReadonlySet<NoteKind> = new Set(["answer", "result"]);
/** An informing note leaves the banner this long after it was posted… */
export const NOTE_TTL_MS = 24 * 60 * 60_000;
/** …or this long after the user first saw it, whichever comes first. */
export const NOTE_SEEN_TTL_MS = 60 * 60_000;
/** Note tabs the banner shows before the rest collapse into `+N more`. */
export const NOTE_TAB_LIMIT = 3;

/**
 * Something the Captain tells the user that needs no click: an answer, a
 * result, or a blocker. Dismissed by the user; answers and results also expire.
 */
export type NoteItem = {
  kind: "note";
  /** `note:<id>`. */
  key: string;
  id: string;
  noteKind: NoteKind;
  text: string;
  detail: string;
  task: string | null;
  since: number;
  /** Captain message seq resolved once on thread.idle, if any. */
  messageSeq: number | null;
  /** The Captain thread's own project id, for deep-linking `#msg=<seq>`. */
  captainProjectId: string | null;
  /** When the user first had it open in the banner; null until then. */
  seenAt: number | null;
  /** When it leaves the banner on its own; null for a blocker, which never does. */
  expiresAt: number | null;
  /** A blocker's direct link, its primary button; absent when it has none. */
  link?: ItemLink | null;
  /** A blocker's browser-automation session, opened from the banner; absent when none. */
  browser?: BrowserSessionRef | null;
  /** Notes take no Later or Skip; always null from the server. */
  snoozedUntil: number | null;
  skipOrder: number | null;
};

/** When a note leaves the banner on its own: answers and results only. */
export function noteExpiresAt(
  kind: NoteKind,
  postedAt: number,
  seenAt: number | null,
): number | null {
  if (!INFORM_KINDS.has(kind)) return null;
  const posted = postedAt + NOTE_TTL_MS;
  return seenAt === null ? posted : Math.min(posted, seenAt + NOTE_SEEN_TTL_MS);
}

export type QueueItem = AskItem | BlockedItem | HealthItem | NoteItem;

/**
 * Health first, then paused crew, then asks by kind, then notes by kind;
 * oldest first within each.
 */
const RANK: Record<AskKind | NoteKind | "health" | "blocked", number> = {
  health: 0,
  blocked: 1,
  access: 2,
  ship: 3,
  plan: 4,
  decision: 5,
  improve: 6,
  blocker: 7,
  answer: 8,
  result: 9,
};

export function isSending(item: QueueItem): boolean {
  return item.kind === "ask" && item.answer !== null;
}

export function isNote(item: QueueItem): item is NoteItem {
  return item.kind === "note";
}

function isExpired(item: QueueItem, now: number): boolean {
  return item.kind === "note" && item.expiresAt !== null && item.expiresAt <= now;
}

/**
 * The queue as the banner walks it: items under Later and expired notes
 * hidden, skipped items behind the rest in the order they were skipped, notes
 * behind every ask, even a skipped one, and answers still sending last, so the
 * next item shows while they go.
 */
export function orderQueue(items: readonly QueueItem[], now: number): QueueItem[] {
  const rank = (item: QueueItem) =>
    RANK[item.kind === "ask" ? item.askKind : item.kind === "note" ? item.noteKind : item.kind];
  return items
    .filter(
      (item) => (item.snoozedUntil === null || item.snoozedUntil <= now) && !isExpired(item, now),
    )
    .toSorted(
      (a, b) =>
        Number(isSending(a)) - Number(isSending(b)) ||
        Number(isNote(a)) - Number(isNote(b)) ||
        (a.skipOrder ?? 0) - (b.skipOrder ?? 0) ||
        rank(a) - rank(b) ||
        (a.since ?? 0) - (b.since ?? 0) ||
        a.key.localeCompare(b.key),
    );
}

/** Items under Later at `now`, the soonest to come back first. */
export function snoozedItems<T extends QueueItem>(items: readonly T[], now: number): T[] {
  return items
    .filter((item) => item.snoozedUntil !== null && item.snoozedUntil > now)
    .toSorted(
      (a, b) => (a.snoozedUntil ?? 0) - (b.snoozedUntil ?? 0) || a.key.localeCompare(b.key),
    );
}

/**
 * The soonest Later that ends or note that expires, so the banner shows or
 * drops that item on time.
 */
export function nextWake(items: readonly QueueItem[], now: number): number | null {
  const ends = items.flatMap((item) => {
    const end = item.kind === "note" ? item.expiresAt : item.snoozedUntil;
    return end !== null && end > now ? [end] : [];
  });
  return ends.length === 0 ? null : Math.min(...ends);
}

/**
 * The tabs the banner shows: every item that is not a note, then the first
 * `NOTE_TAB_LIMIT` notes unless `expanded`, plus the selected note wherever it
 * sits. `hidden` is how many notes the `+N more` chip stands for; `notes` is
 * how many there are in all.
 */
export function collapseNotes(
  items: readonly QueueItem[],
  options: { expanded: boolean; selected?: string | null },
): { shown: QueueItem[]; hidden: number; notes: number } {
  const notes = items.filter(isNote).length;
  if (options.expanded) return { shown: [...items], hidden: 0, notes };
  let seen = 0;
  const shown = items.filter((item) => {
    if (item.kind !== "note") return true;
    seen += 1;
    return seen <= NOTE_TAB_LIMIT || item.key === options.selected;
  });
  return { shown, hidden: items.length - shown.length, notes };
}

/** Rows the Overview's Needs you shows before `Show N more`. */
export const NEEDS_YOU_CAP = 5;

/** Rows that never fold away: a ship waiting on the user, health, a blocker or paused crew. */
export function isUrgent(item: QueueItem): boolean {
  if (item.kind === "ask") return item.askKind === "ship";
  if (item.kind === "note") return item.noteKind === "blocker";
  return true;
}

/**
 * Which Needs you rows show: every urgent row, then the rest in order up to
 * `NEEDS_YOU_CAP` rows in all, unless `expanded`. One leftover row is shown
 * rather than folded, and `keep` (the row whose answer is open) never folds.
 * `hidden` is how many `Show N more` stands for; `folds` whether the toggle shows.
 */
export function foldNeedsYou<T extends QueueItem>(
  items: readonly T[],
  options: { expanded: boolean; keep?: string | null },
): { shown: T[]; hidden: number; folds: boolean } {
  const urgent = items.filter(isUrgent).length;
  const room = Math.max(NEEDS_YOU_CAP, urgent);
  const folds = items.length - room >= 2;
  if (!folds || options.expanded) return { shown: [...items], hidden: 0, folds };
  let calm = 0;
  const calmRoom = room - urgent;
  const shown = items.filter((item) => {
    if (isUrgent(item) || item.key === options.keep) return true;
    calm += 1;
    return calm <= calmRoom;
  });
  return { shown, hidden: items.length - shown.length, folds };
}

/** Whether an item needs the user: everything but answer and result notes, which inform. */
export function needsUser(item: QueueItem): boolean {
  return item.kind !== "note" || item.noteKind === "blocker";
}
/** `2h`, `40m`: an item's age. */
export function age(now: number, since: number): string {
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}
