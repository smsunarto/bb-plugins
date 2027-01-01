import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { fixture, turn, type Fixture } from "./cloud-fixture.ts";
import { who } from "./devin-service.ts";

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
test("a ten-second Settle survives restart and Undo from another client restores only affected rows", async () => {
  const { root, child, old, other } = await tree();
  const before = Date.now();
  const op = await f.sync.archives.settle(root);
  expect(op.notice).toContain("2 children");
  expect(op.deadline).toBeGreaterThanOrEqual(before + 10000);
  expect(f.get(root.threadId).archived).toBe(true);
  expect(f.get(child.threadId).archived).toBe(true);
  expect(f.get(other.threadId).archived).toBe(false);
  await expect(f.sync.send(turn(root))).rejects.toThrow();
  expect((await f.sync.archives.settle(child)).operationId).toBe(op.operationId);
  await f.restart();
  expect(f.sync.archives.notices()[0]).toMatchObject(op);
  await f.sync.archives.undo(op.operationId);
  expect(f.get(root.threadId).archived).toBe(false);
  expect(f.get(child.threadId).archived).toBe(false);
  expect(f.get(old.threadId).archived).toBe(true);
  expect(f.sync.archives.notices()).toHaveLength(0);
  await f.expire();
  expect(f.service.writes).toHaveLength(0);
  expect(f.service.count("session/cancel")).toBe(0);
  expect(f.service.count("session/close")).toBe(0);
});
test("overlapping selections send one archive for the parent and later reopen leaves all children asleep", async () => {
  const { root, child, other } = await tree();
  const { service, sync } = f;
  await sync.archives.settle(child);
  const op = await sync.archives.settle(root);
  await f.expire();
  expect(service.writes).toEqual([
    "POST /v3/organizations/" + who.org + "/sessions/" + root.providerThreadId + "/archive",
  ]);
  expect(service.count("session/cancel")).toBe(0);
  expect(f.get(other.threadId).archived).toBe(false);
  expect(sync.archives.notices()).toHaveLength(0);
  expect(() => sync.archives.undo(op.operationId)).toThrow();
  await sync.archives.reopen(root);
  expect(f.get(root.threadId).archived).toBe(false);
  expect(f.get(child.threadId).archived).toBe(true);
  expect(service.writes).toHaveLength(2);
  expect(service.count("session/prompt")).toBe(0);
});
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
test("a different descendant or newer run requires confirmation before a write, and denied archive rolls back", async () => {
  const { root, child } = await tree();
  const { service, sync } = f;
  await sync.archives.settle(root);
  service.children.set(root.providerThreadId, [child.providerThreadId, service.add("late").id]);
  await f.expire();
  expect(service.writes).toHaveLength(0);
  expect(sync.archives.notices()[0]?.phase).toBe("conflict");
  expect(f.get(root.threadId).archived).toBe(false);
  await sync.archives.settle(root);
  service.change(root.providerThreadId, { lastTurn: "new" });
  await f.expire();
  expect(service.writes).toHaveLength(0);
  expect(sync.archives.notices()[0]?.phase).toBe("conflict");
  await sync.archives.settle(root);
  service.errors.set("POST /v3/organizations/org-test/sessions/devin-root/archive", 403);
  await f.expire();
  expect(service.writes).toHaveLength(1);
  expect(sync.archives.notices()[0]?.phase).toBe("failed");
  expect(f.get(root.threadId).archived).toBe(false);
  expect(f.get(child.threadId).archived).toBe(false);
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

test("an archive can precede sleep by several checks. Never repeat the write or report a failure while the VM is sleeping", async () => {
  const { root } = await tree();
  const { service, sync } = f;
  service.sleepPending = true;
  await sync.archives.settle(root);
  await f.expire();
  for (let n = 0; n < 4; n++) {
    await f.expire();
    expect(sync.archives.notices()[0]?.phase).toBe("uncertain");
    expect(service.writes.length).toBe(1);
  }
  service.change(root.providerThreadId, { lifecycle: "suspended" });
  await f.expire();
  expect(sync.archives.notices()).toEqual([]);
  expect(f.get(root.threadId).archived).toBe(true);
  expect(service.writes.length).toBe(1);
});

test("the directory can omit sleeping children from the active count while REST still reports their IDs", async () => {
  const { root, old } = await tree();
  const { service, sync } = f;
  service.change(root.providerThreadId, { childCount: 1 });
  await sync.sync(true);
  const receipt = await sync.archives.settle(root);
  expect(receipt.notice).toContain("2 children");
  service.change(old.providerThreadId, { lifecycle: "running", archived: false });
  await f.expire();
  expect(service.writes).toHaveLength(0);
  expect(sync.archives.notices()[0]?.phase).toBe("conflict");
});

test("a resuming VM during Undo blocks an archive even before the next turn is complete", async () => {
  const { service, sync } = f;
  const job = service.add("wake", { lifecycle: "suspended" });
  await sync.start();
  await sync.archives.settle(f.ref(job.id));
  service.change(job.id, { lifecycle: "resuming" });
  await f.expire();
  expect(service.writes).toHaveLength(0);
  expect(sync.archives.notices()[0]?.phase).toBe("conflict");
  expect(f.current(job.id).archived).toBe(false);
});

test("settling an answer before the directory refresh uses that completed turn as the baseline", async () => {
  const { service, sync } = f;
  const job = service.add("just-finished");
  await sync.start();
  const ref = f.ref(job.id);
  service.change(job.id, { state: "finished", lastTurn: "finished-before-click" });
  await sync.archives.settle(ref);
  await f.expire();
  expect(service.writes.length).toBe(1);
  expect(sync.archives.notices()).toEqual([]);
});
