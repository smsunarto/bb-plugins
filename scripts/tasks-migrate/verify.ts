import { openNotes } from "../../plugins/captain/src/server/notes.ts";
import { maintenanceTables } from "../../plugins/captain/src/server/maintenance.ts";
import { Database } from "bun:sqlite";
import {
  ensureUnnumberedTables,
  MIGRATIONS,
  type Database as PluginDatabase,
} from "../../plugins/captain/src/server/store/migrations.ts";
import { referenceStore } from "../../plugins/captain/src/server/store/references.ts";
import { manifestSchema } from "./schema.ts";

export function initializeCaptain(db: Database) {
  const adapter = db as unknown as PluginDatabase;
  for (const sql of MIGRATIONS) db.exec(sql);
  ensureUnnumberedTables(adapter);
  maintenanceTables(adapter);
  openNotes({ storage: { database: () => adapter } } as Parameters<typeof openNotes>[0]);
  return adapter;
}
export function verifyManifest(input: unknown, raw: string) {
  const manifest = manifestSchema.parse(input);
  const db = new Database(":memory:");
  try {
    return referenceStore(initializeCaptain(db), false).migrateReferences(
      JSON.stringify(manifest),
      raw,
      false,
    );
  } finally {
    db.close();
  }
}
