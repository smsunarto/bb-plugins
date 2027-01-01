import { run } from "../../test/run.ts";
import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import {
  captainSession,
  fireRoutine,
  giveOwnProject,
  queuedRow,
  type CaptainHost,
  runPass,
} from "../../test/test-host.ts";
import {
  beforeBinding,
  releasedFor,
  SWITCH_ARGS,
  switchSession,
} from "../../test/tasks-v2-fake.ts";

const setRoutineInstruction = (host: CaptainHost, id: string, text: string, newId?: string) =>
  host.bb.storage
    .database()
    .prepare(`UPDATE routines SET ${newId ? "id=?," : ""}instruction=? WHERE id=?`)
    .run(...(newId ? [newId, text, id] : [text, id]));

async function withCrew() {
  const s = await captainSession({
    tasks: [{ key: "BBP-1", title: "work", description: "Target branch: main" }],
  });
  const crew = await s.dispatch("BBP-1");
  s.host.updateThread(crew, { status: "idle" });
  const move = (...extra: string[]) => s.host.runCli([...SWITCH_ARGS, s.captainId, ...extra]);
  return { ...s, crew, move };
}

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

test("a switched Captain hears of no Drive path, its crew do, and both hear of a real change", async () => {
  const { host, captainId, crew, move, resolveConfig } = await withCrew();
  await resolveConfig(captainTurn(captainId));
  await resolveConfig({
    thread: { id: crew, parentThreadId: captainId },
    project: { id: "proj_plugins" },
  });
  expect((await move()).exitCode).toBe(0);
  const next = host.server.registry.byName("Plugins")!.threadId;
  const from = join(host.storageRoot, captainId);
  const to = join(host.storageRoot, next);

  // Before the new session's first turn, and after it.
  const [told, ...rest] = await passed(host);
  expect(rest).toEqual([]);
  expect(told?.threadId).toBe(crew);
  expect(told?.text).toMatch(new RegExp(`\n-.*${from}.*\n\\+.*${to}`, "su"));
  await resolveConfig(captainTurn(next));
  expect(await passed(host)).toEqual([]);
  expect(host.server.store.servedOf([next])[0]?.text).toContain(to);
  expect(host.server.store.servedOf([captainId])).toEqual([]);

  servedBefore(host, next, "Older rules");
  servedBefore(host, crew, "Older rules");
  expect((await passed(host)).map((sent) => sent.threadId).toSorted()).toEqual(
    [crew, next].toSorted(),
  );
  expect(await passed(host)).toEqual([]);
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

test("continuation starts after commit ahead of assignment notices and genuine messages", async () => {
  const { host, id, moveOk, addMember, store, registry } = await switchSession();
  addMember("thr_member");
  const hook = host.harness.inspection.registrations.hooks["message.dispatch"]!;
  const dispatch = (threadId: string, initiator: "user" | "system") =>
    hook(
      makeMessageDispatchHookContext({ thread: makeThreadResponse({ id: threadId }), initiator }),
    );
  const arrivals = [
    queuedRow("qm_notice", "[bb system] Assigned", { kind: "plugin" }),
    queuedRow("qm_real", "Please check the build", { kind: "plugin" }),
  ];
  host.harness.sdk.stub(
    "threads.update",
    async (patch: { threadId: string; parentThreadId: string }) => {
      host.updateThread(patch.threadId, patch);
      const next = patch.parentThreadId;
      for (const who of ["system", "user"] as const)
        expect(await dispatch(next, who)).toMatchObject({ action: "wait" });
      host.queued.get(next)!.push(...arrivals);
      return host.threads.get(patch.threadId) as never;
    },
  );
  let first = "";
  host.harness.sdk.stub(
    "threads.queuedMessages.send",
    async ({ threadId, queuedMessageId }: { threadId: string; queuedMessageId: string }) => {
      expect(store.modelMove(threadId)).toBeNull();
      store.requireAvailable(threadId);
      expect(store.pendingDelivery(id)?.message).toBe(queuedMessageId);
      expect(await dispatch(threadId, "system")).toMatchObject({ action: "wait" });
      const rows = host.queued.get(threadId)!;
      first = rows.find((row) => row.id === queuedMessageId)!.text;
      host.queued.set(
        threadId,
        rows.filter((row) => row.id !== queuedMessageId),
      );
      return { delivery: "sent" } as never;
    },
  );
  await moveOk();
  expect(first).toContain("continuation");
  const next = registry.byName("Plugins")!.threadId;
  expect(host.queued.get(next)).toEqual(arrivals);
  for (const who of ["user", "system"] as const)
    expect(await dispatch(next, who)).toMatchObject({ action: "proceed" });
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

test("metadata pages have deadlines and retain unknown fields on archived crew", async () => {
  const { host, id, moveOk, setMeta, getMeta, registry } = await switchSession();
  for (let i = 0; i < 201; i++)
    host.addThread({ id: "thr_m" + i, archivedAt: 1, parentThreadId: id, status: "idle" });
  await setMeta("thr_m200", { crew: { captainId: id, extra: "retained" } });
  const before = host.sdkCalls("threads.experimental_listPluginMetadata").length;
  await moveOk();
  const pages = host.sdkCalls("threads.experimental_listPluginMetadata").slice(before);
  expect(pages).toHaveLength(2);
  for (const page of pages) expect(page).toMatchObject({ signal: expect.any(AbortSignal) });
  expect(await getMeta("thr_m200")).toMatchObject({
    crew: { captainId: registry.byName("Plugins")?.threadId, extra: "retained" },
  });
});

test("retry repairs an automation deleted during the move", async () => {
  const { host, id, next, moveOk, auto, store } = await beforeBinding();
  const routine = store.routinesOf(id)[0]!;
  host.automations.rows.delete(routine.automationId!);
  await moveOk();
  const saved = store.routine(routine.id)!;
  expect(saved.captainId).toBe(next);
  expect(auto(saved)?.enabled).toBe(true);
});

test.each(["pause", "copy", "reparent", "archive", "resume"] as const)(
  "abort at %s restores the original Captain",
  async (stage) => {
    const s = await switchSession({ queueSendDown: false });
    const { host, id, store, registry } = s;
    // A Captain not moved yet: its project's folders follow the switch and its undo.
    await giveOwnProject(host, id);
    const db = host.bb.storage.database();
    const drive = join(host.storageRoot, id);
    setRoutineInstruction(host, store.routinesOf(id)[0]!.id, "Custom  bytes\n", "r18");
    db.prepare("INSERT INTO served_instructions VALUES(?,?,?,'text','hash',1)").run(
      id,
      host.captainKey(id),
      JSON.stringify({ drive }),
    );
    const initial = store.routinesOf(id);
    const disabled = s.auto(initial[0]!);
    disabled.enabled = false;
    db.exec(
      `INSERT INTO asks(id,captain_id,kind,text,detail,asked_at,message_seq) VALUES('a','${host.captainKey(id)}','decision','q','d',1,31)`,
    );
    s.addMember("thr_crew");
    await s.setMeta("thr_crew", { crew: { captainId: id, extra: 8 } });
    if (stage === "pause") host.automations.failNext.add("automations_pause");
    if (stage === "copy") host.sdkFailing.add("projects.get");
    if (stage === "reparent") host.sdkFailing.add("threads.update");
    if (stage === "archive") host.archiveFails.add(id);
    if (stage === "resume") host.automations.failNext.add("automations_resume");
    expect((await s.move()).exitCode).toBe(1);
    const next = store.modelMove(id)!.successor;
    if (stage === "archive") expect((await s.move()).exitCode).toBe(1);
    host.sdkFailing.clear();
    const res = await s.abort();
    expect(store.routinesOf(id)).toEqual(initial);
    expect(
      db
        .prepare(
          "SELECT json_extract(spec,'$.drive') AS drive FROM served_instructions WHERE captain_id=?",
        )
        .get(host.captainKey(id)),
    ).toEqual({ drive });
    expect(res.stderr).toBe("");
    expect(res.exitCode).toBe(0);
    expect(store.modelMove(id)).toBeNull();
    expect(store.isMoving(id)).toBe(false);
    expect(registry.byName("Plugins")?.threadId).toBe(id);
    expect(host.threads.get(id)?.archivedAt).toBeNull();
    expect(host.threads.get(next)?.archivedAt).toBeTruthy();
    expect(host.threads.get("thr_crew")).toMatchObject({
      parentThreadId: id,
      parentNotifications: "stuck",
    });
    expect(await s.getMeta("thr_crew")).toMatchObject({ crew: { captainId: id, extra: 8 } });
    expect(await s.getMeta(id)).toMatchObject({ captain: { name: "Plugins" } });
    expect(db.prepare("SELECT captain_id,message_seq FROM asks WHERE id='a'").get()).toEqual({
      captain_id: host.captainKey(id),
      message_seq: 31,
    });
    const folders = host.projectFolders.get("proj_cap_plugins")?.map((f) => f.path);
    expect(folders).toContain(join(host.storageRoot, id));
    expect(folders).not.toContain(join(host.storageRoot, next));
    expect(disabled.enabled).toBe(false);
    for (const r of initial.slice(1)) expect(s.auto(r)?.enabled).toBe(true);
    expect((await s.writeNotes("restored")).exitCode).toBe(0);
  },
);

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
