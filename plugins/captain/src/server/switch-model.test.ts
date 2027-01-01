import { run } from "../../test/run.ts";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { fireRoutine, type CaptainHost, runPass } from "../../test/test-host.ts";
import { releasedFor, switchSession } from "../../test/tasks-v2-fake.ts";

const setRoutineInstruction = (host: CaptainHost, id: string, text: string, newId?: string) =>
  host.bb.storage
    .database()
    .prepare(`UPDATE routines SET ${newId ? "id=?," : ""}instruction=? WHERE id=?`)
    .run(...(newId ? [newId, text, id] : [text, id]));

/** One background pass; what it sent, by thread. */
async function passed(host: CaptainHost) {
  const before = host.sent.length;
  await runPass(host);
  return host.sent.slice(before).map(({ threadId, text }) => ({ threadId, text }));
}

/** The thread's session was built from this text, as if the files changed after it. */
function servedBefore(host: CaptainHost, threadId: string, text: string) {
  const [row] = host.server.store.servedOf([threadId]);
  const swapped = host.server.store.swapServed(threadId, row!.fingerprint, {
    text,
    fingerprint: `was ${text}`,
    servedAt: row!.servedAt,
  });
  expect(swapped).toBe(true);
}

const captainTurn = (id: string) => ({
  thread: { id },
  pluginMetadata: { captain: { name: "Plugins" } },
});

test("an aborted switch leaves the old session's own instructions on record", async () => {
  const s = await switchSession();
  const { host, id, abort } = s;
  await host.resolveConfig(captainTurn(id));
  servedBefore(host, id, "Older rules");
  const { next } = await s.failArchive();
  await host.resolveConfig(captainTurn(next));
  host.archiveFails.clear();
  expect((await abort()).exitCode).toBe(0);

  expect(host.server.store.servedOf([next])).toEqual([]);
  const sent = await passed(host);
  expect(sent.map(({ threadId }) => threadId)).toEqual([id]);
  expect(sent[0]?.text).toContain(join(host.storageRoot, id));
  expect(sent[0]?.text).not.toContain(join(host.storageRoot, next));
  expect(await passed(host)).toEqual([]);
});

test("a failed reparent resumes from the remaining children without a second spawn", async () => {
  const { host, id, moveOk, moveErr, addMember, store } = await switchSession();
  addMember("thr_live");
  host.addThread({ id: "thr_archived", parentThreadId: id, archivedAt: 123 });
  host.sdkFailing.add("threads.update");
  await moveErr("threads.update timed out");
  const next = store.modelMove(id)!.successor;
  expect(host.threads.get(id)?.archivedAt).toBeNull();
  expect(releasedFor(host, next)).toHaveLength(0);
  host.sdkFailing.delete("threads.update");
  await moveOk("Plugins");
  expect(releasedFor(host, next)).toHaveLength(1);
  expect(host.threads.get("thr_live")).toMatchObject({
    parentThreadId: next,
    parentNotifications: "stuck",
    status: "idle",
  });
  expect(host.threads.get("thr_archived")).toMatchObject({ parentThreadId: next, archivedAt: 123 });
  expect(host.sdkCalls("threads.spawn")).toHaveLength(2);
});

test("a lost queue row does not count as delivered", async () => {
  const options = { queueSendDown: true };
  const { host, id, move, moveOk, store } = await switchSession(options);
  host.queued.delete(id);
  await move();
  const next = store.pendingDelivery(id)!.successor;
  host.queued.delete(next);
  host.sendFails.add(next);
  options.queueSendDown = false;
  expect((await move()).exitCode).toBe(1);
  expect(host.threads.get(id)?.archivedAt).toBeTruthy();
  host.sendFails.clear();
  await moveOk();
  expect(releasedFor(host, next)).toHaveLength(1);
});

test("preview active and paused literals, preserve custom prose and resolve against the current owner", async () => {
  const { host, id, move, moveOk, registry, store, auto } = await switchSession({
    queueSendDown: false,
  });
  const from = join(host.storageRoot, id);
  const texts = {
    r52: "Read " + from + "/briefs/foo.md",
    r53: "Read drive:briefs/daily.md",
    r18: "Keep  my\ncustom prose.\n",
    r54: "Read " + from + "/paused.md",
  };
  const initial = store.routinesOf(id);
  Object.entries(texts).forEach(([key, text], i) =>
    setRoutineInstruction(host, initial[i]!.id, text, key),
  );
  auto(store.routine("r54")!).enabled = false;
  for (const output of [(await move(id, "--dry-run")).stdout, (await move()).stderr]) {
    for (const expected of [
      "r52 (active)",
      "drive:briefs/foo.md",
      "r54 (paused)",
      "drive:paused.md",
    ])
      expect(output).toContain(expected);
  }
  expect(host.threads.size).toBe(1);
  const refusal = JSON.parse((await move(id, "--json")).stdout!);
  expect(refusal.warnings).toEqual([expect.stringContaining("r54 (paused)")]);
  expect(refusal.blockers).toHaveLength(1);
  auto(store.routine("r52")!).enabled = false;
  const fire = () => fireRoutine(host, "r53", store.routine("r53")!.automationId!);
  await fire();
  expect(host.sent.at(-1)?.text).toContain(from + "/briefs/daily.md");
  await moveOk();
  const next = registry.byName("Plugins")!.threadId;
  await fire();
  expect(host.sent.at(-1)?.text).toContain(join(host.storageRoot, next, "briefs/daily.md"));
  expect(host.sent.at(-1)?.text).not.toContain(from);
  for (const [key, instruction] of Object.entries(texts))
    expect(store.routine(key)).toMatchObject({ captainId: next, instruction });
  expect((await run(host.server.routines.view(store.routine("r52")!))).drivePreview).toBe(
    "Read drive:briefs/foo.md",
  );
});
