// BBP-250 round 5 review, the server's finding (5): ids stamped by the version-7 and version-8 writers
// (`w_<rev>s<random>`) can't be first used after the upgrade, however far ahead of the store they were stamped, since
// migration 8 forgot their receipts; their replays where a receipt is kept are still answered.
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { MIGRATIONS } from "./docs";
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
const stamped = (n: number) => "w_" + n + "s" + "0a".repeat(10);

for (const ahead of [0, 20, 60_000])
  it(`round 5, finding 5: an id the version-7 writer accepted, stamped ${ahead} ahead, is refused after migration 8`, () => {
    // The reviewer's repro, with the version-7 writer's receipt as migration 8 found it.
    const { bb } = createFakePluginHost({ pluginId: "review" });
    const db = bb.storage.database();
    bb.storage.migrate(db, MIGRATIONS.slice(0, 8));
    const old = createWorkspace(db);
    const id = old.run({ kind: "createTask", task }).taskId!;
    const previous = stamped(old.docs.revision() + ahead);
    db.prepare("INSERT INTO writes (wid, rev, result) VALUES (?, ?, NULL)").run(
      previous,
      old.docs.revision(),
    );
    bb.storage.migrate(db, MIGRATIONS);
    const current = createWorkspace(db);
    expect(current.docs.replayOf(previous)).toBeNull();
    expect(() => current.run({ kind: "setPriority", ids: [id], priority: 2 }, previous)).toThrow(
      /no longer known/,
    );
    const fresh = `wr_${current.docs.revision()}_${"0a".repeat(10)}`;
    const receipt = current.run({ kind: "setPriority", ids: [id], priority: 2 }, fresh);
    expect(current.run({ kind: "setPriority", ids: [id], priority: 2 }, fresh)).toEqual(receipt);
  });

it("round 5, finding 2: a refusal for the write id alone says so", () => {
  const { bb } = createFakePluginHost({ pluginId: "review" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const ws = createWorkspace(db);
  const id = ws.run({ kind: "createTask", task }).taskId!;
  let issues: unknown;
  try {
    ws.run({ kind: "setPriority", ids: [id], priority: 2 }, stamped(1));
  } catch (e) {
    issues = (e as { issues?: unknown }).issues;
  }
  expect(issues).toEqual([{ message: "too-old", path: ["wid"] }]);
});
