import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { bound, fresh, initialRevision, target, uuid, V2Fake } from "../../test/tasks-v2-fake.ts";
import { contract, type Input } from "./tasks-v2-contract.ts";
import { recoveryFor, selectTasksClient, type TasksClientV2 } from "./tasks-v2.ts";

let fake: V2Fake;
let host: ReturnType<V2Fake["host"]>;
let client: TasksClientV2;
beforeEach(() => {
  fake = new V2Fake();
  host = fake.host();
  client = selectTasksClient(host.bb, "v2");
});
afterEach(async () => {
  vi.useRealTimers();
  await host.harness.lifecycle.dispose();
});

const parse = <K extends keyof typeof contract>(k: K, raw: unknown) =>
  contract[k].input.parse(raw) as Input<K>;
const unwrapErr = <T extends { ok: boolean }>(res: T): Extract<T, { ok: false }> => {
  if (res.ok) throw new Error("expected error");
  return res as Extract<T, { ok: false }>;
};
const match = async (p: Promise<unknown>, shape: object) => expect(await p).toMatchObject(shape);

const get = parse("getTask", fresh);
const create = parse("createTask", {
  ...bound,
  id: uuid(30),
  title: "New",
  description: "",
  priority: "none",
  status: "todo",
  mapRevision: initialRevision,
});
const post = parse("createComment", { ...target, id: uuid(31), body: "Hello" });
test("lost replies reconcile by UUID without replay", async () => {
  fake.loseReply = true;
  for (const write of [() => client.createTask(create), () => client.createComment(post)]) {
    client.invalidate();
    expect(recoveryFor(unwrapErr(await write()).error)).toBe("reconcile");
  }
  await match(client.getTask({ ...get, taskId: create.id }), { task: { id: create.id } });
  await match(client.getComment({ ...get, commentId: post.id }), { comment: { id: post.id } });
  expect(fake.calls.filter((m) => m.startsWith("v2Create"))).toHaveLength(2);
});
