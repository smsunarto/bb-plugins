// BBP-250 round 6 review, the server's finding (5): a page's write ids (`wr_<rev>_<random>`) are in a form the old
// validator never took, so no id an earlier caller chose, in any form it allowed, is read as naming a revision.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { MIGRATIONS, seenBy } from "./docs";
import { createWorkspace } from "./server";
import { writeId } from "./validators";

const task = {
  title: "Base",
  status: "todo" as const,
  priority: 0,
  tags: [],
  length: 60,
  notes: "",
  link: "",
};
/** validators.ts writeId on main and at every round of this branch that ran on live. */
const OLD_WRITE_ID = /^w_[0-9a-z]{8,32}$/;

function migrated() {
  const { bb } = createFakePluginHost({ pluginId: "review" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  // As on every database migration 8 moved on: the revision past the window ids are kept for.
  ws.docs.transaction(() => ws.docs.setCounter("revision", ws.docs.revision() + 50_001));
  return { ws, id: ws.run({ kind: "createTask", task }).taskId! };
}

it("round 6, finding 5: an id in a form the old validator took names no revision, so its first use is refused", () => {
  // The reviewer's case: an external caller's id in the old form, which reads as the round-5 form, without a receipt.
  const { ws, id } = migrated();
  const external = `w_${ws.docs.revision()}x${"ab".repeat(10)}`;
  expect(OLD_WRITE_ID.test(external)).toBe(true);
  expect(seenBy(external)).toBeNull();
  expect(ws.docs.replayOf(external)).toBeNull();
  expect(() => ws.run({ kind: "setPriority", ids: [id], priority: 2 }, external)).toThrow(
    /no longer known/,
  );
});

it("round 6, finding 5: the new form is one the old validator refused, and it's taken and replayed", () => {
  const { ws, id } = migrated();
  const wid = `wr_${ws.docs.revision()}_${"ab".repeat(10)}`;
  expect(OLD_WRITE_ID.test(wid)).toBe(false);
  expect(writeId.safeParse(wid).success).toBe(true);
  expect(seenBy(wid)).toBe(ws.docs.revision());
  const first = ws.run({ kind: "setPriority", ids: [id], priority: 2 }, wid);
  expect(ws.run({ kind: "setPriority", ids: [id], priority: 2 }, wid)).toEqual(first);
  // Pages loaded before this server still send the old form, which stays valid input.
  expect(writeId.safeParse(`w_${"0".repeat(8)}`).success).toBe(true);
});
