import { expect, test } from "vite-plus/test";
import { beforeBinding, releasedFor } from "../../test/tasks-v2-fake.ts";

test("pre-bind replacement recovers a lost acknowledgement without a second enqueue", async () => {
  const { host, next, moveOk, moveErr, lostAck } = await beforeBinding();
  host.queued.delete(next);
  lostAck(next, ["qm_replaced"]);
  await moveErr("lost ack");
  await moveOk();
  expect(releasedFor(host, next)).toHaveLength(1);
});
