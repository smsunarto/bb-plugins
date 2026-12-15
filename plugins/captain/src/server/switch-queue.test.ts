import { expect, test } from "vitest";
import { queuedRow } from "../../test/test-host.ts";
import { beforeBinding, releasedFor, switchSession } from "../../test/tasks-v2-fake.ts";

const msg = (key: string) => queuedRow(key, "Review this", { kind: "plugin" });

async function pendingReplacement(keys: string[]) {
  const options = { queueSendDown: true };
  const s = await switchSession(options);
  s.host.queued.delete(s.id);
  await s.move();
  const next = s.store.pendingDelivery(s.id)!.successor;
  s.host.queued.delete(next);
  options.queueSendDown = false;
  s.lostAck(next, keys);
  await s.moveErr("lost ack");
  return { ...s, next };
}

test("source message at reparent", async () => {
  const { host, id, store, registry, moveOk, addMember } = await switchSession();
  addMember("thr_auto", { parentNotifications: "auto" });
  host.harness.sdk.stub(
    "threads.update",
    async (patch: {
      threadId: string;
      parentThreadId?: string;
      parentNotifications?: "auto" | "off" | "stuck";
    }) => {
      host.updateThread(patch.threadId, patch);
      if (patch.parentThreadId) {
        expect(store.holdsDispatch(id)).toBe(true);
        host.queued.set(id, [
          Object.assign(msg("qm_real"), {
            sendAt: host.now() + 60000,
            senderThreadId: patch.threadId,
          }),
        ]);
      }
      return host.threads.get(patch.threadId) as never;
    },
  );
  await moveOk();
  const next = registry.byName("Plugins")!.threadId;
  expect(host.queued.get(id)).toEqual([]);
  expect(host.queued.get(next)).toMatchObject([
    { text: "Review this", senderThreadId: "thr_auto", sendAt: host.now() + 60000 },
  ]);
  expect(releasedFor(host, next)).toHaveLength(1);
  expect(store.holdsDispatch(id)).toBe(false);
});

test("rollback must not strand a user message", async () => {
  const { host, id, store, abort, failArchive } = await switchSession();
  const { res, next } = await failArchive();
  expect(res.exitCode).toBe(1);
  host.updateThread(next, { status: "pending" });
  const row = msg("qm_real");
  host.queued.get(next)!.push(
    row,
    Object.assign(queuedRow("qm_assign", "Assigned", { kind: "time" }), {
      systemNotice: { kind: "ownership-assigned" },
    }),
  );
  expect((await abort()).exitCode).toBe(0);
  expect(host.threads.get(next)?.archivedAt).toBeTruthy();
  expect(host.queued.get(next)).toEqual([]);
  expect(host.queued.get(id)).toMatchObject([{ text: row.text }]);
  expect(store.holdsDispatch(id)).toBe(false);
});

test("lost replacement acknowledgement recovers on retry", async () => {
  await (await pendingReplacement(["qm_replacement"])).moveOk();
});

test("pre-bind replacement recovers a lost acknowledgement without a second enqueue", async () => {
  const { host, id, store, move, moveOk, moveErr, lostAck } = await switchSession();
  host.sdkFailing.add("projects.get");
  await move();
  const next = store.modelMove(id)!.successor;
  host.sdkFailing.clear();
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

test.each(["claimed", "retry", "active"])(
  "abort refuses %s work on the successor",
  async (kind) => {
    const { host, id, store, abort, failArchive } = await switchSession();
    const { next } = await failArchive();
    if (kind === "active") host.updateThread(next, { status: "active" });
    else
      host.queued
        .get(next)!
        .push(
          Object.assign(
            msg("qm_real"),
            kind === "claimed" ? { state: "claimed" } : { payload: { kind: "retry" } },
          ),
        );
    expect((await abort()).exitCode).toBe(1);
    expect(host.threads.get(next)?.archivedAt).toBeNull();
    expect(store.modelMove(id)).not.toBeNull();
  },
);

test("a lost forward acknowledgement preserves an earlier identical message", async () => {
  const { host, id, moveOk, moveErr, failArchive } = await switchSession();
  const { next } = await failArchive();
  host.archiveFails.clear();
  host.queued.set(id, [msg("qm_src")]);
  host.queued.get(next)!.push(msg("qm_before"));
  host.harness.sdk.stub("threads.send", async () => {
    host.queued.get(next)!.push(msg("qm_copy"));
    throw new Error("lost ack");
  });
  await moveErr("lost ack");
  await moveOk();
  expect(host.queued.get(next)).toEqual([msg("qm_before"), msg("qm_copy")]);
  expect(host.queued.get(id)).toEqual([]);
});

test("multiple replacement candidates stay held for reconciliation", async () => {
  const { host, store, moveErr, next } = await pendingReplacement(["qm_a", "qm_b"]);
  await moveErr("Multiple matching continuations");
  expect(store.holdsDispatch(next)).toBe(true);
  expect(host.queued.get(next)).toHaveLength(2);
});

test("quiet preflight names simultaneous thread and queue conditions", async () => {
  const { host, id, move } = await switchSession();
  host.updateThread(id, { status: "active", activeBackgroundAgentCount: 2, queuedMessageCount: 3 });
  const result = await move();
  for (const condition of ["status=active", "activeBackgroundAgentCount=2", "queuedMessageCount=3"])
    expect(result.stderr).toContain(condition);
});

test.each(["claimed", "retry", "held"])("pre-bind retry checks %s source rows", async (kind) => {
  const { host, id, move, registry, store } = await beforeBinding();
  const row = msg("qm_review");
  if (kind === "claimed") Object.assign(row, { state: "claimed" });
  if (kind === "retry") Object.assign(row, { payload: { kind: "retry" } });
  host.queued.set(id, [row]);
  const dry = await move(id, "--dry-run", "--json");
  const live = await move();
  expect(JSON.parse(dry.stdout!).results[0].blockers).toHaveLength(kind === "held" ? 0 : 1);
  if (kind === "held") {
    expect(live.exitCode, live.stderr).toBe(0);
    expect(registry.byName("Plugins")?.threadId).not.toBe(id);
    return;
  }
  expect(live.exitCode).toBe(1);
  expect(live.stderr).toContain("qm_review");
  expect(live.stderr).toContain(kind);
  expect(live.stderr).toContain("--abort");
  expect(store.modelMove(id)?.message).toBeNull();
  expect(host.queued.get(id)).toEqual([row]);
  expect(registry.byName("Plugins")?.threadId).toBe(id);
});
