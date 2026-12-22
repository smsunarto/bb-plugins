import { taskUrlField } from "./task-url.ts";
/**
 * The Needs you queue as the app and the server share it: the item shapes and
 * the one order every reader shows them in. Pure, so the app bundle imports it
 * without the server.
 */

import { z } from "zod";
import {
  browserSessionRefSchema,
  itemLinkSchema,
  threadIdSchema,
  type BrowserSessionRef,
  type ItemLink,
} from "./link.ts";
import { shipPathSchema, shipPreviewSchema } from "./ship.ts";
import { foldClaimedSecrets, askIdSchema, stepProgressSchema, stepsSchema } from "./steps.ts";

export type { BrowserSessionRef, ItemLink };

export const ASK_KINDS = ["decision", "ship", "access", "improve", "plan"] as const;
export type AskKind = (typeof ASK_KINDS)[number];

export const deferFields = {
  snoozedUntil: z.number().nullable(),
  skipOrder: z.number().nullable(),
};

/** A pending secret request's names and purpose; never a value. */
export const secretRequestSchema = z
  .object({
    names: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u)).min(1),
    purpose: z.string().nullable(),
    /** The dotenv file the request writes, so a secret step finds its request; absent on older reads. */
    path: z.string().max(4_000).optional(),
    /** Every variable the request names, before `names` is capped for the banner. */
    count: z.number().int().positive().optional(),
  })
  .strict();
export type SecretRequestRef = z.infer<typeof secretRequestSchema>;

/** The open steps ask and step a pending secret request is bound to. */
export const stepClaimSchema = z
  .object({ askId: askIdSchema, step: z.number().int().nonnegative() })
  .strict();

/** A pending sudo approval's command, machine and purpose; never the password. */
export const sudoRequestSchema = z
  .object({
    command: z.string().min(1).max(400),
    host: z.string().max(200).nullable(),
    purpose: z.string().max(400).nullable(),
  })
  .strict();
export type SudoRequestRef = z.infer<typeof sudoRequestSchema>;

/** A browser-automation session found open in a crew thread, for the item about its task. */
export const taskSessionSchema = z
  .object({
    issueId: z.uuid().optional(),
    task: z.string(),
    browser: browserSessionRefSchema,
    /** Sessions stored on this task's items that have ended; `browser` takes their place. */
    replaces: z.array(z.string()).optional(),
  })
  .strict();
export type TaskSession = z.infer<typeof taskSessionSchema>;

/**
 * A file of a report. Holds only these two fields: an app bundle from before BBP-157, still
 * open in a client, sends the whole ref back and refuses any field it does not know.
 */
const evidenceRefSchema = z.object({ token: z.string(), id: z.string() }).strict();
export type EvidenceRef = z.infer<typeof evidenceRefSchema>;
const fileChipSchema = z
  .object({ fileName: z.string(), mime: z.string(), size: z.number().nullable() })
  .strict();
export type FileChip = z.infer<typeof fileChipSchema>;
const evidenceFields = {
  evidence: z.array(evidenceRefSchema).optional(),
  /** For each file in `evidence`, how to describe it when it is known not to show as an image. */
  evidenceChips: z.array(fileChipSchema.nullable()).optional(),
};
export type Evidence = { evidence?: EvidenceRef[]; evidenceChips?: (FileChip | null)[] };

/** An open ask, or one answered and still `Sending…` to the Captain. */
export const askItemSchema = z
  .object({
    issueId: z.uuid().optional(),
    ...evidenceFields,
    kind: z.literal("ask"),
    taskUrl: taskUrlField,
    key: z.string(),
    id: askIdSchema,
    askKind: z.enum(ASK_KINDS),
    text: z.string(),
    detail: z.string(),
    options: z.array(z.string()),
    optionDetails: z.array(z.string().nullable()).optional(),
    task: z.string().nullable(),
    since: z.number(),
    answer: z.string().nullable(),
    feedback: z.string().nullable().optional(),
    head: z.string().nullable().optional(),
    verdict: z.enum(["passed", "skipped"]).nullable().optional(),
    shipPath: shipPathSchema.nullable().optional(),
    ship: shipPreviewSchema.nullable().optional(),
    messageSeq: z.number().int().nonnegative().nullable().optional(),
    captainProjectId: z.string().min(1).nullable().optional(),
    link: itemLinkSchema.nullable().optional(),
    browser: browserSessionRefSchema.nullable().optional(),
    steps: stepsSchema.optional(),
    stepProgress: stepProgressSchema.optional(),
    ...deferFields,
  })
  .strict();
export type AskItem = z.infer<typeof askItemSchema>;

/** A crew thread paused on a bb interaction: a form, an approval or a question. */
export const blockedItemSchema = z
  .object({
    kind: z.literal("blocked"),
    key: z.string(),
    threadId: threadIdSchema,
    title: z.string(),
    interactionKind: z.string(),
    secret: secretRequestSchema.nullable().optional(),
    claim: stepClaimSchema.nullable().optional(),
    sudo: sudoRequestSchema.nullable().optional(),
    plan: z.string().nullable().optional(),
    browser: browserSessionRefSchema.nullable().optional(),
    formIndex: z.number().int().nonnegative().optional(),
    task: z.string().nullable(),
    role: z.string().nullable(),
    since: z.number(),
    ...deferFields,
  })
  .strict();
export type BlockedItem = z.infer<typeof blockedItemSchema>;

export const healthActionSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("retry-obligation"),
      obligationKind: z.enum(["report", "routine"]),
      obligationId: z.string(),
    })
    .strict(),
  z.object({ kind: z.literal("retry-thread"), threadId: threadIdSchema }).strict(),
  z.object({ kind: z.literal("retry-answer"), askId: askIdSchema }).strict(),
  z.object({ kind: z.literal("open-thread"), threadId: threadIdSchema }).strict(),
]);

/** Something wrong with the threads that watch everyone else. */
export const healthItemSchema = z
  .object({
    kind: z.literal("health"),
    key: z.string(),
    title: z.string(),
    detail: z.string().nullable(),
    task: z.string().nullable(),
    since: z.number().nullable(),
    action: healthActionSchema.nullable(),
    ...deferFields,
  })
  .strict();
export type HealthItem = z.infer<typeof healthItemSchema>;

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

export const noteIdSchema = z.string().regex(/^n\d+$/u);

/**
 * Something the Captain tells the user that needs no click: an answer, a
 * result, or a blocker. Dismissed by the user; answers and results also expire.
 */
export const noteItemSchema = z
  .object({
    issueId: z.uuid().optional(),
    ...evidenceFields,
    kind: z.literal("note"),
    taskUrl: taskUrlField,
    key: z.string(),
    id: noteIdSchema,
    noteKind: z.enum(NOTE_KINDS),
    text: z.string(),
    detail: z.string(),
    task: z.string().nullable(),
    since: z.number(),
    messageSeq: z.number().int().nonnegative().nullable(),
    captainProjectId: z.string().min(1).nullable(),
    seenAt: z.number().nullable(),
    expiresAt: z.number().nullable(),
    link: itemLinkSchema.nullable().optional(),
    browser: browserSessionRefSchema.nullable().optional(),
    ...deferFields,
  })
  .strict();
export type NoteItem = z.infer<typeof noteItemSchema>;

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

export type QueueItem = (AskItem | BlockedItem | HealthItem | NoteItem) & { related?: NoteItem[] };
/**
 * Give an access ask or a blocker note with no browser session, or one whose
 * session has ended, the one its task's crew thread holds open, as the crew
 * read found it. Other items, and
 * every item when nothing was found, are returned as they are.
 */
export function withTaskSessions<T extends QueueItem>(
  items: readonly T[],
  sessions: readonly TaskSession[] | undefined,
): readonly T[] {
  if (!sessions?.length) return items;
  const byTask = new Map(sessions.map((each) => [each.issueId ?? each.task, each]));
  return items.map((item) => {
    if (
      !(item.kind === "ask" && item.askKind === "access" && !item.steps?.length) &&
      !(item.kind === "note" && item.noteKind === "blocker")
    ) {
      return item;
    }
    const held = item.task !== null ? byTask.get(item.issueId ?? item.task) : undefined;
    if (held === undefined) return item;
    // An attached session that has ended counts as none: the crew's new one shows.
    const stale = item.browser != null && held.replaces?.includes(item.browser.sessionId) === true;
    return item.browser == null || stale ? { ...item, browser: held.browser } : item;
  });
}

/** Keep the ungrouped rows available for per-note dismissal and Later. */
export function prepareQueue(
  asks: { items: readonly QueueItem[] } | undefined,
  crew: { items: readonly QueueItem[]; sessions?: readonly TaskSession[] } | undefined,
  notes: { items: readonly QueueItem[] } | undefined,
  now: number,
) {
  const allItems = foldClaimedSecrets(
    [
      ...withTaskSessions(asks?.items ?? [], crew?.sessions),
      ...(crew?.items ?? []),
      ...withTaskSessions(notes?.items ?? [], crew?.sessions),
    ],
    now,
  );
  const items = orderQueue(allItems, now);
  return { allItems, items, group: (visible: readonly QueueItem[] = items) => groupQueue(visible) };
}

/** One Captain per read. Keep each ask addressable, attach context only once. */
export function groupQueue(items: readonly QueueItem[]): QueueItem[] {
  const primary = new Map<string, QueueItem>();
  for (const item of items)
    if (item.kind !== "note" && item.task && !primary.has(item.task)) primary.set(item.task, item);
  const grouped = new Map<QueueItem, NoteItem[]>();
  const rows = items.filter((item) => {
    if (item.kind !== "note" || !item.task || item.browser || item.link) return true;
    const parent = primary.get(item.task);
    if (!parent) return true;
    const notes = grouped.get(parent) ?? [];
    notes.push(item);
    grouped.set(parent, notes);
    return false;
  });
  for (const [index, row] of rows.entries()) {
    const related = grouped.get(row);
    if (related) rows[index] = { ...row, related };
  }
  return rows;
}
export function deliveryLabel(item: QueueItem) {
  if (item.kind === "health")
    return item.action?.kind === "retry-obligation"
      ? "Overdue"
      : item.action?.kind === "retry-answer" || item.key.startsWith("health:report:")
        ? "Undeliverable"
        : "Needs attention";
  return item.kind === "note" ? "Delivered" : "Pending";
}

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

/** The crew fields telemetry reads; `since` and `reportedAt` are absent from older servers. */
export type CrewActivity = {
  state: "working" | "needs-input" | "errored" | "idle";
  /** When its current stretch began: its last tell from the Captain or its last report, whichever is later. */
  since?: number | null;
  /** When it last posted a report; null when it never has. */
  reportedAt?: number | null;
};

/**
 * Whose move it is: the user's while the crew waits on a bb interaction, the
 * Captain's when an idle crew has reported since it was last told, else null.
 */
export function crewWaitingOn(crew: CrewActivity): "user" | "captain" | null {
  if (crew.state === "needs-input") return "user";
  const reported = crew.reportedAt ?? null;
  if (crew.state !== "idle" || reported === null) return null;
  return crew.since === undefined || crew.since === null || reported >= crew.since
    ? "captain"
    : null;
}

/** `45s`, `4m 05s`, `2h 05m`: a stretch of work, steady in width as it ticks. */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const pad = (value: number) => String(value).padStart(2, "0");
  if (minutes < 60) return `${minutes}m ${pad(seconds % 60)}s`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h ${pad(minutes % 60)}m` : `${Math.floor(hours / 24)}d`;
}
