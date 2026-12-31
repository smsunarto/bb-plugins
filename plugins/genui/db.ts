// The plugin's own SQLite database. Everything in it shares one ordered list
// of migrations, since bb records them by index.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { STORED_UI_MIGRATION } from "./project/stored-ui";
import { USAGE_MIGRATION } from "./project/usage";
import { CACHE_MIGRATIONS } from "./web/cache";

/** Append-only: an applied entry is never edited or moved. */
const MIGRATIONS = [...CACHE_MIGRATIONS, STORED_UI_MIGRATION, USAGE_MIGRATION];

export type OpenDatabase = () => Database.Database;

/** Opens the database, migrated once per handle: bb hands out a new one after a close. */
export function createDatabase(bb: BbPluginApi): OpenDatabase {
  let migrated: Database.Database | null = null;
  return () => {
    const db = bb.storage.database();
    if (db !== migrated) {
      bb.storage.migrate(db, [...MIGRATIONS]);
      migrated = db;
    }
    return db;
  };
}
