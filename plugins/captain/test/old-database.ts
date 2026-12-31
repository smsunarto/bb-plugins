import { readFileSync } from "node:fs";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { onTestFinished } from "vite-plus/test";
import type { Database } from "../src/server/store/sql.ts";

/**
 * Databases other builds left. `before-captain-ids` is the empty schema of the last build that keyed
 * a Captain's rows by its thread. `linear` and `local-tasks` have rows, from the last build with
 * local Tasks (b9eb54e457): one had moved to Linear and worked there, the other never moved.
 */
export function loadOldDatabase(
  db: Database,
  name: "before-captain-ids" | "linear" | "local-tasks",
): void {
  // Rows name tables the file makes further down.
  db.pragma("foreign_keys = OFF");
  db.exec(readFileSync(new URL(`./fixtures/${name}.sql`, import.meta.url), "utf8"));
  db.pragma("foreign_keys = ON");
}

/** A bb with one of them in it, and none of this version's code run yet. */
export function oldDatabase(name: Parameters<typeof loadOldDatabase>[1] | null) {
  const { bb, harness } = createFakePluginHost({ pluginId: "captain" });
  onTestFinished(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  if (name !== null) loadOldDatabase(db, name);
  return { bb, db };
}

/** Every row of every table, so nothing can go missing unseen. */
export function dumpRows(db: Database): Record<string, Record<string, unknown>[]> {
  const tables = db
    .prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY 1")
    .all();
  return Object.fromEntries(
    tables.map(({ name }) => [
      name,
      db.prepare<[], Record<string, unknown>>(`SELECT * FROM "${name}" ORDER BY rowid`).all(),
    ]),
  );
}
