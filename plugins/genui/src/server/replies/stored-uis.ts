// What render_ui stored: the spec or page each `::ui` line shows. A UI belongs
// to the thread that rendered it. A fork or side chat gets every UI its source
// may read when it is made, so it can show the lines it copied. A UI is kept as
// long as one of its threads exists, and no other thread can read it.
import { randomInt } from "node:crypto";
import { promisify } from "node:util";
import { deflateRaw, inflateRaw } from "node:zlib";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Sqlite from "better-sqlite3";
import { Context, Effect, Layer, Semaphore } from "effect";
import { z } from "zod";
import { UI_ID, type FenceLanguage, type StoredUi } from "../../core/reply/reply";
import { attempt, Bb, type CallFailed } from "../bb";
import { isGone, LIST_PAGE, listThreads } from "../bb-threads";
import { Database } from "../database";
import { SharedWork } from "../shared";

/**
 * Compressed bytes one thread's UIs may take: about 4,000 cards. Past it
 * render_ui refuses, since dropping an old one would empty an old reply.
 */
const MAX_THREAD_BYTES = 8 * 1024 * 1024;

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

function newId(): string {
  return Array.from({ length: 10 }, () => ID_LETTERS[randomInt(ID_LETTERS.length)]).join("");
}

const findRow = (threadId: string, id: string) => (db: Sqlite.Database) =>
  db
    .prepare(
      `SELECT seq, language, body FROM stored_ui JOIN stored_ui_threads ON ui = seq
       WHERE id = ? AND thread_id = ?`,
    )
    .get(id, threadId) as Row | undefined;

/** Adds a UI to its thread, or answers null once the thread's space is used up. */
const insertUi =
  (threadId: string, language: FenceLanguage, body: Buffer, maxBytes: number) =>
  (db: Sqlite.Database): string | null =>
    db.transaction(() => {
      const { used } = db
        .prepare(
          `SELECT COALESCE(SUM(LENGTH(body)), 0) AS used FROM stored_ui
           JOIN stored_ui_threads ON ui = seq WHERE thread_id = ?`,
        )
        .get(threadId) as { used: number };
      if (used + body.length > maxBytes) return null;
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

const inheritUis =
  ({ id, sourceThreadId, createdAt }: Fork) =>
  (db: Sqlite.Database): void => {
    if (sourceThreadId === null) return;
    db.prepare(
      `INSERT OR IGNORE INTO stored_ui_threads (thread_id, ui)
       SELECT ?, ui FROM stored_ui_threads JOIN stored_ui ON seq = ui
       WHERE thread_id = ? AND created_at <= ?`,
    ).run(id, sourceThreadId, createdAt);
  };

/** Deletes what only this thread could still read. */
const dropUis = (threadId: string) => (db: Sqlite.Database) =>
  db.transaction(() => {
    const released = db
      .prepare("DELETE FROM stored_ui_threads WHERE thread_id = ? RETURNING ui")
      .all(threadId) as { ui: number }[];
    const dropUi = db.prepare(
      "DELETE FROM stored_ui WHERE seq = ? AND NOT EXISTS (SELECT 1 FROM stored_ui_threads WHERE ui = seq)",
    );
    for (const { ui } of released) dropUi.run(ui);
  })();

/** Every thread that has UIs. */
const ownersOf = (db: Sqlite.Database) =>
  (
    db.prepare("SELECT DISTINCT thread_id FROM stored_ui_threads").all() as { thread_id: string }[]
  ).map((row) => row.thread_id);

const CATCH_UP = "stored-ui-catch-up";

export class StoredUis extends Context.Service<
  StoredUis,
  {
    /** Keeps a checked block and returns its id, or null once the thread's space is used up. */
    readonly save: (threadId: string, block: StoredUi) => Effect.Effect<string | null, CallFailed>;
    /** The UI under `id` when `threadId` rendered it or was made from a thread that could show it. */
    readonly read: (threadId: string, id: string) => Effect.Effect<ReadUi | null, CallFailed>;
    /** Whether `read` finds it, without unpacking it. */
    readonly has: (threadId: string, id: string) => Effect.Effect<boolean, CallFailed>;
    /** Gives a new fork or side chat what its source may read. Repeating it changes nothing. */
    readonly inherit: (fork: Fork) => Effect.Effect<void, CallFailed>;
    /** Forgets a deleted thread's UIs, except those its forks have. */
    readonly release: (thread: Fork) => Effect.Effect<void, CallFailed>;
    /** Catches up on threads made and deleted while the plugin wasn't running. */
    readonly sweep: Effect.Effect<void, CallFailed>;
  }
>()("genui/server/StoredUis") {
  static readonly layerWith = (maxThreadBytes: number) =>
    Layer.effect(
      StoredUis,
      Effect.gen(function* () {
        const { sdk, storage } = yield* Bb;
        const { use } = yield* Database;
        const { share, settled } = yield* SharedWork;
        /** Releases and sweeps run one after the other. */
        const tidying = yield* Semaphore.make(1);

        /** Waits out the part of a sweep that gives forks their UIs: a fork it hasn't reached has none yet. */
        const caughtUp = settled(CATCH_UP);

        const find = Effect.fnUntraced(function* (threadId: string, id: string) {
          const row = yield* use(findRow(threadId, id));
          if (row !== undefined) return row;
          yield* caughtUp;
          return yield* use(findRow(threadId, id));
        });

        const pilot = (id: string) =>
          Effect.map(
            attempt(() => storage.kv.get(`ui:${id}`)),
            (kept) => pilotUi.safeParse(kept).data ?? null,
          );

        /** Gives forks what their sources may read, oldest first: a fork's source has its UIs before the fork asks. */
        const inheritAll = Effect.fnUntraced(function* (args: {
          readonly sourceThreadId?: string;
        }) {
          const forks = yield* listThreads(sdk, { ...args, originKind: "fork" });
          forks.sort((a, b) => a.createdAt - b.createdAt);
          yield* use((db) =>
            db.transaction(() => {
              for (const fork of forks) inheritUis(fork)(db);
            })(),
          );
        });

        /** Whether bb says the thread is deleted. A list can leave a thread out for other reasons. */
        const isDeleted = (threadId: string) =>
          attempt((signal) => sdk.threads.get({ threadId, signal })).pipe(
            Effect.as(false),
            Effect.catch((cause) => (isGone(cause) ? Effect.succeed(true) : Effect.fail(cause))),
          );

        const releaseNow = Effect.fnUntraced(function* (thread: Fork) {
          yield* use(inheritUis(thread));
          const held = yield* use((db) =>
            db
              .prepare("SELECT 1 FROM stored_ui_threads WHERE thread_id = ? LIMIT 1")
              .get(thread.id),
          );
          if (held === undefined) return;
          yield* inheritAll({ sourceThreadId: thread.id });
          yield* use(dropUis(thread.id));
        });

        const sweepNow = Effect.gen(function* () {
          if ((yield* use(ownersOf)).length === 0) return;
          yield* share(CATCH_UP, inheritAll({}));
          const owners = yield* use(ownersOf);
          for (let at = 0; at < owners.length; at += LIST_PAGE) {
            const threadIds = owners.slice(at, at + LIST_PAGE);
            const known = new Set(
              (yield* listThreads(sdk, { threadIds })).map((thread) => thread.id),
            );
            for (const id of threadIds)
              if (!known.has(id) && (yield* isDeleted(id))) yield* use(dropUis(id));
          }
        });

        return StoredUis.of({
          save: (threadId, { source, language }) =>
            Effect.flatMap(
              attempt(() => deflate(source)),
              (body) => use(insertUi(threadId, language, body, maxThreadBytes)),
            ),
          read: Effect.fnUntraced(function* (threadId, id) {
            if (!UI_ID.test(id)) return null;
            const row = yield* find(threadId, id);
            if (row === undefined) {
              const kept = yield* pilot(id);
              return kept && { source: kept.source, language: "ui" as const, order: 0 };
            }
            const source = yield* attempt(() => inflate(row.body));
            return { source: source.toString("utf8"), language: row.language, order: row.seq };
          }),
          has: Effect.fnUntraced(function* (threadId, id) {
            if (!UI_ID.test(id)) return false;
            return (yield* find(threadId, id)) !== undefined || (yield* pilot(id)) !== null;
          }),
          // Its source may be a fork that the catch-up hasn't reached yet.
          inherit: (fork) => Effect.andThen(caughtUp, use(inheritUis(fork))),
          release: (thread) => tidying.withPermits(1)(releaseNow(thread)),
          sweep: tidying.withPermits(1)(sweepNow),
        });
      }),
    );

  static readonly layer = StoredUis.layerWith(MAX_THREAD_BYTES);
}
