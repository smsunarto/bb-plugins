// What render_ui stored: the spec or page each `::ui` line shows. A UI belongs
// to the threads whose replies can hold its line: the one that rendered it, and
// the forks and side chats that inherited that reply. It is kept as long as one
// of them exists, and no other thread can read it.
import { randomInt } from "node:crypto";
import { promisify } from "node:util";
import { deflateRaw, inflateRaw } from "node:zlib";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { OpenDatabase } from "../db";
import { replyBlocks, UI_ID, type FenceLanguage, type StoredUi } from "../core/reply";
import { isGone, newestReplies } from "./replies";

/** `seq` is the order UIs were rendered in, which is the order replies show them in. */
export const STORED_UI_MIGRATION = `CREATE TABLE stored_ui (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    language TEXT NOT NULL,
    body BLOB NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE stored_ui_threads (
    thread_id TEXT NOT NULL,
    ui INTEGER NOT NULL REFERENCES stored_ui (seq),
    PRIMARY KEY (thread_id, ui)
  ) WITHOUT ROWID;
  CREATE INDEX stored_ui_threads_ui ON stored_ui_threads (ui);`;

/**
 * Compressed bytes one thread's UIs may take: about 4,000 cards. Past it
 * render_ui refuses, since dropping an old one would empty an old reply.
 */
export const MAX_THREAD_BYTES = 8 * 1024 * 1024;

const ID_LETTERS = "0123456789abcdefghijklmnopqrstuvwxyz";
const FORK_PAGE = 200;
const ID_PAGE = 200;

const deflate = promisify(deflateRaw);
const inflate = promisify(inflateRaw);

/** Stored by show_ui, the pilot tool before render_ui. Those rows name no thread. */
const pilotUi = z.object({ source: z.string() });

/** A stored UI as its thread reads it. `order` rises with each one rendered; pilot UIs have 0. */
export interface ReadUi extends StoredUi {
  readonly order: number;
}

interface Row {
  readonly seq: number;
  readonly language: FenceLanguage;
  readonly body: Buffer;
}

/** What a thread says of where it came from. */
type Fork = Pick<
  Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>,
  "id" | "sourceThreadId" | "createdAt"
>;

export interface StoredUis {
  /** Keeps a checked block and returns its id, or null once the thread's space is used up. */
  save(threadId: string, block: StoredUi): Promise<string | null>;
  /** The UI under `id` when `threadId` rendered or inherited it. */
  read(threadId: string, id: string): Promise<ReadUi | null>;
  /** Forgets a deleted thread's UIs, except those its forks inherited. */
  release(thread: Fork): Promise<void>;
  /** Releases threads deleted while the plugin wasn't running. */
  sweep(): Promise<void>;
}

function newId(): string {
  return Array.from({ length: 10 }, () => ID_LETTERS[randomInt(ID_LETTERS.length)]).join("");
}

/** What a read of a thread answers, or null once the thread is deleted. */
async function unlessGone<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if (isGone(error)) return null;
    throw error;
  }
}

export function createStoredUis(
  bb: Pick<BbPluginApi, "sdk" | "storage">,
  database: OpenDatabase,
  maxThreadBytes = MAX_THREAD_BYTES,
): StoredUis {
  function find(threadId: string, id: string): Row | undefined {
    return database()
      .prepare(
        `SELECT seq, language, body FROM stored_ui JOIN stored_ui_threads ON ui = seq
         WHERE id = ? AND thread_id = ?`,
      )
      .get(id, threadId) as Row | undefined;
  }

  const existing = (threadId: string) => unlessGone(bb.sdk.threads.get({ threadId }));

  /**
   * The threads `fork` comes from, nearest first, each with when the next one
   * was forked from it. `deleted` is one bb no longer answers for.
   */
  async function ancestors(
    fork: Fork,
    deleted?: Fork,
  ): Promise<{ readonly id: string; readonly until: number }[]> {
    const found: { id: string; until: number }[] = [];
    let at: Fork | null = fork;
    while (at !== null) {
      const { sourceThreadId: id, createdAt: until }: Fork = at;
      if (id === null || found.some((ancestor) => ancestor.id === id)) break;
      found.push({ id, until });
      // Each thread names the next.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      at = id === deleted?.id ? deleted : await existing(id);
    }
    return found;
  }

  /**
   * Gives a fork the UIs whose lines are in the replies it copied, when the
   * thread a reply comes from may read them. bb copies a reply with the time it
   * was recorded, so what a fork has from an ancestor is older than the fork
   * made from that ancestor. A line the source has since edited away, or one
   * any fork on the way wrote itself, gives nothing.
   */
  async function inherit(fork: Fork, deleted?: Fork): Promise<void> {
    const db = database();
    const heldBy = db.prepare(
      `SELECT id, seq FROM stored_ui JOIN stored_ui_threads ON ui = seq WHERE thread_id = ?`,
    );
    const held = new Map<string, { seq: number; until: number }>();
    for (const { id: threadId, until } of await ancestors(fork, deleted)) {
      for (const { id, seq } of heldBy.all(threadId) as { id: string; seq: number }[]) {
        // The nearest holder was forked from last, so its limit covers the others'.
        if (!held.has(id)) held.set(id, { seq, until });
      }
    }
    if (held.size === 0) return;
    const grant = db.prepare(
      "INSERT OR IGNORE INTO stored_ui_threads (thread_id, ui) VALUES (?, ?)",
    );
    for await (const reply of newestReplies(bb.sdk, fork.id)) {
      for (const block of replyBlocks(reply.text)) {
        const ui = block.kind === "directive" ? held.get(block.id) : undefined;
        if (ui !== undefined && reply.createdAt < ui.until) grant.run(fork.id, ui.seq);
      }
    }
  }

  const uis: StoredUis = {
    async save(threadId, { source, language }) {
      const body = await deflate(source);
      const db = database();
      return db.transaction(() => {
        const { used } = db
          .prepare(
            `SELECT COALESCE(SUM(LENGTH(body)), 0) AS used FROM stored_ui
             JOIN stored_ui_threads ON ui = seq WHERE thread_id = ?`,
          )
          .get(threadId) as { used: number };
        if (used + body.length > maxThreadBytes) return null;
        const id = newId();
        const { lastInsertRowid } = db
          .prepare("INSERT INTO stored_ui (id, language, body, created_at) VALUES (?, ?, ?, ?)")
          .run(id, language, body, Date.now());
        db.prepare("INSERT INTO stored_ui_threads (thread_id, ui) VALUES (?, ?)").run(
          threadId,
          lastInsertRowid,
        );
        return id;
      })();
    },

    async read(threadId, id) {
      if (!UI_ID.test(id)) return null;
      let row = find(threadId, id);
      if (row === undefined) {
        const pilot = pilotUi.safeParse(await bb.storage.kv.get(`ui:${id}`));
        if (pilot.success) return { source: pilot.data.source, language: "ui", order: 0 };
        const thread = await existing(threadId);
        if (thread === null) return null;
        await inherit(thread);
        row = find(threadId, id);
      }
      if (row === undefined) return null;
      const source = (await inflate(row.body)).toString("utf8");
      return { source, language: row.language, order: row.seq };
    },

    async release(thread) {
      const db = database();
      // Its forks can also show what it copied and nobody has looked at in it yet.
      const from = [thread.id, ...(await ancestors(thread)).map((ancestor) => ancestor.id)];
      const held = db.prepare("SELECT 1 FROM stored_ui_threads WHERE thread_id = ? LIMIT 1");
      if (from.every((id) => held.get(id) === undefined)) return;
      for (let offset = 0; ; offset += FORK_PAGE) {
        const forks = await bb.sdk.threads.list({
          sourceThreadId: thread.id,
          includeHidden: true,
          limit: FORK_PAGE,
          offset,
        });
        // One deleted meanwhile has nothing left to show.
        for (const fork of forks) await unlessGone(inherit(fork, thread));
        if (forks.length < FORK_PAGE) break;
      }
      db.transaction(() => {
        db.prepare("DELETE FROM stored_ui_threads WHERE thread_id = ?").run(thread.id);
        db.prepare(
          "DELETE FROM stored_ui WHERE seq NOT IN (SELECT ui FROM stored_ui_threads)",
        ).run();
      })();
    },

    async sweep() {
      const owners = (
        database().prepare("SELECT DISTINCT thread_id FROM stored_ui_threads").all() as {
          thread_id: string;
        }[]
      ).map((row) => row.thread_id);
      for (let at = 0; at < owners.length; at += ID_PAGE) {
        const threadIds = owners.slice(at, at + ID_PAGE);
        const threads = await bb.sdk.threads.list({
          threadIds,
          includeHidden: true,
          limit: ID_PAGE,
        });
        const known = new Set(threads.map((thread) => thread.id));
        for (const id of threadIds) {
          // A list can leave a thread out for other reasons; only a 404 says it is gone.
          if (known.has(id) || (await existing(id)) !== null) continue;
          await uis.release({ id, sourceThreadId: null, createdAt: 0 });
        }
      }
    },
  };
  return uis;
}
