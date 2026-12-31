// What render_ui stored: the spec or page each `::ui` line shows. A UI belongs
// to the thread that rendered it. A fork or side chat gets every UI its source
// may read when it is made, so it can show the lines it copied. A UI is kept as
// long as one of its threads exists, and no other thread can read it.
import { randomInt } from "node:crypto";
import { promisify } from "node:util";
import { deflateRaw, inflateRaw } from "node:zlib";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { OpenDatabase } from "../database";
import { UI_ID, type FenceLanguage, type StoredUi } from "../../core/reply/reply";
import { isGone, LIST_PAGE, listThreads } from "./threads";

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
  /** The UI under `id` when `threadId` rendered it or was made from a thread that could show it. */
  read(threadId: string, id: string): Promise<ReadUi | null>;
  /** Whether `read` finds it, without unpacking it. */
  has(threadId: string, id: string): Promise<boolean>;
  /** Gives a new fork or side chat what its source may read. Repeating it changes nothing. */
  inherit(fork: Fork): Promise<void>;
  /** Forgets a deleted thread's UIs, except those its forks have. */
  release(thread: Fork): Promise<void>;
  /** Catches up on threads made and deleted while the plugin wasn't running. */
  sweep(): Promise<void>;
}

function newId(): string {
  return Array.from({ length: 10 }, () => ID_LETTERS[randomInt(ID_LETTERS.length)]).join("");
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

  /** The part of a sweep that gives forks their UIs, while it runs. */
  let catchingUp: Promise<void> | null = null;
  /** Releases and sweeps, one after the other; null once all are done. */
  let tidying: Promise<void> | null = null;
  function tidy(work: () => Promise<void>): Promise<void> {
    const run = tidying === null ? work() : tidying.then(work);
    // The next one goes on whether or not this one failed.
    const settled: Promise<void> = run
      .catch(() => {})
      .then(() => {
        if (tidying === settled) tidying = null;
      });
    tidying = settled;
    return run;
  }

  /** `find`, once more after a catch-up still under way: a fork it hasn't reached yet has no UIs. */
  async function findSettled(threadId: string, id: string): Promise<Row | undefined> {
    const row = find(threadId, id);
    if (row !== undefined || catchingUp === null) return row;
    await catchingUp;
    return find(threadId, id);
  }

  const pilot = async (id: string) => {
    const kept = pilotUi.safeParse(await bb.storage.kv.get(`ui:${id}`));
    return kept.success ? kept.data : null;
  };

  function inherit({ id, sourceThreadId, createdAt }: Fork): void {
    if (sourceThreadId === null) return;
    database()
      .prepare(
        `INSERT OR IGNORE INTO stored_ui_threads (thread_id, ui)
         SELECT ?, ui FROM stored_ui_threads JOIN stored_ui ON seq = ui
         WHERE thread_id = ? AND created_at <= ?`,
      )
      .run(id, sourceThreadId, createdAt);
  }

  /** Gives forks what their sources may read, oldest first: a fork's source has its UIs before the fork asks. */
  async function inheritAll(args: { readonly sourceThreadId?: string }): Promise<void> {
    const forks = await listThreads(bb.sdk, { ...args, originKind: "fork" });
    database().transaction(() => {
      for (const fork of forks.sort((a, b) => a.createdAt - b.createdAt)) inherit(fork);
    })();
  }

  /** Whether bb says the thread is deleted. A list can leave a thread out for other reasons. */
  async function isDeleted(threadId: string): Promise<boolean> {
    try {
      await bb.sdk.threads.get({ threadId });
      return false;
    } catch (error) {
      if (isGone(error)) return true;
      throw error;
    }
  }

  async function releaseNow(thread: Fork): Promise<void> {
    const db = database();
    inherit(thread);
    const held = db.prepare("SELECT 1 FROM stored_ui_threads WHERE thread_id = ? LIMIT 1");
    if (held.get(thread.id) === undefined) return;
    await inheritAll({ sourceThreadId: thread.id });
    drop(thread.id);
  }

  /** Deletes what only this thread could still read. */
  function drop(threadId: string): void {
    const db = database();
    db.transaction(() => {
      const released = db
        .prepare("DELETE FROM stored_ui_threads WHERE thread_id = ? RETURNING ui")
        .all(threadId) as { ui: number }[];
      const dropUi = db.prepare(
        "DELETE FROM stored_ui WHERE seq = ? AND NOT EXISTS (SELECT 1 FROM stored_ui_threads WHERE ui = seq)",
      );
      for (const { ui } of released) dropUi.run(ui);
    })();
  }

  async function sweepNow(): Promise<void> {
    const held = database().prepare("SELECT DISTINCT thread_id FROM stored_ui_threads");
    if (held.get() === undefined) return;
    const inherited = inheritAll({});
    catchingUp = inherited
      .catch(() => {})
      .then(() => {
        catchingUp = null;
      });
    await inherited;
    const owners = (held.all() as { thread_id: string }[]).map((row) => row.thread_id);
    for (let at = 0; at < owners.length; at += LIST_PAGE) {
      const threadIds = owners.slice(at, at + LIST_PAGE);
      const threads = await listThreads(bb.sdk, { threadIds });
      const known = new Set(threads.map((thread) => thread.id));
      for (const id of threadIds) {
        if (known.has(id) || !(await isDeleted(id))) continue;
        drop(id);
      }
    }
  }

  return {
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
      const row = await findSettled(threadId, id);
      if (row === undefined) {
        const kept = await pilot(id);
        return kept && { source: kept.source, language: "ui", order: 0 };
      }
      const source = (await inflate(row.body)).toString("utf8");
      return { source, language: row.language, order: row.seq };
    },

    async has(threadId, id) {
      if (!UI_ID.test(id)) return false;
      return (await findSettled(threadId, id)) !== undefined || (await pilot(id)) !== null;
    },

    async inherit(fork) {
      // Its source may be a fork that the catch-up hasn't reached yet.
      if (catchingUp !== null) await catchingUp;
      inherit(fork);
    },
    release: (thread) => tidy(() => releaseNow(thread)),
    sweep: () => tidy(sweepNow),
  };
}
