import { test, expect } from "vitest";
import { captainHost, newCaptain, queuedRow } from "../../test/test-host.ts";

const args = [
  "switch-model",
  "--provider",
  "codex",
  "--model",
  "gpt-6.3-astra",
  "--reasoning",
  "medium",
  "--captain",
];
test("source message at reparent", async () => {
  const host = await captainHost();
  const id = await newCaptain(host);
  host.addThread({
    id: "thr_auto",
    parentThreadId: id,
    status: "idle",
    parentNotifications: "auto",
  });
  host.harness.sdk.stub(
    "threads.update",
    async (
      patch: Pick<
        Parameters<typeof host.bb.sdk.threads.update>[0],
        "threadId" | "parentThreadId" | "parentNotifications"
      >,
    ) => {
      host.updateThread(patch.threadId, patch);
      if (patch.parentThreadId) {
        expect(host.server.store.holdsDispatch(id)).toBe(true);
        const row = Object.assign(queuedRow("qm_real", "Review this", { kind: "plugin" }), {
          sendAt: host.now() + 60000,
          senderThreadId: patch.threadId,
        });
        host.queued.set(id, [row]);
      }
      return host.threads.get(patch.threadId) as never;
    },
  );
  const result = await host.runCli([...args, id]);
  expect(result.exitCode, result.stderr).toBe(0);
  const next = host.server.registry.byName("Plugins")!.threadId;
  expect(host.queued.get(id)).toEqual([]);
  expect(host.queued.get(next)).toMatchObject([
    { text: "Review this", senderThreadId: "thr_auto", sendAt: host.now() + 60000 },
  ]);
  expect(host.released.filter((row) => row.threadId === next)).toHaveLength(1);
  expect(host.server.store.holdsDispatch(id)).toBe(false);
});
test("rollback must not strand a user message", async () => {
  const host = await captainHost();
  const id = await newCaptain(host);
  host.archiveFails.add(id);
  expect((await host.runCli([...args, id])).exitCode).toBe(1);
  const next = host.server.store.modelMove(id)!.successor;
  host.updateThread(next, { status: "pending" });
  const row = queuedRow("qm_real", "Review this", { kind: "plugin" });
  host.queued.get(next)!.push(
    row,
    Object.assign(queuedRow("qm_assign", "Assigned", { kind: "time" }), {
      systemNotice: { kind: "ownership-assigned" },
    }),
  );
  const abort = await host.runCli(["switch-model", "--captain", id, "--abort"]);
  expect(abort.exitCode).toBe(0);
  expect(host.threads.get(next)?.archivedAt).toBeTruthy();
  expect(host.queued.get(next)).toEqual([]);
  expect(host.queued.get(id)).toMatchObject([{ text: row.text }]);
  expect(host.server.store.holdsDispatch(id)).toBe(false);
});
test("lost replacement acknowledgement recovers on retry", async () => {
  const options = { queueSendDown: true };
  const host = await captainHost(options);
  const id = await newCaptain(host);
  host.queued.delete(id);
  await host.runCli([...args, id]);
  const next = host.server.store.pendingDelivery(id)!.successor;
  host.queued.delete(next);
  options.queueSendDown = false;
  host.harness.sdk.stub("threads.send", async (args: { input: [{ text: string }] }) => {
    host.queued.set(next, [queuedRow("qm_replacement", args.input[0].text, { kind: "time" })]);
    throw new Error("lost ack");
  });
  expect((await host.runCli([...args, id])).stderr).toContain("lost ack");
  const result = await host.runCli([...args, id]);
  expect(result.exitCode, result.stderr).toBe(0);
});

test("pre-bind replacement recovers a lost acknowledgement without a second enqueue", async () => {
  const host = await captainHost();
  const id = await newCaptain(host);
  host.sdkFailing.add("projects.get");
  await host.runCli([...args, id]);
  const next = host.server.store.modelMove(id)!.successor;
  host.sdkFailing.clear();
  host.queued.delete(next);
  host.harness.sdk.stub("threads.send", async (input: { input: [{ text: string }] }) => {
    host.queued.set(next, [queuedRow("qm_replaced", input.input[0].text, { kind: "time" })]);
    throw new Error("lost ack");
  });
  expect((await host.runCli([...args, id])).stderr).toContain("lost ack");
  const result = await host.runCli([...args, id]);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(host.released.filter((row) => row.threadId === next)).toHaveLength(1);
});

test.each(["resume", "abort"])("a failed delete leaves one copy after %s", async (direction) => {
  const host = await captainHost();
  const id = await newCaptain(host);
  host.archiveFails.add(id);
  await host.runCli([...args, id]);
  const next = host.server.store.modelMove(id)!.successor;
  host.archiveFails.clear();
  host.queued.set(id, [queuedRow("qm_incoming", "Review this", { kind: "plugin" })]);
  let fail = true;
  host.harness.sdk.stub(
    "threads.queuedMessages.delete",
    async ({ threadId, queuedMessageId }: { threadId: string; queuedMessageId: string }) => {
      if (fail) throw new Error("delete unavailable");
      host.queued.set(
        threadId,
        host.queued.get(threadId)!.filter((row) => row.id !== queuedMessageId),
      );
      return { ok: true } as never;
    },
  );
  expect((await host.runCli([...args, id])).stderr).toContain("delete unavailable");
  fail = false;
  const result = await host.runCli(
    direction === "resume" ? [...args, id] : ["switch-model", "--captain", id, "--abort"],
  );
  expect(result.exitCode, result.stderr).toBe(0);
  expect(host.queued.get(direction === "resume" ? next : id)).toMatchObject([
    { text: "Review this" },
  ]);
  expect(host.queued.get(direction === "resume" ? id : next)).toEqual([]);
});

test.each(["claimed", "retry", "active"])(
  "abort refuses %s work on the successor",
  async (kind) => {
    const host = await captainHost();
    const id = await newCaptain(host);
    host.archiveFails.add(id);
    await host.runCli([...args, id]);
    const next = host.server.store.modelMove(id)!.successor;
    if (kind === "active") host.updateThread(next, { status: "active" });
    else
      host.queued
        .get(next)!
        .push(
          Object.assign(
            queuedRow("qm_real", "Review this", { kind: "plugin" }),
            kind === "claimed" ? { state: "claimed" } : { payload: { kind: "retry" } },
          ),
        );
    const abort = await host.runCli(["switch-model", "--captain", id, "--abort"]);
    expect(abort.exitCode).toBe(1);
    expect(host.threads.get(next)?.archivedAt).toBeNull();
    expect(host.server.store.modelMove(id)).not.toBeNull();
  },
);

test("a lost forward acknowledgement preserves an earlier identical message", async () => {
  const host = await captainHost();
  const id = await newCaptain(host);
  host.archiveFails.add(id);
  await host.runCli([...args, id]);
  const next = host.server.store.modelMove(id)!.successor;
  host.archiveFails.clear();
  const message = (key: string) => queuedRow(key, "Review this", { kind: "plugin" });
  host.queued.set(id, [message("qm_src")]);
  host.queued.get(next)!.push(message("qm_before"));
  host.harness.sdk.stub("threads.send", async () => {
    host.queued.get(next)!.push(message("qm_copy"));
    throw new Error("lost ack");
  });
  expect((await host.runCli([...args, id])).stderr).toContain("lost ack");
  const result = await host.runCli([...args, id]);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(host.queued.get(next)).toEqual([message("qm_before"), message("qm_copy")]);
  expect(host.queued.get(id)).toEqual([]);
});

test("multiple replacement candidates stay held for reconciliation", async () => {
  const options = { queueSendDown: true };
  const host = await captainHost(options);
  const id = await newCaptain(host);
  host.queued.delete(id);
  await host.runCli([...args, id]);
  const next = host.server.store.pendingDelivery(id)!.successor;
  host.queued.delete(next);
  options.queueSendDown = false;
  host.harness.sdk.stub("threads.send", async (args: { input: [{ text: string }] }) => {
    host.queued.set(
      next,
      ["qm_a", "qm_b"].map((key) => queuedRow(key, args.input[0].text, { kind: "time" })),
    );
    throw new Error("lost ack");
  });
  expect((await host.runCli([...args, id])).stderr).toContain("lost ack");
  expect((await host.runCli([...args, id])).stderr).toContain("Multiple matching continuations");
  expect(host.server.store.holdsDispatch(next)).toBe(true);
  expect(host.queued.get(next)).toHaveLength(2);
});
