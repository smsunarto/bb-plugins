// The plugin's own SQLite database. Everything in it shares one ordered list
// of migrations, since bb records them by index. better-sqlite3 is synchronous,
// so one `use` is one uninterruptible step: a transaction never stops halfway.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Sqlite from "better-sqlite3";
import { Context, Effect, Layer } from "effect";
import { Bb, CallFailed } from "./bb";
import { MIGRATIONS } from "./migrations";

/** Opens the database, migrated once per handle: bb hands out a new one after a close. */
export function openDatabase(bb: Pick<BbPluginApi, "storage">): () => Sqlite.Database {
  let migrated: Sqlite.Database | null = null;
  return () => {
    const db = bb.storage.database();
    if (db !== migrated) {
      bb.storage.migrate(db, [...MIGRATIONS]);
      migrated = db;
    }
    return db;
  };
}

export class Database extends Context.Service<
  Database,
  {
    /** The open, migrated handle. Opened on first use, so a plugin that stores nothing makes no file. */
    readonly open: () => Sqlite.Database;
    readonly use: <A>(work: (db: Sqlite.Database) => A) => Effect.Effect<A, CallFailed>;
  }
>()("genui/server/Database") {
  static readonly over = (open: () => Sqlite.Database) =>
    Database.of({
      open,
      use: (work) => Effect.try({ try: () => work(open()), catch: CallFailed.from }),
    });

  static readonly layer = Layer.effect(
    Database,
    Effect.map(Bb, (bb) => Database.over(openDatabase(bb))),
  );
}
