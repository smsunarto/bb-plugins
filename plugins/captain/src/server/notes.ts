import { ensureColumns, idList, IN_IDS } from "./store/migrations.ts";
import { visibleReference, referenceColumns } from "./store/references.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  NOTE_KINDS,
  NOTE_SEEN_TTL_MS,
  NOTE_TTL_MS,
  noteExpiresAt,
  type NoteItem,
  type NoteKind,
} from "../contract/queue.ts";
import { withImageAddresses } from "../contract/item-images.ts";
import type { BrowserSessionRef, ItemLink } from "../contract/link.ts";
import { asksTag, crewTag, notesTag } from "../contract/rpc.ts";
import { ASK_TEXT_MAX } from "./asks.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { CREW_TASK_KEY } from "./crew.ts";
import { Refusal, type Blocker, type Item, refuseWith } from "./output.ts";
import {
  actionColumns,
  actionFields,
  actionOf,
  addActionColumns,
  mergeAction,
  NO_ACTION,
  sameAction,
  type Action,
  type ActionRecord,
} from "./store/action.ts";
import {
  extractTimelineTurns,
  predatesTimeline,
  type TimelineSnapshotLike,
  type TimelineTurn,
} from "./ship-links.ts";
import { MESSAGE_SEQ_NONE, visibleMessageSeq } from "./store.ts";
import { nextPrefixedId } from "./store/asks.ts";

/**
 * Notes: what the Captain tells the user on the Needs you banner that needs no
 * click, as `bb captain post` writes them. Kept apart from asks, which the
 * user answers: a note has no options, no answer and nothing sent back.
 */

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export { NOTE_KINDS, type NoteKind };
export type NoteDismisser = "user" | "captain";

export type Note = {
  id: string;
  captainId: string;
  kind: NoteKind;
  issueId?: string | null;
  taskKey: string | null;
  text: string;
  detail: string;
  postedAt: number;
  /** `null` unresolved, `-1` (`MESSAGE_SEQ_NONE`) no message, `>= 0` the Captain message seq. */
  messageSeq: number | null;
  seenAt: number | null;
  dismissedAt: number | null;
  /** A blocker's direct link; null when it has none. */
  link: ItemLink | null;
  /** A blocker's browser-automation session; null when it has none. */
  browser: BrowserSessionRef | null;
};

const NOTE_COLS = `id, captain_id AS captainId, kind, task_key AS taskKey, text, detail,
  posted_at AS postedAt, message_seq AS messageSeq, seen_at AS seenAt,
  dismissed_at AS dismissedAt, link_url, link_label, link_bb_browser, browser_session`;
type RawNote = Omit<Note, "link" | "browser"> & ActionRecord;

/** Dismissed and expired notes are pruned this long after posting; open blockers never are. */
export const NOTE_KEEP_MS = 30 * 24 * 60 * 60_000;

const toNote = ({
  link_url,
  link_label,
  link_bb_browser,
  browser_session,
  ...rest
}: RawNote): Note => ({
  ...rest,
  ...actionOf({ link_url, link_label, link_bb_browser, browser_session }),
});

/**
 * On the banner at `now`: undismissed, and a blocker, or an answer or result
 * not yet expired (see `noteExpiresAt`). Binds `now - NOTE_TTL_MS` and
 * `now - NOTE_SEEN_TTL_MS`, in that order.
 */
const ON_BANNER = `dismissed_at IS NULL AND (kind = 'blocker'
  OR (posted_at > ? AND (seen_at IS NULL OR seen_at > ?)))`;

/**
 * The `notes` table in `captain/data.db`. Created on its own, like
 * `pending_adoptions`, so it takes no slot in the numbered migrations.
 */
export function openNotes(bb: Pick<BbPluginApi, "storage">, native = false) {
  const db: Database = bb.storage.database();
  db.exec(`CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('answer', 'result', 'blocker')),
    task_key TEXT,
    text TEXT NOT NULL,
    detail TEXT NOT NULL,
    posted_at INTEGER NOT NULL,
    message_seq INTEGER,
    seen_at INTEGER,
    dismissed_at INTEGER,
    -- Audit only: who took the note off the banner. Nothing reads it.
    dismissed_by TEXT CHECK (dismissed_by IN ('user', 'captain'))
  );
  CREATE INDEX IF NOT EXISTS notes_on_banner ON notes (captain_id, posted_at)
    WHERE dismissed_at IS NULL`);
  // A blocker's direct action (BBP-210), added to a table that may predate it.
  addActionColumns(db, "notes");
  ensureColumns(db, "notes", [
    "linear_issue_id TEXT",
    "linear_issue_key TEXT",
    "excluded_archive_locator TEXT",
  ]);
  db.exec("CREATE INDEX IF NOT EXISTS notes_native ON notes(captain_id,kind,linear_issue_id)");
  const visible = visibleReference(native),
    { keyColumn } = referenceColumns(native);
  const columns = native
    ? NOTE_COLS.replace("task_key", "linear_issue_id AS issueId,linear_issue_key")
    : NOTE_COLS;
  const windows = (now: number) => [now - NOTE_TTL_MS, now - NOTE_SEEN_TTL_MS] as const;
  const select = db.prepare<[string], RawNote>(
    `SELECT ${columns} FROM notes WHERE ${visible} AND id = ?`,
  );
  const onBanner = db.prepare<[string, number, number], RawNote>(
    `SELECT ${columns} FROM notes WHERE ${visible} AND captain_id = ? AND ${ON_BANNER} ORDER BY posted_at, rowid`,
  );
  const unlinked = db.prepare<[string, number, number], RawNote>(
    `SELECT ${columns} FROM notes WHERE ${visible} AND captain_id = ? AND message_seq IS NULL AND ${ON_BANNER}
     ORDER BY posted_at, rowid`,
  );
  const findOnBanner = db.prepare<
    [string, NoteKind, string | null, string, number, number],
    RawNote
  >(
    `SELECT ${columns} FROM notes WHERE ${visible} AND captain_id = ? AND kind = ? AND ${native ? "linear_issue_id" : "task_key"} IS ? AND text = ?
       AND ${ON_BANNER} ORDER BY rowid DESC LIMIT 1`,
  );
  const imageTexts = db.prepare<[number, number], { detail: string }>(
    `SELECT detail FROM notes WHERE ${ON_BANNER} AND instr(detail, 'captain-image:')`,
  );
  const openBlockers = db.prepare<[string], { count: number }>(
    `SELECT COUNT(*) AS count FROM notes
     WHERE ${visible} AND captain_id = ? AND kind = 'blocker' AND dismissed_at IS NULL`,
  );
  const insert = db.prepare(
    `INSERT INTO notes (id, captain_id, kind, ${keyColumn}, linear_issue_id, text, detail, posted_at,
       link_url, link_label, link_bb_browser, browser_session)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const prune = db.prepare(
    `DELETE FROM notes WHERE ${visible} AND posted_at < ? AND id != ?
       AND NOT (kind = 'blocker' AND dismissed_at IS NULL)`,
  );
  const setDetailStmt = db.prepare(
    `UPDATE notes SET detail = ?, link_url = ?, link_label = ?, link_bb_browser = ?,
       browser_session = ? WHERE ${visible} AND id = ? AND dismissed_at IS NULL`,
  );
  const dismissStmt = db.prepare(
    `UPDATE notes SET dismissed_at = ?, dismissed_by = ? WHERE ${visible} AND id = ? AND dismissed_at IS NULL`,
  );
  const seeStmt = db.prepare(
    `UPDATE notes SET seen_at = ? WHERE ${visible} AND id ${IN_IDS} AND seen_at IS NULL`,
  );
  const setSeqStmt = db.prepare(
    `UPDATE notes SET message_seq = ? WHERE ${visible} AND id = ? AND message_seq IS NULL`,
  );
  const maybeNote = (row: RawNote | undefined): Note | null =>
    row === undefined ? null : toNote(row);
  return {
    note: (id: string): Note | null => maybeNote(select.get(id.trim().toLowerCase())),
    onBannerOf: (captainId: string, now: number): Note[] =>
      onBanner.all(captainId, ...windows(now)).map(toNote),
    /** The text of every note on any Captain's banner that shows an image. */
    imageTexts: (now: number): string[] =>
      imageTexts.all(...windows(now)).map(({ detail }) => detail),
    openBlockerCount: (captainId: string): number => openBlockers.get(captainId)?.count ?? 0,
    unlinkedOf: (captainId: string, now: number): Note[] =>
      unlinked.all(captainId, ...windows(now)).map(toNote),
    findOnBanner: (
      captainId: string,
      kind: NoteKind,
      taskKey: string | null,
      text: string,
      now: number,
    ): Note | null => maybeNote(findOnBanner.get(captainId, kind, taskKey, text, ...windows(now))),
    post(
      note: Pick<
        Note,
        "captainId" | "kind" | "issueId" | "taskKey" | "text" | "detail" | "postedAt"
      > &
        Partial<Action>,
    ): Note {
      if (native && Boolean(note.taskKey) !== Boolean(note.issueId))
        throw new Error("Native note needs an issue UUID and identifier");
      return db.transaction(() => {
        const id = nextPrefixedId(db, "notes", "n");
        insert.run(
          id,
          note.captainId,
          note.kind,
          note.taskKey,
          native ? (note.issueId ?? null) : null,
          note.text,
          note.detail,
          note.postedAt,
          ...actionColumns({ link: note.link ?? null, browser: note.browser ?? null }),
        );
        prune.run(note.postedAt - NOTE_KEEP_MS, id);
        return toNote(select.get(id) as RawNote);
      })();
    },
    setDetail: (id: string, detail: string, action: Action = NO_ACTION): void => {
      setDetailStmt.run(detail, ...actionColumns(action), id);
    },
    dismiss: (id: string, by: NoteDismisser, at: number): boolean =>
      dismissStmt.run(at, by, id).changes === 1,
    /** How many of these notes this was the first sight of. */
    see: (ids: readonly string[], at: number): number => seeStmt.run(at, idList(ids)).changes,
    setMessageSeqOnce: (id: string, messageSeq: number): boolean =>
      setSeqStmt.run(messageSeq, id).changes === 1,
  };
}

export type Notes = ReturnType<typeof openNotes>;

type NoteDeps = {
  bb: Pick<BbPluginApi, "rpc">;
  notes: Notes;
  now: () => number;
};

/** What stops a note from posting. */
export function noteBlockers(draft: { text: string; taskKey: string | null }): Blocker[] {
  const blockers: Blocker[] = [];
  const text = draft.text.trim();
  if (text === "" || text.length > ASK_TEXT_MAX || /[\r\n]/u.test(text)) {
    blockers.push({
      reason: `a note is one line of 1 to ${ASK_TEXT_MAX} characters (this is ${text.length})`,
      fix: 'shorten it, such as "The share button shipped"; put the rest in --detail',
    });
  }
  if (draft.taskKey !== null && !CREW_TASK_KEY.test(draft.taskKey)) {
    blockers.push({
      reason: `${JSON.stringify(draft.taskKey)} is not a task key`,
      fix: "pass --task <key>, such as BBP-12, or leave it out",
    });
  }
  return blockers;
}

export type PostState = "posted" | "exists" | "updated";

/**
 * What a change to a note of this kind refreshes. A blocker also changes the
 * Needs you count, which other plugins read under `asksTag`, so it refreshes
 * that too; answers and results only refresh the banner's notes.
 */
function noteTags(captainId: string, kind: NoteKind): string[] {
  // A blocker's crew read finds a session its task's crew thread holds.
  return kind === "blocker"
    ? [notesTag(captainId), asksTag(captainId), crewTag(captainId)]
    : [notesTag(captainId)];
}

/**
 * Post a note to the Captain's banner. A rerun with the kind, task and text of
 * a note still on the banner returns that note, and takes its new detail when
 * the detail changed (`updated`); once a note has expired or been dismissed,
 * the same line posts a new one. Sends no push: notes inform. Throws a Refusal.
 */
export function postNote(
  deps: NoteDeps,
  captainId: string,
  draft: {
    kind: NoteKind;
    text: string;
    issueId?: string | null;
    taskKey: string | null;
    detail: string;
  } & Partial<Action>,
): { note: Note; state: PostState } {
  const text = draft.text.trim();
  const taskKey = draft.taskKey?.trim().toUpperCase() || null;
  const detail = draft.detail.trim();
  const draftAction = { link: draft.link ?? null, browser: draft.browser ?? null };
  const blockers = noteBlockers({ text, taskKey });
  if (draft.kind !== "blocker" && !sameAction(draftAction, NO_ACTION)) {
    blockers.push({
      reason: "only a blocker note takes --url or --browser-session",
      fix: "post it with --kind blocker, or put the link in --detail",
    });
  }
  if (blockers.length > 0) throw new Refusal(blockers);
  const now = deps.now();
  const existing = deps.notes.findOnBanner(
    captainId,
    draft.kind,
    draft.issueId ?? taskKey,
    text,
    now,
  );
  if (existing !== null) {
    // Each half of the action a rerun leaves out is kept, as an ask's is.
    const action = mergeAction(existing, draftAction);
    if (existing.detail === detail && sameAction(existing, action)) {
      return { note: existing, state: "exists" };
    }
    deps.notes.setDetail(existing.id, detail, action);
    deps.bb.rpc.experimental_invalidate(noteTags(captainId, existing.kind));
    return { note: { ...existing, detail, ...action }, state: "updated" };
  }
  const note = deps.notes.post({
    captainId,
    kind: draft.kind,
    taskKey,
    issueId: draft.issueId ?? null,
    text,
    detail,
    postedAt: now,
    ...draftAction,
  });
  deps.bb.rpc.experimental_invalidate(noteTags(captainId, note.kind));
  return { note, state: "posted" };
}

/** The note an id such as `n3` names on this Captain, or a refusal. */
export function noteOrRefuse(notes: Pick<Notes, "note">, captainId: string, address: string): Note {
  const id = address.trim().toLowerCase();
  const note = notes.note(id);
  if (note === null || note.captainId !== captainId)
    refuseWith(`no note ${id} on this Captain`, "bb captain post --help");
  return note;
}

/** Take a note off the banner for good; `changed` is false when it was already gone. */
export function dismissNote(deps: NoteDeps, captainId: string, address: string, by: NoteDismisser) {
  const note = noteOrRefuse(deps.notes, captainId, address);
  const changed = deps.notes.dismiss(note.id, by, deps.now());
  if (changed) deps.bb.rpc.experimental_invalidate(noteTags(captainId, note.kind));
  return { note: deps.notes.note(note.id) ?? note, changed };
}

/**
 * Record the user's first sight of notes opened together, which starts their
 * seen expiry. Blockers never expire, so their sight is not recorded.
 * Returns how many it was the first sight of.
 */
export function seeNotes(deps: NoteDeps, captainId: string, addresses: readonly string[]): number {
  const notes = [...new Set(addresses)].map((address) =>
    noteOrRefuse(deps.notes, captainId, address),
  );
  const ids = notes.flatMap((note) => (note.kind === "blocker" ? [] : [note.id]));
  const seen = ids.length === 0 ? 0 : deps.notes.see(ids, deps.now());
  if (seen > 0) deps.bb.rpc.experimental_invalidate([notesTag(captainId)]);
  return seen;
}

const toNoteItem = (
  note: Note,
  captainProjectId: string | null,
  failed: readonly { id: string }[],
): NoteItem => ({
  kind: "note",
  key: `note:${note.id}`,
  id: note.id,
  noteKind: note.kind,
  text: note.text,
  detail: withImageAddresses(note.detail, note.captainId, failed),
  task: note.taskKey,
  ...(note.issueId ? { issueId: note.issueId } : {}),
  since: note.postedAt,
  messageSeq: visibleMessageSeq(note.messageSeq),
  captainProjectId: captainProjectId || null,
  seenAt: note.seenAt,
  expiresAt: noteExpiresAt(note.kind, note.postedAt, note.seenAt),
  ...actionFields(note),
  snoozedUntil: null,
  skipOrder: null,
});

/** The banner's notes: undismissed and unexpired, oldest first. */
export const noteItems = (
  deps: Pick<CommandDeps, "notes" | "now" | "store">,
  captainId: string,
  captainProjectId: string | null,
): NoteItem[] => {
  const failed = deps.store.failedItemImages(captainId);
  return deps.notes
    .onBannerOf(captainId, deps.now())
    .map((note) => toNoteItem(note, captainProjectId, failed));
};

export const noteCliItem = (note: Note, state: string): Item => ({
  id: note.id,
  ok: true,
  state,
  detail: [note.kind, note.taskKey ?? "-", note.text].join("  "),
  data: {
    kind: note.kind,
    task: note.taskKey,
    text: note.text,
    detail: note.detail,
    postedAt: note.postedAt,
    expiresAt: noteExpiresAt(note.kind, note.postedAt, note.seenAt),
    messageSeq: visibleMessageSeq(note.messageSeq),
    dismissed: note.dismissedAt !== null,
    ...(note.link === null ? {} : { link: note.link }),
    ...(note.browser === null ? {} : { browser: note.browser }),
  },
});

/**
 * The Captain message a note links to: the final assistant message of the
 * Captain turn that was running when the note was posted, the turn that ran
 * `bb captain post`. A note posted between turns, or in a turn that failed or
 * was interrupted, never links, so it can never point at a later, unrelated
 * answer.
 * - `number >= 0`: that turn completed with a final message after the post.
 * - `MESSAGE_SEQ_NONE`: that turn ended otherwise, or the note was posted
 *   outside a turn and a later turn has started, or it predates the timeline
 *   window. The note shows no message link.
 * - `null`: that turn is still running, or no turn has started since; wait.
 */
export function resolveNoteMessageFromTimeline(
  timeline: TimelineSnapshotLike,
  note: Pick<Note, "postedAt">,
  turns: readonly TimelineTurn[] = extractTimelineTurns(timeline),
): number | null {
  if (predatesTimeline(timeline, note.postedAt)) return MESSAGE_SEQ_NONE;
  const turn = turns.findLast((entry) => entry.startedAt <= note.postedAt);
  if (turn !== undefined && (turn.status === "pending" || turn.completedAt >= note.postedAt)) {
    if (turn.status === "pending") return null;
    if (turn.status !== "completed") return MESSAGE_SEQ_NONE;
    const message = turn.terminalMessage;
    return message !== null && message.createdAt >= note.postedAt ? message.seq : MESSAGE_SEQ_NONE;
  }
  return turns.some((entry) => entry.startedAt > note.postedAt) ? MESSAGE_SEQ_NONE : null;
}
