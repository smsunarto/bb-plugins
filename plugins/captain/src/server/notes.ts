import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { NOTE_KINDS, noteExpiresAt, type NoteItem, type NoteKind } from "../contract/queue.ts";
import { notesTag } from "../contract/rpc.ts";
import { ASK_TEXT_MAX } from "./asks.ts";
import { Refusal, type Blocker, type Item } from "./output.ts";
import {
  extractCompletedTimelineTurns,
  type CompletedTimelineTurn,
  type TimelineSnapshotLike,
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
  dismissedBy: NoteDismisser | null;
};

type NoteRecord = {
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
  dismissed_by: NoteDismisser | null;
};

/** Notes are pruned this long after posting; the banner never shows one this old. */
export const NOTE_KEEP_MS = 30 * 24 * 60 * 60_000;
const TASK_KEY = /^[A-Z][A-Z0-9]*-\d+$/u;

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
  dismissedBy: row.dismissed_by,
});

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
    dismissed_by TEXT CHECK (dismissed_by IN ('user', 'captain'))
  );
  CREATE INDEX IF NOT EXISTS notes_on_banner ON notes (captain_id, posted_at)
    WHERE dismissed_at IS NULL`);
  const select = db.prepare<[string], NoteRecord>("SELECT * FROM notes WHERE id = ?");
  return {
    note(id: string): Note | null {
      const row = select.get(id.trim().toLowerCase());
      return row === undefined ? null : toNote(row);
    },
    /** Undismissed notes posted since `since`, oldest first. */
    openNotesOf(captainId: string, since: number): Note[] {
      return db
        .prepare<[string, number], NoteRecord>(
          `SELECT * FROM notes WHERE captain_id = ? AND dismissed_at IS NULL AND posted_at >= ?
           ORDER BY posted_at, rowid`,
        )
        .all(captainId, since)
        .map(toNote);
    },
    /** The undismissed note with this kind, task and text, so a rerun posts nothing twice. */
    findOpen(captainId: string, kind: NoteKind, taskKey: string | null, text: string): Note | null {
      const row = db
        .prepare<[string, NoteKind, string | null, string], NoteRecord>(
          `SELECT * FROM notes WHERE captain_id = ? AND kind = ? AND task_key IS ? AND text = ?
             AND dismissed_at IS NULL ORDER BY rowid DESC LIMIT 1`,
        )
        .get(captainId, kind, taskKey, text);
      return row === undefined ? null : toNote(row);
    },
    /** Insert under the next short id, `n1`, `n2`, …, and prune notes past `NOTE_KEEP_MS`. */
    post(
      note: Pick<Note, "captainId" | "kind" | "taskKey" | "text" | "detail" | "postedAt">,
    ): Note {
      return db.transaction(() => {
        const { last } = db
          .prepare<[], { last: number | null }>(
            "SELECT MAX(CAST(substr(id, 2) AS INTEGER)) AS last FROM notes",
          )
          .get() ?? { last: null };
        const id = `n${(last ?? 0) + 1}`;
        db.prepare(
          `INSERT INTO notes (id, captain_id, kind, task_key, text, detail, posted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(id, note.captainId, note.kind, note.taskKey, note.text, note.detail, note.postedAt);
        // The newest row stays, so ids never repeat.
        db.prepare("DELETE FROM notes WHERE posted_at < ? AND id != ?").run(
          note.postedAt - NOTE_KEEP_MS,
          id,
        );
        return toNote(select.get(id) as NoteRecord);
      })();
    },
    /** True only when this call dismissed it. */
    dismiss(id: string, by: NoteDismisser, at: number): boolean {
      return (
        db
          .prepare(
            "UPDATE notes SET dismissed_at = ?, dismissed_by = ? WHERE id = ? AND dismissed_at IS NULL",
          )
          .run(at, by, id).changes === 1
      );
    },
    /** True only when this call recorded the first sight. */
    see(id: string, at: number): boolean {
      return (
        db.prepare("UPDATE notes SET seen_at = ? WHERE id = ? AND seen_at IS NULL").run(at, id)
          .changes === 1
      );
    },
    /** True only when this call wrote the seq. */
    setMessageSeqOnce(id: string, messageSeq: number): boolean {
      return (
        db
          .prepare("UPDATE notes SET message_seq = ? WHERE id = ? AND message_seq IS NULL")
          .run(messageSeq, id).changes === 1
      );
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
  if (draft.taskKey !== null && !TASK_KEY.test(draft.taskKey)) {
    blockers.push({
      reason: `${JSON.stringify(draft.taskKey)} is not a task key`,
      fix: "pass --task <key>, such as BBP-12, or leave it out",
    });
  }
  return blockers;
}

/**
 * Post a note to the Captain's banner, or return the undismissed one with the
 * same kind, task and text, so a rerun posts nothing twice. Sends no push:
 * notes inform. Throws a Refusal.
 */
export function postNote(
  deps: NoteDeps,
  captainId: string,
  draft: { kind: NoteKind; text: string; taskKey: string | null; detail: string },
): { note: Note; state: "posted" | "exists" } {
  const text = draft.text.trim();
  const taskKey = draft.taskKey?.trim().toUpperCase() || null;
  const blockers = noteBlockers({ text, taskKey });
  if (blockers.length > 0) throw new Refusal(blockers);
  const existing = deps.notes.findOpen(captainId, draft.kind, taskKey, text);
  if (existing !== null) return { note: existing, state: "exists" };
  const note = deps.notes.post({
    captainId,
    kind: draft.kind,
    taskKey,
    text,
    detail: draft.detail.trim(),
    postedAt: deps.now(),
  });
  deps.bb.rpc.experimental_invalidate([notesTag(captainId)]);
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

/** Take a note off the banner for good; a second dismiss changes nothing. */
export function dismissNote(
  deps: NoteDeps,
  captainId: string,
  address: string,
  by: NoteDismisser,
): Note {
  const note = noteOrRefuse(deps.notes, captainId, address);
  if (deps.notes.dismiss(note.id, by, deps.now())) {
    deps.bb.rpc.experimental_invalidate([notesTag(captainId)]);
  }
  return deps.notes.note(note.id) ?? note;
}

/** Record the user's first sight of a note, which starts its seen expiry. */
export function seeNote(deps: NoteDeps, captainId: string, address: string): Note {
  const note = noteOrRefuse(deps.notes, captainId, address);
  if (deps.notes.see(note.id, deps.now())) {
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
  const now = deps.now();
  return deps.notes
    .openNotesOf(captainId, now - NOTE_KEEP_MS)
    .map((note) => toNoteItem(note, captainProjectId))
    .filter((item) => item.expiresAt === null || item.expiresAt > now);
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
    },
  };
}

/**
 * The Captain message a note links to: the final assistant message of the
 * first completed Captain turn that finished at or after the note was posted,
 * which is the turn that ran `bb captain post` (or the next, when a background
 * subagent posted it).
 * - `number >= 0`: that message's seq.
 * - `MESSAGE_SEQ_NONE`: that turn has no final message after the post, or the
 *   note predates the timeline window; the note shows no link.
 * - `null`: no completed turn has finished since; wait for the next idle.
 */
export function resolveNoteMessageFromTimeline(
  timeline: TimelineSnapshotLike,
  note: Pick<Note, "postedAt">,
  completedTurns: readonly CompletedTimelineTurn[] = extractCompletedTimelineTurns(timeline),
): number | null {
  if (timeline.timelinePage?.olderCursor != null && timeline.rows.length > 0) {
    let earliest = Number.POSITIVE_INFINITY;
    for (const row of timeline.rows) earliest = Math.min(earliest, row.startedAt, row.createdAt);
    if (earliest > note.postedAt) return MESSAGE_SEQ_NONE;
  }
  const turn = completedTurns.find((entry) => entry.completedAt >= note.postedAt);
  if (turn === undefined) return null;
  const message = turn.terminalMessage;
  return message !== null && message.createdAt >= note.postedAt ? message.seq : MESSAGE_SEQ_NONE;
}

/**
 * Link each of this Captain's unlinked notes on `thread.idle`, one timeline
 * read for all of them. Passes for one Captain coalesce; `again` runs one more.
 */
export function createNoteLinker(deps: {
  bb: Pick<BbPluginApi, "sdk" | "rpc">;
  notes: Notes;
  now: () => number;
}) {
  const passes = new Map<string, { again: boolean; promise: Promise<void> }>();
  const unlinked = (captainId: string) =>
    deps.notes
      .openNotesOf(captainId, deps.now() - NOTE_KEEP_MS)
      .filter((note) => note.messageSeq === null);
  const once = async (captainId: string, signal: AbortSignal): Promise<void> => {
    const pending = unlinked(captainId);
    if (pending.length === 0) return;
    const timeline = (await deps.bb.sdk.threads.timeline({
      threadId: captainId,
      includeNestedRows: "false",
      signal,
    })) as TimelineSnapshotLike;
    if (signal.aborted) return;
    const turns = extractCompletedTimelineTurns(timeline);
    let changed = false;
    for (const note of pending) {
      const seq = resolveNoteMessageFromTimeline(timeline, note, turns);
      if (seq !== null && deps.notes.setMessageSeqOnce(note.id, seq) && seq >= 0) changed = true;
    }
    if (changed) deps.bb.rpc.experimental_invalidate([notesTag(captainId)]);
  };
  return (captainId: string, signal: AbortSignal): Promise<void> => {
    if (signal.aborted || unlinked(captainId).length === 0) return Promise.resolve();
    const running = passes.get(captainId);
    if (running !== undefined) {
      running.again = true;
      return running.promise;
    }
    const pass = { again: false, promise: Promise.resolve() };
    pass.promise = (async () => {
      try {
        do {
          pass.again = false;
          await once(captainId, signal);
        } while (pass.again && !signal.aborted);
      } catch {
        // Best-effort; the next idle retries notes still unlinked.
      } finally {
        if (passes.get(captainId) === pass) passes.delete(captainId);
      }
    })();
    passes.set(captainId, pass);
    return pass.promise;
  };
}
