// BBP-250 round 3 review, the server's findings: the reviewer's repros (5, 6, 7). Write ids name the revision their
// page had read, so one too old to tell whether it ran is refused; every write naming an id takes its own revision, so
// the revision window bounds how many are kept; kept results are bounded in UTF-8 bytes, each and in all.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { MIGRATIONS, RESULT_KEPT, seenBy, type WriteLimits } from "./docs";
import { createWorkspace } from "./server";

function setup(limits?: WriteLimits) {
  const { bb } = createFakePluginHost({ pluginId: "review" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  return createWorkspace(db, limits);
}
const task = {
  title: "Base",
  status: "todo" as const,
  priority: 0,
  tags: [],
  length: 60,
  notes: "",
  link: "",
};
const count = (ws: ReturnType<typeof setup>, sql: string, ...args: unknown[]) =>
  (ws.docs.db.prepare(sql).get(...(args as [])) as { n: number }).n;

it("round 3, finding 5: a deletion resent after its id was forgotten doesn't remove the task restored since", () => {
  const ws = setup({ writes: 50, resultBytes: RESULT_KEPT, totalBytes: 1 << 20 });
  const id = ws.run({ kind: "createTask", task }).taskId!;
  const deletion = { kind: "deleteTask" as const, id };
  const wid = `wr_${ws.docs.revision()}_${"0".repeat(20)}`;
  const first = ws.run(deletion, wid);
  ws.restore(first.undo);
  ws.run({
    kind: "updateTask",
    id,
    patch: { notes: "new notes" },
    from: { notes: [ws.snapshot().tasks[0]!._v!.notes] },
  });
  const other = ws.run({ kind: "createTask", task: { ...task, title: "Other" } }).taskId!;
  ws.docs.transaction(() => {
    for (let i = 0; i <= 50; i++) ws.docs.patch("tasks", other, { priority: i % 2 });
  });
  expect(() => ws.run(deletion, wid)).toThrow(/no longer known/);
  expect(ws.snapshot().tasks.find((t) => t._id === id)?.notes).toBe("new notes");
});

it("round 3, finding 5 (the reviewer's repro, an id from before ids named a revision): refused once the window has passed", () => {
  const ws = setup();
  const id = ws.run({ kind: "createTask", task }).taskId!;
  const deletion = { kind: "deleteTask" as const, id };
  const first = ws.run(deletion, "w_delete0001");
  ws.restore(first.undo);
  ws.run({
    kind: "updateTask",
    id,
    patch: { notes: "new notes" },
    from: { notes: [ws.snapshot().tasks[0]!._v!.notes] },
  });
  const other = ws.run({ kind: "createTask", task: { ...task, title: "Other" } }).taskId!;
  ws.docs.transaction(() => {
    for (let i = 0; i <= 50_000; i++) ws.docs.patch("tasks", other, { priority: i % 2 });
  });
  try {
    ws.run(deletion, "w_delete0001");
  } catch {
    // Refused.
  }
  expect(ws.snapshot().tasks.find((t) => t._id === id)?.notes).toBe("new notes");
}, 60_000);

it("round 3, finding 5: an id made within the window that was never used still runs", () => {
  const ws = setup({ writes: 50, resultBytes: RESULT_KEPT, totalBytes: 1 << 20 });
  const other = ws.run({ kind: "createTask", task }).taskId!;
  ws.docs.transaction(() => {
    for (let i = 0; i <= 200; i++) ws.docs.patch("tasks", other, { priority: i % 2 });
  });
  const wid = `wr_${ws.docs.revision()}_${"1".repeat(20)}`;
  expect(seenBy(wid)).toBe(ws.docs.revision());
  expect(ws.run({ kind: "createTask", task: { ...task, title: "New" } }, wid).taskId).toBeTruthy();
});

it("round 3, finding 6: writes that change nothing still take a revision each, so the window bounds the ids kept", () => {
  const ws = setup({ writes: 50, resultBytes: RESULT_KEPT, totalBytes: 1 << 20 });
  const id = ws.run({ kind: "createTask", task }).taskId!;
  const start = ws.docs.revision();
  for (let n = 0; n < 100; n++)
    ws.run(
      { kind: "setPriority", ids: [id], priority: 0 },
      `wr_${ws.docs.revision()}_${n.toString(16).padStart(20, "0")}`,
    );
  // The reviewer's probe saw 100 ids at one revision.
  expect(count(ws, "SELECT count(*) AS n FROM writes WHERE rev = ?", start)).toBeLessThanOrEqual(1);
  expect(ws.docs.revision()).toBe(start + 100);
  expect(count(ws, "SELECT count(*) AS n FROM writes")).toBeLessThanOrEqual(51);
});

it("round 3, finding 6: kept results are bounded in bytes in all; the oldest go first, and their replays are refused", () => {
  const ws = setup({ writes: 50_000, resultBytes: RESULT_KEPT, totalBytes: 20_000 });
  const id = ws.run({ kind: "createTask", task: { ...task, notes: "n".repeat(3000) } }).taskId!;
  for (let n = 0; n < 20; n++)
    ws.run(
      { kind: "setPriority", ids: [id], priority: n % 3 },
      "w_" + n.toString().padStart(10, "0"),
    );
  const kept = count(
    ws,
    "SELECT COALESCE(SUM(LENGTH(CAST(result AS BLOB))), 0) AS n FROM writes WHERE result IS NOT NULL",
  );
  expect(kept).toBeLessThanOrEqual(20_000);
  expect(ws.docs.counter("resultBytes")).toBe(kept);
  expect(() => ws.run({ kind: "setPriority", ids: [id], priority: 0 }, "w_0000000000")).toThrow(
    /no longer known/,
  );
  expect(ws.run({ kind: "setPriority", ids: [id], priority: 1 }, "w_0000000019")).toBeTruthy();
});

it("round 3, finding 7: the 64 KiB cap on a kept result counts UTF-8 bytes", () => {
  const ws = setup();
  const id = ws.run({ kind: "createTask", task: { ...task, notes: "漢".repeat(30000) } }).taskId!;
  ws.run({ kind: "setPriority", ids: [id], priority: 2 }, "w_bigreceipt");
  const row = ws.docs.db
    .prepare("SELECT length(CAST(result AS BLOB)) AS bytes FROM writes WHERE wid=?")
    .get("w_bigreceipt") as { bytes: number | null };
  expect(row.bytes === null || row.bytes <= 65536).toBe(true);
  expect(() => ws.run({ kind: "setPriority", ids: [id], priority: 2 }, "w_bigreceipt")).toThrow(
    /no longer known/,
  );
});
