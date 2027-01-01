import { expect, test } from "vite-plus/test";
import { queuedRow } from "../../test/test-host.ts";
import { beforeBinding, releasedFor, switchSession } from "../../test/tasks-v2-fake.ts";

const msg = (key: string) => queuedRow(key, "Review this", { kind: "plugin" });

test("pre-bind replacement recovers a lost acknowledgement without a second enqueue", async () => {
  const { host, next, moveOk, moveErr, lostAck } = await beforeBinding();
  host.queued.delete(next);
  lostAck(next, ["qm_replaced"]);
  await moveErr("lost ack");
  await moveOk();
  expect(releasedFor(host, next)).toHaveLength(1);
});

test.each(["resume", "abort"])("a failed delete leaves one copy after %s", async (direction) => {
  const { host, id, move, moveErr, abort, failArchive } = await switchSession();
  const { next } = await failArchive();
  host.archiveFails.clear();
  host.queued.set(id, [msg("qm_incoming")]);
  let fail = true;
  host.harness.sdk.stub(
    "threads.queuedMessages.delete",
    async ({ threadId, queuedMessageId }: { threadId: string; queuedMessageId: string }) => {
      if (fail) throw new Error("delete unavailable");
      host.queued.set(
        threadId,
        host.queued.get(threadId)!.filter((r) => r.id !== queuedMessageId),
      );
      return { ok: true } as never;
    },
  );
  await moveErr("delete unavailable");
  fail = false;
  const result = await (direction === "resume" ? move() : abort());
  expect(result.exitCode, result.stderr).toBe(0);
  expect(host.queued.get(direction === "resume" ? next : id)).toMatchObject([
    { text: "Review this" },
  ]);
  expect(host.queued.get(direction === "resume" ? id : next)).toEqual([]);
});

test("quiet preflight names simultaneous thread and queue conditions", async () => {
  const { host, id, move } = await switchSession();
  host.updateThread(id, { status: "active", activeBackgroundAgentCount: 2, queuedMessageCount: 3 });
  const result = await move();
  for (const condition of ["status=active", "activeBackgroundAgentCount=2", "queuedMessageCount=3"])
    expect(result.stderr).toContain(condition);
});
