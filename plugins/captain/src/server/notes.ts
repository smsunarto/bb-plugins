import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  DISMISS_WAKE_DELAY_MS,
  NOTE_KINDS,
  NOTE_SEEN_TTL_MS,
  NOTE_TTL_MS,
  noteExpiresAt,
  type NoteItem,
  type NoteKind,
} from "../contract/queue.ts";
import type { BrowserSessionRef, ItemLink } from "../contract/link.ts";
import { asksTag, crewTag, notesTag } from "../contract/rpc.ts";
import { ASK_TEXT_MAX } from "./asks.ts";
import { CREW_TASK_KEY } from "./crew.ts";
import { Refusal, type Blocker, type Item } from "./output.ts";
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
  type TimelineSnapshotLike,
  type TimelineTurn,
} from "./ship-links.ts";
import { MESSAGE_SEQ_NONE, visibleMessageSeq } from "./store.ts";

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

type NoteRecord = ActionRecord & {
  id: string;
  captain_id: string;
  kind: NoteKind;
  task_key: string | null;
  text: string;
  detail: string;
  posted_at: number;
  message_seq: number | null;
  seen_at: number | null;
  dismissed_at: number | null;
};

/** Dismissed and expired notes are pruned this long after posting; open blockers never are. */
export const NOTE_KEEP_MS = 30 * 24 * 60 * 60_000;

const toNote = (row: NoteRecord): Note => ({
  id: row.id,
  captainId: row.captain_id,
  kind: row.kind,
  taskKey: row.task_key,
  text: row.text,
  detail: row.detail,
  postedAt: row.posted_at,
  messageSeq: row.message_seq,
  seenAt: row.seen_at,
  dismissedAt: row.dismissed_at,
  ...actionOf(row),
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
export function openNotes(bb: Pick<BbPluginApi, "storage">) {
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
  const windows = (now: number) => [now - NOTE_TTL_MS, now - NOTE_SEEN_TTL_MS] as const;
  const q = {
    select: db.prepare<[string], NoteRecord>("SELECT * FROM notes WHERE id = ?"),
    onBanner: db.prepare<[string, number, number], NoteRecord>(
      `SELECT * FROM notes WHERE captain_id = ? AND ${ON_BANNER} ORDER BY posted_at, rowid`,
    ),
    unlinked: db.prepare<[string, number, number], NoteRecord>(
      `SELECT * FROM notes WHERE captain_id = ? AND message_seq IS NULL AND ${ON_BANNER}
       ORDER BY posted_at, rowid`,
    ),
    findOnBanner: db.prepare<[string, NoteKind, string | null, string, number, number], NoteRecord>(
      `SELECT * FROM notes WHERE captain_id = ? AND kind = ? AND task_key IS ? AND text = ?
         AND ${ON_BANNER} ORDER BY rowid DESC LIMIT 1`,
    ),
    openBlockers: db.prepare<[string], { count: number }>(
      `SELECT COUNT(*) AS count FROM notes
       WHERE captain_id = ? AND kind = 'blocker' AND dismissed_at IS NULL`,
    ),
    last: db.prepare<[], { last: number | null }>(
      "SELECT MAX(CAST(substr(id, 2) AS INTEGER)) AS last FROM notes",
    ),
    insert: db.prepare(
      `INSERT INTO notes (id, captain_id, kind, task_key, text, detail, posted_at,
         link_url, link_label, link_bb_browser, browser_session)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    // The newest row stays, so ids never repeat; an open blocker stays until cleared.
    prune: db.prepare(
      `DELETE FROM notes WHERE posted_at < ? AND id != ?
         AND NOT (kind = 'blocker' AND dismissed_at IS NULL)`,
    ),
    setDetail: db.prepare(
      `UPDATE notes SET detail = ?, link_url = ?, link_label = ?, link_bb_browser = ?,
         browser_session = ? WHERE id = ? AND dismissed_at IS NULL`,
    ),
    dismiss: db.prepare(
      "UPDATE notes SET dismissed_at = ?, dismissed_by = ? WHERE id = ? AND dismissed_at IS NULL",
    ),
    // Only the user's own Dismiss, and only inside its undo window.
    undismiss: db.prepare(
      `UPDATE notes SET dismissed_at = NULL, dismissed_by = NULL
       WHERE id = ? AND dismissed_by = 'user' AND dismissed_at >= ?`,
    ),
    see: db.prepare("UPDATE notes SET seen_at = ? WHERE id = ? AND seen_at IS NULL"),
    setSeq: db.prepare("UPDATE notes SET message_seq = ? WHERE id = ? AND message_seq IS NULL"),
  };
  return {
    note(id: string): Note | null {
      const row = q.select.get(id.trim().toLowerCase());
      return row === undefined ? null : toNote(row);
    },
    /** This Captain's notes on the banner at `now`, oldest first. */
    onBannerOf(captainId: string, now: number): Note[] {
      return q.onBanner.all(captainId, ...windows(now)).map(toNote);
    },
    /** How many blockers are open on this Captain's banner; they never expire. */
    openBlockerCount(captainId: string): number {
      return q.openBlockers.get(captainId)?.count ?? 0;
    },
    /** Notes on the banner at `now` with no message decided yet, oldest first. */
    unlinkedOf(captainId: string, now: number): Note[] {
      return q.unlinked.all(captainId, ...windows(now)).map(toNote);
    },
    /** The note on the banner with this kind, task and text, so a rerun posts nothing twice. */
    findOnBanner(
      captainId: string,
      kind: NoteKind,
      taskKey: string | null,
      text: string,
      now: number,
    ): Note | null {
      const row = q.findOnBanner.get(captainId, kind, taskKey, text, ...windows(now));
      return row === undefined ? null : toNote(row);
    },
    /** Insert under the next short id, `n1`, `n2`, …, and prune old closed notes. */
    post(
      note: Pick<Note, "captainId" | "kind" | "taskKey" | "text" | "detail" | "postedAt"> &
        Partial<Action>,
    ): Note {
      return db.transaction(() => {
        const id = `n${(q.last.get()?.last ?? 0) + 1}`;
        q.insert.run(
          id,
          note.captainId,
          note.kind,
          note.taskKey,
          note.text,
          note.detail,
          note.postedAt,
          ...actionColumns({ link: note.link ?? null, browser: note.browser ?? null }),
        );
        q.prune.run(note.postedAt - NOTE_KEEP_MS, id);
        return toNote(q.select.get(id) as NoteRecord);
      })();
    },
    /** Replace an open note's detail, link and browser session together. */
    setDetail(id: string, detail: string, action: Action = NO_ACTION): void {
      q.setDetail.run(detail, ...actionColumns(action), id);
    },
    /** True only when this call dismissed it. */
    dismiss(id: string, by: NoteDismisser, at: number): boolean {
      return q.dismiss.run(at, by, id).changes === 1;
    },
    /** Undo the user's Dismiss made at `since` or later; true only when this call reopened it. */
    undismiss(id: string, since: number): boolean {
      return q.undismiss.run(id, since).changes === 1;
    },
    /** True only when this call recorded the first sight. */
    see(id: string, at: number): boolean {
      return q.see.run(at, id).changes === 1;
    },
    /** True only when this call wrote the seq. */
    setMessageSeqOnce(id: string, messageSeq: number): boolean {
      return q.setSeq.run(messageSeq, id).changes === 1;
    },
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
  const existing = deps.notes.findOnBanner(captainId, draft.kind, taskKey, text, now);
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
  if (note === null || note.captainId !== captainId) {
    throw new Refusal([{ reason: `no note ${id} on this Captain`, fix: "bb captain post --help" }]);
  }
  return note;
}

/** Take a note off the banner for good; `changed` is false when it was already gone. */
export function dismissNote(
  deps: NoteDeps,
  captainId: string,
  address: string,
  by: NoteDismisser,
): { note: Note; changed: boolean } {
  const note = noteOrRefuse(deps.notes, captainId, address);
  const changed = deps.notes.dismiss(note.id, by, deps.now());
  if (changed) deps.bb.rpc.experimental_invalidate(noteTags(captainId, note.kind));
  return { note: deps.notes.note(note.id) ?? note, changed };
}

/**
 * Undo the user's Dismiss of a note: it shows again exactly as it was. Only
 * within the banner's undo window (with a little room for the round trip);
 * a note the Captain cleared, or one dismissed long ago, stays closed.
 */
export function undismissNote(deps: NoteDeps, captainId: string, address: string): Note {
  const note = noteOrRefuse(deps.notes, captainId, address);
  if (!deps.notes.undismiss(note.id, deps.now() - DISMISS_WAKE_DELAY_MS)) {
    throw new Refusal([
      {
        reason:
          note.dismissedAt === null
            ? `${note.id} is not dismissed`
            : `${note.id} can no longer be undone`,
        fix: "nothing to do",
      },
    ]);
  }
  deps.bb.rpc.experimental_invalidate(noteTags(captainId, note.kind));
  return deps.notes.note(note.id) ?? note;
}

/**
 * Record the user's first sight of a note, which starts its seen expiry.
 * Blockers never expire, so their sight is not recorded.
 */
export function seeNote(deps: NoteDeps, captainId: string, address: string): Note {
  const note = noteOrRefuse(deps.notes, captainId, address);
  if (note.kind !== "blocker" && deps.notes.see(note.id, deps.now())) {
    deps.bb.rpc.experimental_invalidate([notesTag(captainId)]);
  }
  return deps.notes.note(note.id) ?? note;
}

export function toNoteItem(note: Note, captainProjectId: string | null): NoteItem {
  return {
    kind: "note",
    key: `note:${note.id}`,
    id: note.id,
    noteKind: note.kind,
    text: note.text,
    detail: note.detail,
    task: note.taskKey,
    since: note.postedAt,
    messageSeq: visibleMessageSeq(note.messageSeq),
    captainProjectId: captainProjectId === "" ? null : captainProjectId,
    seenAt: note.seenAt,
    expiresAt: noteExpiresAt(note.kind, note.postedAt, note.seenAt),
    ...actionFields(note),
    snoozedUntil: null,
    skipOrder: null,
  };
}

/** The banner's notes: undismissed and unexpired, oldest first. */
export function noteItems(
  deps: Pick<NoteDeps, "notes" | "now">,
  captainId: string,
  captainProjectId: string | null,
): NoteItem[] {
  return deps.notes
    .onBannerOf(captainId, deps.now())
    .map((note) => toNoteItem(note, captainProjectId));
}

export function noteCliItem(note: Note, state: string): Item {
  return {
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
  };
}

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
  if (timeline.timelinePage?.olderCursor != null && timeline.rows.length > 0) {
    let earliest = Number.POSITIVE_INFINITY;
    for (const row of timeline.rows) earliest = Math.min(earliest, row.startedAt, row.createdAt);
    if (earliest > note.postedAt) return MESSAGE_SEQ_NONE;
  }
  const turn = turns.findLast((entry) => entry.startedAt <= note.postedAt);
  if (turn !== undefined && (turn.status === "pending" || turn.completedAt >= note.postedAt)) {
    if (turn.status === "pending") return null;
    if (turn.status !== "completed") return MESSAGE_SEQ_NONE;
    const message = turn.terminalMessage;
    return message !== null && message.createdAt >= note.postedAt ? message.seq : MESSAGE_SEQ_NONE;
  }
  return turns.some((entry) => entry.startedAt > note.postedAt) ? MESSAGE_SEQ_NONE : null;
}
