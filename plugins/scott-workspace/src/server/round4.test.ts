// BBP-250 round 4 review, the server's findings (7, 8, 9). A write id naming a read the store hasn't reached is
// refused; migration 8 forgets every receipt kept before results were bounded and replies named only written fields,
// moving the revision past the window first, so each of their replays is refused rather than run or answered.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { MIGRATIONS, RESULT_KEPT, RESULTS_KEPT_BYTES, WRITES_KEPT } from "./docs";
import { createWorkspace } from "./server";

const task = {
  title: "Base",
  status: "todo" as const,
  priority: 0,
  tags: [],
  length: 60,
  notes: "",
  link: "",
};

it("round 4, finding 7: refuses a write id whose read revision is ahead of a restored store", () => {
  // The reviewer's repro.
  const { bb } = createFakePluginHost({ pluginId: "workspace-review" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  const readBeforeRollback = ws.docs.revision() + WRITES_KEPT + 10;
  const id = "wr_" + readBeforeRollback + "_" + "ab".repeat(10);
  expect(() => ws.batch([], id)).toThrow();
  expect(ws.docs.db.prepare("SELECT count(*) AS n FROM writes").get()).toEqual({ n: 0 });
});

/** A store at migration 7 (e31d98b9a's schema plus 7), holding receipts as the version-6 writer left them. */
function v6Store() {
  const { bb } = createFakePluginHost({ pluginId: "review" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS.slice(0, 7));
  const ws = createWorkspace(db);
  return { bb, db, ws };
}

it("round 4, finding 8: migrating forgets oversized and unbounded historical receipts, and refuses their replays", () => {
  const { bb, db } = v6Store();
  // As the version-6 writer left them: 160 results each larger than 64 KiB in UTF-8 (14 MB in all), and 60,000 ids at
  // one revision.
  const big = JSON.stringify({ undo: [{ notes: "漢".repeat(30000) }], revision: 5 });
  const insert = db.prepare("INSERT INTO writes (wid, rev, result) VALUES (?, ?, ?)");
  db.transaction(() => {
    for (let i = 0; i < 160; i++) insert.run("w_" + i.toString().padStart(20, "0"), 5, big);
    for (let i = 0; i < 60_000; i++) insert.run("w_x" + i.toString().padStart(19, "0"), 5, null);
  })();
  db.prepare(
    "INSERT INTO counters (name, value) VALUES ('revision', 5) ON CONFLICT (name) DO UPDATE SET value = 5",
  ).run();
  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  const sizes = db
    .prepare(
      "SELECT count(*) AS rows, COALESCE(SUM(LENGTH(CAST(result AS BLOB))), 0) AS total, COALESCE(MAX(LENGTH(CAST(result AS BLOB))), 0) AS largest FROM writes",
    )
    .get() as { rows: number; total: number; largest: number };
  expect(sizes.total).toBeLessThanOrEqual(RESULTS_KEPT_BYTES);
  expect(sizes.largest).toBeLessThanOrEqual(RESULT_KEPT);
  expect(sizes.rows).toBeLessThanOrEqual(WRITES_KEPT);
  expect(ws.docs.counter("resultBytes")).toBe(sizes.total);
  const id = ws.run({ kind: "createTask", task }).taskId!;
  expect(() =>
    ws.run({ kind: "setPriority", ids: [id], priority: 1 }, "w_00000000000000000001"),
  ).toThrow(/no longer known/);
});

it("round 4, finding 9: a historical save's replay is refused rather than answered with fields it didn't write", () => {
  const { bb, db, ws: old } = v6Store();
  const id = old.run({ kind: "createTask", task }).taskId!;
  old.run({
    kind: "updateTask",
    id,
    patch: { notes: "peer" },
    from: { notes: [old.snapshot().tasks[0]!._v!.notes] },
  });
  const op = {
    kind: "updateTask" as const,
    id,
    patch: { title: "Saved" },
    from: { title: [old.snapshot().tasks[0]!._v!.title] },
  };
  const wid = "w_00000000000000000001";
  old.run(op, wid);
  // The version-6 reply named both fields; rewrite the stored result that way.
  const v = old.docs.fieldVersions(id)!;
  db.prepare(
    "UPDATE writes SET result = json_set(result, '$.versions', json(?)) WHERE wid = ?",
  ).run(JSON.stringify({ [id]: { title: v.title, notes: v.notes } }), wid);
  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  let replay: { versions?: Record<string, object> } | undefined;
  try {
    replay = ws.run(op, wid);
  } catch {
    // Refused.
  }
  expect(replay?.versions?.[id] ?? {}).not.toHaveProperty("notes");
  expect(ws.snapshot().tasks[0]!.title).toBe("Saved");
});
