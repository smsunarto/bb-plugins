import { expect, test, vi } from "vite-plus/test";
import { deferred, newCaptain, seedTaskOwner } from "../../test/test-host.ts";
import { uuid, V2Fake, v2Session } from "../../test/tasks-v2-fake.ts";

const create = "create --project BBP --title Native";
const adopt = "dispatch BBP-4 --role Implement --thread thr_side";
const oldFake = () => {
  const v2 = new V2Fake();
  v2.capabilities = v2.capabilities.filter((c) => c !== "delegate-app");
  return v2;
};
async function setup(v2 = new V2Fake()) {
  const session = await v2Session({ v2 });
  const spy = vi.spyOn(v2, "handle");
  const inputs = (method = "v2UpdateTask") =>
    spy.mock.calls.filter(([name]) => name === method).map(([, input]) => input);
  session.host.addThread({ id: "thr_side", status: "idle", title: "Side" });
  return { ...session, inputs };
}

test("offline create keeps the reserved UUID across a capability upgrade", async () => {
  const { host, v2, fail, ok, store, inputs, captainId } = await setup(oldFake());
  v2.fail("v2CreateTask", "offline");
  await fail(create);
  const intent = store.pendingIntents()[0]!;
  expect(intent.payload_json).not.toContain("delegate");
  v2.overrides.clear();
  v2.capabilities.push("delegate-app");
  await host.reload();
  await ok(create);
  expect(inputs("v2CreateTask")).toMatchObject([
    { id: intent.operation_id },
    { id: intent.operation_id, delegate: "app" },
  ]);
  expect(inputs("v2CreateTask")[0]).not.toHaveProperty("delegate");
  expect(v2.tasks).toHaveLength(4);
  expect(v2.tasks.at(-1)).toMatchObject({ id: intent.operation_id, delegate: "app" });
  expect(host.server.store.ownedTaskIds(captainId)).toContain(intent.operation_id);
  expect(host.server.store.pendingIntents()).toHaveLength(0);
});

test.each(["backlog", "todo", "in_progress", "in_review"])(
  "dispatch from %s makes one update",
  async (status) => {
    const { dispatch, v2, inputs } = await setup();
    const row = v2.tasks[0]!;
    row.status = status;
    await dispatch("BBP-3");
    expect(inputs()).toMatchObject([{ taskId: row.id, delegate: "app" }]);
    if (status === "backlog" || status === "todo")
      expect(inputs()[0]).toHaveProperty("status", "in_progress");
    else expect(inputs()[0]).not.toHaveProperty("status");
    expect(row).toMatchObject({
      delegate: "app",
      status: status === "in_review" ? status : "in_progress",
    });
  },
);

test("claim and last release delegate once each, repeated release is inert", async () => {
  const { ok, inputs, v2, store, captainId } = await setup();
  await ok("claim BBP-3");
  expect(v2.tasks[0]?.delegate).toBe("app");
  await ok("release BBP-3");
  await ok("release BBP-3");
  expect(inputs()).toMatchObject([{ delegate: "app" }, { delegate: null }]);
  expect(v2.tasks[0]?.delegate).toBeNull();
  expect(store.ownedTaskIds(captainId)).not.toContain(uuid(3));
});
test("release preserves another live Captain's delegation", async () => {
  const { host, ok, inputs, v2, store, captainId } = await setup();
  const other = await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
  seedTaskOwner(store, other, uuid(3), "BBP-3", { at: 0 });
  await ok("claim BBP-3");
  await ok("release BBP-3");
  expect(store.ownedTaskIds(captainId)).not.toContain(uuid(3));
  expect(store.ownedTaskIds(other)).toContain(uuid(3));
  expect(inputs()).toMatchObject([{ delegate: "app" }]);
  expect(v2.tasks[0]?.delegate).toBe("app");
});

test("existing adoption delegates only after attach, dispatch reclaims only once", async () => {
  const { ok, inputs, v2, host } = await setup();
  await ok(adopt + " --dry-run");
  expect(inputs()).toEqual([]);
  await ok(adopt);
  host.addThread({ id: "thr_other", status: "idle", title: "Other" });
  expect((await ok(adopt.replace("thr_side", "thr_other"))).stdout).toContain("exists");
  expect(inputs()).toMatchObject([{ taskId: uuid(4), delegate: "app" }]);
  await ok("release BBP-4");
  const dispatch = "dispatch BBP-4 --role Implement";
  await ok(dispatch + " --dry-run");
  expect(v2.tasks[1]?.delegate).toBeNull();
  await ok(dispatch);
  await ok(dispatch);
  expect(inputs()).toMatchObject([{ delegate: "app" }, { delegate: null }, { delegate: "app" }]);
});
test("adopting a new issue delegates at creation", async () => {
  const { adopt: menu, inputs, v2 } = await setup();
  expect(await menu("thr_side", { kind: "new", projectKey: "BBP", title: "Side" })).toMatchObject({
    ok: true,
  });
  expect(v2.tasks.at(-1)?.delegate).toBe("app");
  expect(inputs()).toEqual([]);
});

test("older Tasks accepts all flows without delegate writes", async () => {
  const { ok, dispatch, inputs, v2 } = await setup(oldFake());
  v2.tasks[2]!.status = "in_progress";
  await dispatch("BBP-5");
  await ok(create);
  await ok(adopt);
  await dispatch("BBP-3");
  await ok("claim BBP-5");
  await ok("release BBP-5");
  expect(inputs("v2CreateTask")[0]).not.toHaveProperty("delegate");
  expect(inputs()).toMatchObject([{ status: "in_progress" }]);
  expect(inputs()[0]).not.toHaveProperty("delegate");
});
test("lost status reply with partial commit repairs delegation without replaying status", async () => {
  const { dispatch, inputs, v2 } = await setup();
  v2.overrides.set("v2UpdateTask", () => {
    v2.overrides.clear();
    Object.assign(v2.tasks[0]!, { status: "in_progress", stateId: uuid(104) });
    throw new Error("lost reply");
  });
  await dispatch("BBP-3");
  expect(inputs()).toMatchObject([{ status: "in_progress", delegate: "app" }, { delegate: "app" }]);
  expect(inputs()[1]).not.toHaveProperty("status");
  expect(v2.tasks[0]?.delegate).toBe("app");
});
test("delegate-only unknown outcome retries once and warns on persistent failure", async () => {
  const { ok, inputs, v2 } = await setup();
  v2.loseReply = true;
  expect((await ok("claim BBP-3")).stderr).toContain("warning");
  expect(inputs()).toMatchObject([{ delegate: "app" }, { delegate: "app" }]);
  expect(v2.tasks[0]?.delegate).toBe("app");
});
test("verdict and terminal statuses leave delegation alone", async () => {
  const { ok, inputs } = await setup();
  await ok("verdict BBP-3 review skipped --reason docs --head " + "a".repeat(40));
  await ok("task status BBP-3 done");
  await ok("task status BBP-4 canceled");
  expect(inputs()).toMatchObject([
    { status: "in_review" },
    { status: "done" },
    { status: "canceled" },
  ]);
  for (const input of inputs()) expect(input).not.toHaveProperty("delegate");
});

test("moving crew delegates the new issue and leaves the former issue alone", async () => {
  const { host, dispatch, captainId, adopt: menu, inputs, v2 } = await setup();
  const thread = await dispatch("BBP-3");
  const other = await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
  expect(
    await menu(
      thread,
      { kind: "existing", key: "BBP-4" },
      { captainId: other, moveFrom: captainId },
    ),
  ).toMatchObject({ ok: true });
  expect(inputs()).toMatchObject([
    { taskId: uuid(3), delegate: "app" },
    { taskId: uuid(4), delegate: "app" },
  ]);
  expect(v2.tasks[0]?.delegate).toBe("app");
});

test("delegation errors warn without undoing adoption or release", async () => {
  const { ok, store, captainId, v2 } = await setup();
  v2.fail("v2UpdateTask", "offline");
  expect((await ok(adopt)).stderr).toContain("could not delegate");
  expect(store.ownedTaskIds(captainId)).toContain(uuid(4));
  expect((await ok("release BBP-4")).stderr).toContain("could not clear delegation");
  expect(store.ownedTaskIds(captainId)).not.toContain(uuid(4));
});

// Hold just the first update. Later commands must finish while its reply is outstanding.
function holdUpdate(v2: V2Fake, lost = false) {
  const started = deferred();
  const resume = deferred();
  const handle = v2.handle.bind(v2);
  let held = false;
  v2.handle = async (name, input) => {
    if (held || name !== "v2UpdateTask") return handle(name, input);
    held = true;
    if (lost) handle(name, input);
    started.resolve();
    await resume.promise;
    if (lost) throw new Error("lost committed clear");
    return handle(name, input);
  };
  return { started: started.promise, resume: resume.resolve };
}

test.each([false, true])("a second Captain claims during release (lost reply %s)", async (lost) => {
  const { host, v2, ok, store, captainId, inputs } = await setup();
  const other = await newCaptain(host, ["--name", "Other", "--repo", "bb-plugins"]);
  await ok("claim BBP-3");
  const gate = holdUpdate(v2, lost);
  const release = ok("release BBP-3");
  await gate.started;
  await ok("claim BBP-3", other);
  gate.resume();
  await release;
  expect(store.ownsTask(captainId, uuid(3))).toBe(false);
  expect(store.ownsTask(other, uuid(3))).toBe(true);
  expect(v2.tasks[0]?.delegate).toBe("app");
  expect(inputs().filter((i) => (i as { delegate: unknown }).delegate === null)).toHaveLength(1);
});

test.each(["claim", "dispatch"])("last release wins during a delayed %s", async (command) => {
  const { v2, ok, store, captainId, inputs } = await setup();
  const gate = holdUpdate(v2);
  const pending = ok(command === "claim" ? "claim BBP-3" : "dispatch BBP-3 --role Implement");
  await gate.started;
  await ok("release BBP-3");
  expect(v2.tasks[0]?.delegate).toBeNull();
  gate.resume();
  await pending;
  expect(store.ownsTask(captainId, uuid(3))).toBe(false);
  expect(v2.tasks[0]?.delegate).toBeNull();
  expect(inputs().at(-1)).not.toHaveProperty("status");
});
