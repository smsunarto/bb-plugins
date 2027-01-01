import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { fixture, type Fixture } from "./cloud-fixture.ts";

let f: Fixture;
beforeEach(async () => {
  f = await fixture();
});
afterEach(async () => {
  await f.close();
});
async function tree() {
  const { service } = f;
  const root = service.add("root", { state: "working", childCount: 2 });
  const child = service.add("child", { state: "working" });
  const old = service.add("old", { archived: true, lifecycle: "suspended" });
  const other = service.add("other");
  service.children.set(root.id, [child.id, old.id]);
  await f.sync.start();
  return {
    root: f.ref(root.id),
    child: f.ref(child.id),
    old: f.ref(old.id),
    other: f.ref(other.id),
  };
}
test("an independently archived root invalidates pending Undo and never calls archive back", async () => {
  const { root } = await tree();
  const op = await f.sync.archives.settle(root);
  f.service.archive(root.providerThreadId);
  await f.sync.sync(true);
  expect(() => f.sync.archives.undo(op.operationId)).toThrow();
  await f.expire();
  expect(f.get(root.threadId).archived).toBe(true);
  expect(f.service.writes).toHaveLength(0);
  f.service.archive(root.providerThreadId, false);
  await f.sync.sync(true);
  expect(f.get(root.threadId).archived).toBe(false);
  expect(f.ref(root.providerThreadId)).toEqual(root);
});
test("an uncertain archive is read back after restart, never retried automatically", async () => {
  const { root } = await tree();
  const { service, sync } = f;
  service.loseArchive = true;
  await sync.archives.settle(root);
  await f.expire();
  expect(sync.archives.notices()[0]?.phase).toBe("uncertain");
  await f.restart();
  await f.expire();
  expect(f.sync.archives.notices()).toHaveLength(0);
  expect(f.get(root.threadId).archived).toBe(true);
  expect(service.writes).toHaveLength(1);
});
