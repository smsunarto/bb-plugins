import { expect, test, vi } from "vite-plus/test";
import { uuid, V2Fake, v2Session } from "../../test/tasks-v2-fake.ts";

const create = "create --project BBP --title Native";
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

// Hold just the first update. Later commands must finish while its reply is outstanding.
