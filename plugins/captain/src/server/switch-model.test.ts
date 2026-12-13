import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { renameSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "./store.ts";
import { test, expect } from "vitest";
import {
  captainHost,
  newCaptain,
  captainSession,
  deferred,
  queuedRow,
} from "../../test/test-host.ts";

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
test("auto notifications do not wake the old Captain during reparenting", async () => {
  const host = await captainHost();
  const id = await newCaptain(host);
  const child = "thr_auto";
  host.addThread({ id: child, parentThreadId: id, status: "idle", parentNotifications: "auto" });
  const wakes: string[] = [];
  host.harness.sdk.stub(
    "threads.update",
    async (
      patch: Pick<
        Parameters<typeof host.bb.sdk.threads.update>[0],
        "threadId" | "parentNotifications" | "parentThreadId"
      >,
    ) => {
      const previous = host.threads.get(patch.threadId)?.parentThreadId;
      host.updateThread(patch.threadId, patch);
      const current = host.threads.get(patch.threadId)!;
      // BB uses the updated child's setting for removal notices.
      if (
        previous &&
        previous !== current.parentThreadId &&
        current.parentNotifications === "auto"
      ) {
        wakes.push(previous);
        host.queued.set(previous, [queuedRow("qm_removed", "Child removed", { kind: "time" })]);
      }
      return current as never;
    },
  );
  const result = await host.runCli([...args, id]);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(wakes).toEqual([]);
  expect(host.threads.get(child)).toMatchObject({
    parentThreadId: host.server.registry.byName("Plugins")!.threadId,
    parentNotifications: "auto",
  });
});

test("a queued user message refuses the switch before spawning or changing ownership", async () => {
  const host = await captainHost();
  const id = await newCaptain(host);
  const row = queuedRow("qm_user", "Wait for my review", { kind: "turn" });
  host.queued.set(id, [row]);
  expect((await host.runCli([...args, id])).stderr).toContain("no queued messages");
  expect(host.threads.size).toBe(1);
  expect(host.queued.get(id)).toEqual([row]);
  expect(host.server.store.modelMove(id)).toBeNull();
  expect(host.server.registry.byName("Plugins")?.threadId).toBe(id);
});

test("dry run, transactional rollback and retry across a failed archive", async () => {
  const host = await captainHost();
  const id = await newCaptain(host);
  const { store, registry } = host.server;
  const db = host.bb.storage.database();
  host.addThread({
    id: "thr_member",
    parentThreadId: id,
    parentNotifications: "stuck",
    status: "idle",
  });
  await host.bb.sdk.threads.updatePluginMetadata({
    threadId: "thr_member",
    set: { crew: { captainId: id, taskKey: "P-1" } },
  });
  const bytes = Buffer.from([0, 255, 0, 10]);
  writeFileSync(join(host.storageRoot, id, "binary"), bytes);
  db.exec(`
 UPDATE captains SET hidden_at=1;
 INSERT INTO captain_icons VALUES('${id}','icon','star',1);
 INSERT INTO crew_roles(thread_id,captain_id,role) VALUES('thr_member','${id}','implement');
 INSERT INTO asks(id,captain_id,kind,text,detail,asked_at) VALUES('ask','${id}','decision','what','',1);
 INSERT INTO notes(id,captain_id,kind,text,detail,posted_at) VALUES('note','${id}','blocker','why','',1);
 INSERT INTO last_seen VALUES('${id}','desktop',1);
 INSERT INTO crew_rules(captain_id,text,created_at) VALUES('${id}','rule',1);
 INSERT INTO fallbacks(failed_thread_id,captain_id,task_id,task_key,role,from_rung,from_label,skipped,created_at) VALUES('thr_bad','${id}','task','P-1','implement',1,'test','[]',1);
 INSERT INTO served_instructions VALUES('${id}','${id}','{}','text','hash',1);
 INSERT INTO task_owners VALUES('${id}','task','P-1','claimed',1);
 INSERT INTO issue_threads(thread_id,task_id,task_key,captain_id,source,attached_at,updated_at) VALUES('thr_member','task','P-1','${id}','dispatch',1,1);
 INSERT INTO crew_reports(thread_id,task_id,task_key,captain_id,notify,created_at) VALUES('thr_member','task','P-1','${id}',1,1);
 INSERT INTO pending_adoptions VALUES('thr_other','${id}','P-2',NULL);
 INSERT INTO notices(key,first_seen) VALUES('health:${id}:123',1);
 CREATE TRIGGER fail_move BEFORE UPDATE ON asks BEGIN SELECT RAISE(ABORT,'reject move'); END;
 `);
  const preview = await host.runCli([...args, "Plugins", "--dry-run"]);
  expect(preview.stdout).toContain("thr_member");
  expect(preview.stdout).toContain("section");
  expect(preview.stdout).toContain("Remove old captain metadata");
  expect(host.threads.size).toBe(2);
  expect(store.modelMove(id)).toBeNull();
  expect(host.threads.get("thr_member")?.parentThreadId).toBe(id);
  const failed = await host.runCli([...args, id]);
  expect(failed.stderr).toContain("reject move");
  expect(store.captain(id)).toBeTruthy();
  expect(host.threads.get(id)?.archivedAt).toBeNull();
  db.exec("DROP TRIGGER fail_move");
  host.archiveFails.add(id);
  const retry = await host.runCli([...args, id]);
  expect(retry.stderr).toContain("archive");
  const next = store.modelMove(id)!.successor;
  expect(registry.get(next)?.name).toBe("Plugins");
  expect(store.hiddenCaptainIds()).toEqual([next]);
  expect(host.threads.get("thr_member")).toMatchObject({
    parentThreadId: next,
    parentNotifications: "stuck",
  });
  expect(await host.bb.sdk.threads.getPluginMetadata({ threadId: "thr_member" })).toMatchObject({
    crew: { captainId: next, taskKey: "P-1" },
  });
  for (const table of [
    "captain_repos",
    "crew_roles",
    "asks",
    "notes",
    "last_seen",
    "crew_rules",
    "fallbacks",
    "served_instructions",
    "routines",
    "task_owners",
    "issue_threads",
    "crew_reports",
    "pending_adoptions",
  ]) {
    const all = db.prepare(`SELECT captain_id FROM ${table}`).all();
    expect(all.length, table).toBeGreaterThan(0);
    expect(all, table).toEqual(all.map(() => ({ captain_id: next })));
  }
  expect(
    db.prepare("SELECT key FROM notices WHERE key=?").get("health:" + next + ":123"),
  ).toBeTruthy();
  expect(db.prepare("SELECT thread_id FROM captain_icons").get()).toEqual({ thread_id: next });
  const file = join(host.storageRoot, next, "binary");
  expect(readFileSync(file)).toEqual(bytes);
  writeFileSync(file, "new");
  const remaining = await host.runCli([...args, id, "--dry-run"]);
  expect(remaining.stdout).toContain("Archive " + id);
  expect(remaining.stdout).not.toMatch(/Spawn|Copy|Rebind|Remove old captain metadata/);
  expect(db.prepare("SELECT * FROM last_seen").get()).toEqual({
    captain_id: next,
    client: "desktop",
    at: 1,
  });
  host.archiveFails.clear();
  expect((await host.runCli([...args, id])).exitCode).toBe(0);
  expect(readFileSync(file, "utf8")).toBe("new");
  expect(host.threads.get(id)?.archivedAt).toBeTruthy();
  expect(host.released.filter((r) => r.threadId === next)).toHaveLength(1);
  expect(host.harness.inspection.sdk.callsTo("threads.spawn")[1]?.[0]).toMatchObject({
    environment: { type: "reuse", environmentId: "env_mac" },
    providerId: "codex",
    model: "gpt-6.3-astra",
    reasoningLevel: "medium",
    prompt: expect.stringContaining("bb captain status --all"),
  });
});

test("a busy Captain is never moved, and a failed release retries only the recorded message", async () => {
  const options = { queueSendDown: true };
  const host = await captainHost(options);
  const id = await newCaptain(host);
  expect((await host.runCli([...args, id])).stderr).toContain("idle");
  expect(host.threads.size).toBe(1);
  host.queued.delete(id);
  expect((await host.runCli([...args, id])).stderr).toContain("claimed");
  const next = host.server.store.pendingDelivery(id)!.successor;
  expect(host.threads.get(id)?.archivedAt).toBeTruthy();
  expect(
    (await host.runCli([...args.map((a) => (a === "medium" ? "high" : a)), "Plugins"])).stderr,
  ).toContain("pending switch");
  expect(host.server.store.modelMove(id)).toBeNull();
  const reopened = openStore(host.bb);
  expect(reopened.holdsDispatch(next)).toBe(true);
  expect(reopened.pendingDelivery(id)?.successor).toBe(next);
  expect((await host.runCli(["switch-model", "--captain", id, "--abort"])).stderr).toContain(
    "already committed",
  );
  options.queueSendDown = false;
  expect((await host.runCli([...args, id])).exitCode).toBe(0);
  expect(host.server.store.pendingDelivery(next)).toBeNull();
  expect(host.threads.size).toBe(2);
  expect(host.released).toEqual([
    expect.objectContaining({ threadId: next, registered: true, marked: true }),
  ]);
});

test("continuation starts after commit ahead of assignment notices and genuine messages", async () => {
  const host = await captainHost();
  const id = await newCaptain(host);
  host.addThread({
    id: "thr_member",
    parentThreadId: id,
    status: "idle",
    parentNotifications: "stuck",
  });
  const { store } = host.server;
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
      expect(await dispatch(next, "system")).toMatchObject({ action: "wait" });
      expect(await dispatch(next, "user")).toMatchObject({ action: "wait" });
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
  const result = await host.runCli([...args, id]);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(first).toContain("continuation");
  const next = host.server.registry.byName("Plugins")!.threadId;
  expect(host.queued.get(next)).toEqual(arrivals);
  expect(await dispatch(next, "user")).toMatchObject({ action: "proceed" });
  expect(await dispatch(next, "system")).toMatchObject({ action: "proceed" });
});

test("a failed reparent resumes from the remaining children without a second spawn", async () => {
  const host = await captainHost();
  const id = await newCaptain(host);
  host.addThread({
    id: "thr_live",
    parentThreadId: id,
    status: "idle",
    parentNotifications: "stuck",
  });
  host.addThread({ id: "thr_archived", parentThreadId: id, archivedAt: 123 });
  host.sdkFailing.add("threads.update");
  expect((await host.runCli([...args, id])).stderr).toContain("threads.update timed out");
  const next = host.server.store.modelMove(id)!.successor;
  expect(host.threads.get(id)?.archivedAt).toBeNull();
  expect(host.released.filter((row) => row.threadId === next)).toHaveLength(0);
  host.sdkFailing.delete("threads.update");
  expect((await host.runCli([...args, "Plugins"])).exitCode).toBe(0);
  expect(host.released.filter((row) => row.threadId === next)).toHaveLength(1);
  expect(host.threads.get("thr_live")).toMatchObject({
    parentThreadId: next,
    parentNotifications: "stuck",
    status: "idle",
  });
  expect(host.threads.get("thr_archived")).toMatchObject({ parentThreadId: next, archivedAt: 123 });
  expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(2);
});

async function withCrew() {
  const session = await captainSession({
    tasks: [{ key: "BBPLUGINS-1", title: "work", description: "Target branch: main" }],
  });
  const crew = await session.dispatch("BBPLUGINS-1");
  session.host.updateThread(crew, { status: "idle" });
  return { ...session, crew };
}

test("Drive writes and tells cannot race the snapshot", async () => {
  const { host, captainId, crew, run } = await withCrew();
  const copying = deferred(),
    resume = deferred();
  host.projectRead.wait = async () => {
    copying.resolve();
    await resume.promise;
  };
  const move = host.runCli([...args, captainId]);
  await copying.promise;
  host.projectRead.wait = undefined;
  const write = await run(["drive", "write", "crew/test", "--content", "test"], crew);
  const tell = await run(["tell", "BBPLUGINS-1", "--message", "hello"], captainId);
  resume.resolve();
  await move;
  expect(write.stderr).toContain("Captain is moving");
  expect(tell.stderr).toContain("Captain is moving");
});

test("an in-flight report prevents the switch", async () => {
  const { host, captainId, crew, run } = await withCrew();
  const posting = deferred(),
    resume = deferred();
  host.tasks.onComment = async () => {
    posting.resolve();
    await resume.promise;
  };
  const report = run(["report", "BBPLUGINS-1", "--body", "Final: ok"], crew);
  await posting.promise;
  const result = await host.runCli([...args, captainId]);
  resume.resolve();
  await report;
  expect(result.stderr).toContain("in flight");
  expect(host.threads.get(captainId)?.archivedAt).toBeNull();
});

test("a pre-bind retry discards the previous Drive snapshot", async () => {
  const host = await captainHost();
  const id = await newCaptain(host);
  const db = host.bb.storage.database();
  const dir = join(host.storageRoot, id);
  writeFileSync(join(dir, "old"), "obsolete");
  db.exec(
    "CREATE TRIGGER fail_move BEFORE UPDATE ON captains BEGIN SELECT RAISE(ABORT,'reject move'); END;",
  );
  expect((await host.runCli([...args, id])).exitCode).toBe(1);
  const next = host.server.store.modelMove(id)!.successor;
  db.exec("DROP TRIGGER fail_move");
  renameSync(join(dir, "old"), join(dir, "new"));
  expect((await host.runCli([...args, id])).exitCode).toBe(0);
  expect(existsSync(join(host.storageRoot, next, "old"))).toBe(false);
  expect(readFileSync(join(host.storageRoot, next, "new"), "utf8")).toBe("obsolete");
});

test("a lost queue row does not count as delivered", async () => {
  const options = { queueSendDown: true };
  const host = await captainHost(options);
  const id = await newCaptain(host);
  host.queued.delete(id);
  await host.runCli([...args, id]);
  const next = host.server.store.pendingDelivery(id)!.successor;
  host.queued.delete(next);
  host.sendFails.add(next);
  options.queueSendDown = false;
  expect((await host.runCli([...args, id])).exitCode).toBe(1);
  expect(host.threads.get(id)?.archivedAt).toBeTruthy();
  host.sendFails.clear();
  expect((await host.runCli([...args, id])).exitCode).toBe(0);
  expect(host.released.filter((r) => r.threadId === next)).toHaveLength(1);
});

test("a failed cutover holds routine fires and crew reports until retry", async () => {
  const { host, captainId, crew, run } = await withCrew();
  const { store, routines } = host.server;
  const [r, off] = store.routinesOf(captainId);
  const enabled = host.automations.rows.get(r!.automationId!)!;
  const disabled = host.automations.rows.get(off!.automationId!)!;
  disabled.enabled = false;
  host.sdkFailing.add("threads.update");
  await host.runCli([...args, captainId]);
  expect(enabled.enabled).toBe(false);
  const plan = await host.runCli([...args, captainId, "--dry-run"]);
  expect(plan.stdout).toContain("Resume routine " + r!.id);
  expect(plan.stdout).not.toContain("Resume routine " + off!.id);
  expect(plan.stdout).not.toContain("Pause routine");
  await expect(
    routines.fire(r!.id, { automationId: r!.automationId!, runId: null }),
  ).rejects.toThrow("Captain is moving");
  expect((await run(["report", "BBPLUGINS-1", "--body", "Final: ok"], crew)).stderr).toContain(
    "Captain is moving",
  );
  host.sdkFailing.clear();
  expect((await host.runCli([...args, captainId])).exitCode).toBe(0);
  expect(enabled.enabled).toBe(true);
  expect(disabled.enabled).toBe(false);
});

test("active and background-only sources with empty queues are refused", async () => {
  const host = await captainHost();
  const id = await newCaptain(host);
  host.updateThread(id, { status: "active" });
  expect((await host.runCli([...args, id])).stderr).toContain("idle");
  host.updateThread(id, { status: "idle", activeBackgroundAgentCount: 1 });
  expect((await host.runCli([...args, id])).stderr).toContain("idle");
  expect(host.threads.size).toBe(1);
});

test("busy crew, queued crew and pending report deliveries block a switch", async () => {
  const { host, captainId, crew, run } = await withCrew();
  host.updateThread(crew, { status: "active" });
  expect((await host.runCli([...args, captainId])).stderr).toContain(crew);
  host.updateThread(crew, { status: "idle", queuedWork: "waiting" });
  expect((await host.runCli([...args, captainId])).stderr).toContain(crew);
  host.updateThread(crew, { queuedWork: "none" });
  host.sendFails.add(captainId);
  await run(["report", "BBPLUGINS-1", "--body", "Final: ok"], crew);
  expect((await host.runCli([...args, captainId])).stderr).toContain("in flight");
  expect(host.threads.size).toBe(2);
});

test("metadata pages have deadlines and retain unknown fields on archived crew", async () => {
  const host = await captainHost();
  const id = await newCaptain(host);
  for (let i = 0; i < 201; i++)
    host.addThread({ id: "thr_m" + i, archivedAt: 1, parentThreadId: id, status: "idle" });
  await host.bb.sdk.threads.updatePluginMetadata({
    threadId: "thr_m200",
    set: { crew: { captainId: id, extra: "retained" } },
  });
  const calls = () =>
    host.harness.inspection.sdk.callsTo("threads.experimental_listPluginMetadata");
  const before = calls().length;
  expect((await host.runCli([...args, id])).exitCode).toBe(0);
  const pages = calls().slice(before);
  expect(pages).toHaveLength(2);
  for (const [page] of pages) expect(page).toMatchObject({ signal: expect.any(AbortSignal) });
  expect(await host.bb.sdk.threads.getPluginMetadata({ threadId: "thr_m200" })).toMatchObject({
    crew: { captainId: host.server.registry.byName("Plugins")?.threadId, extra: "retained" },
  });
});

async function beforeBinding() {
  const host = await captainHost();
  const id = await newCaptain(host);
  host.sdkFailing.add("projects.get");
  expect((await host.runCli([...args, id])).exitCode).toBe(1);
  host.sdkFailing.clear();
  const next = host.server.store.modelMove(id)!.successor;
  return { host, id, next };
}

test("missing automation refuses before spawn and leaves source writable", async () => {
  const host = await captainHost();
  const id = await newCaptain(host);
  const routine = host.server.store.routinesOf(id)[0]!;
  host.automations.rows.delete(routine.automationId!);
  expect((await host.runCli([...args, id])).exitCode).toBe(1);
  expect(host.server.store.modelMove(id)).toBeNull();
  expect(host.threads.size).toBe(1);
  expect(
    (
      await host.runCli([
        "drive",
        "write",
        "NOTES.md",
        "--content",
        "still available",
        "--captain",
        id,
      ])
    ).exitCode,
  ).toBe(0);
});

test("retry repairs an automation deleted during the move", async () => {
  const { host, id, next } = await beforeBinding();
  const routine = host.server.store.routinesOf(id)[0]!;
  host.automations.rows.delete(routine.automationId!);
  expect((await host.runCli([...args, id])).exitCode).toBe(0);
  const saved = host.server.store.routine(routine.id)!;
  expect(saved.captainId).toBe(next);
  expect(host.automations.rows.get(saved.automationId!)?.enabled).toBe(true);
});

test("missing pre-bind row is recreated and verified before release", async () => {
  const { host, id, next } = await beforeBinding();
  host.queued.delete(next);
  expect((await host.runCli([...args, id])).exitCode).toBe(0);
  expect(host.harness.inspection.sdk.callsTo("threads.send").at(-1)?.[0]).toMatchObject({
    model: "gpt-6.3-astra",
    reasoningLevel: "medium",
    sendAt: expect.any(Number),
  });
  expect(host.released.filter((row) => row.threadId === next)).toHaveLength(1);
});

test.each(["prebind", "edited", "replaced"] as const)(
  "rejects a %s continuation mismatch",
  async (stage) => {
    const options = { queueSendDown: false };
    const host = await captainHost(options);
    const id = await newCaptain(host);
    host.addThread({ id: "thr_child", parentThreadId: id, status: "idle" });
    if (stage === "prebind") host.sdkFailing.add("projects.get");
    else options.queueSendDown = true;
    expect((await host.runCli([...args, id])).exitCode).toBe(1);
    const next =
      stage === "prebind"
        ? host.server.store.modelMove(id)!.successor
        : host.server.store.pendingDelivery(id)!.successor;
    const row = host.queued.get(next)![0]!;
    options.queueSendDown = false;
    if (stage === "replaced") row.id = "qm_other";
    else row.content[0]!.text = "unrelated message";
    host.sdkFailing.clear();
    expect((await host.runCli([...args, id])).exitCode).toBe(1);
    expect(host.threads.get(id)?.archivedAt === null).toBe(stage === "prebind");
    expect(host.released.some((r) => r.threadId === next)).toBe(false);
  },
);

test("preview skips an expired paused one-shot", async () => {
  const host = await captainHost();
  const id = await newCaptain(host);
  const owner = host.server.store.captain(id)!;
  const at = host.now() + 3600000;
  const routine = await host.server.routines.create(
    { threadId: id, name: owner.name, homeProjectId: owner.homeProjectId },
    { name: "Once", instruction: "Check", schedule: { at } },
  );
  host.sdkFailing.add("projects.get");
  await host.runCli([...args, id]);
  host.sdkFailing.clear();
  host.setNow(at + 1);
  const plan = await host.runCli([...args, id, "--dry-run"]);
  expect(plan.stdout).toContain("Skip expired one-shot " + routine.id);
  expect(plan.stdout).not.toContain("Resume routine " + routine.id);
});

test.each(["pause", "copy", "reparent", "archive", "resume"] as const)(
  "abort at %s restores the original Captain",
  async (stage) => {
    const options = { queueSendDown: false };
    const host = await captainHost(options);
    const id = await newCaptain(host);
    const { store, registry } = host.server;
    const initial = store.routinesOf(id);
    const disabled = host.automations.rows.get(initial[0]!.automationId!)!;
    disabled.enabled = false;
    const db = host.bb.storage.database();
    db.exec(
      `INSERT INTO asks(id,captain_id,kind,text,detail,asked_at,message_seq) VALUES('a','${id}','decision','q','d',1,31)`,
    );
    host.addThread({
      id: "thr_crew",
      parentThreadId: id,
      parentNotifications: "stuck",
      status: "idle",
    });
    await host.bb.sdk.threads.updatePluginMetadata({
      threadId: "thr_crew",
      set: { crew: { captainId: id, extra: 8 } },
    });
    if (stage === "pause") host.automations.failNext.add("automations_pause");
    if (stage === "copy") host.sdkFailing.add("projects.get");
    if (stage === "reparent") host.sdkFailing.add("threads.update");
    if (stage === "archive") host.archiveFails.add(id);
    if (stage === "resume") host.automations.failNext.add("automations_resume");
    const failed = await host.runCli([...args, id]);
    expect(failed.exitCode).toBe(1);
    const next = store.modelMove(id)!.successor;
    host.sdkFailing.clear();
    const abort = await host.runCli(["switch-model", "--captain", id, "--abort"]);
    expect(abort.stderr).toBe("");
    expect(abort.exitCode).toBe(0);
    expect(store.modelMove(id)).toBeNull();
    expect(store.isMoving(id)).toBe(false);
    expect(registry.byName("Plugins")?.threadId).toBe(id);
    expect(host.threads.get(id)?.archivedAt).toBeNull();
    expect(host.threads.get(next)?.archivedAt).toBeTruthy();
    expect(host.threads.get("thr_crew")).toMatchObject({
      parentThreadId: id,
      parentNotifications: "stuck",
    });
    expect(await host.bb.sdk.threads.getPluginMetadata({ threadId: "thr_crew" })).toMatchObject({
      crew: { captainId: id, extra: 8 },
    });
    expect(await host.bb.sdk.threads.getPluginMetadata({ threadId: id })).toMatchObject({
      captain: { name: "Plugins" },
    });
    expect(db.prepare("SELECT captain_id,message_seq FROM asks WHERE id='a'").get()).toEqual({
      captain_id: id,
      message_seq: 31,
    });
    expect(host.projectFolders.get("proj_cap_plugins")?.map((f) => f.path)).toContain(
      join(host.storageRoot, id),
    );
    expect(host.projectFolders.get("proj_cap_plugins")?.map((f) => f.path)).not.toContain(
      join(host.storageRoot, next),
    );
    expect(disabled.enabled).toBe(false);
    for (const r of initial.slice(1))
      expect(host.automations.rows.get(r.automationId!)?.enabled).toBe(true);
    expect(
      (await host.runCli(["drive", "write", "NOTES.md", "--content", "restored", "--captain", id]))
        .exitCode,
    ).toBe(0);
  },
);

test("interrupted abort is resumable and cannot resume a forward cutover", async () => {
  const { host, id, next } = await beforeBinding();
  host.archiveFails.add(next);
  const abort = ["switch-model", "--captain", id, "--abort"];
  expect((await host.runCli(abort)).exitCode).toBe(1);
  expect((await host.runCli([...args, id])).stderr).toContain("Repeat --abort");
  host.archiveFails.clear();
  expect((await host.runCli(abort)).exitCode).toBe(0);
  expect(host.server.store.modelMove(id)).toBeNull();
  expect(host.threads.get(next)?.archivedAt).toBeTruthy();
});

test("post-archive retry replaces a missing target and keeps its previous pause state", async () => {
  const host = await captainHost();
  const id = await newCaptain(host);
  const [enabled, disabled] = host.server.store.routinesOf(id);
  host.automations.rows.get(disabled!.automationId!)!.enabled = false;
  host.automations.failNext.add("automations_resume");
  expect((await host.runCli([...args, id])).exitCode).toBe(1);
  expect(host.threads.get(id)?.archivedAt).toBeTruthy();
  for (const row of [enabled!, disabled!]) host.automations.rows.delete(row.automationId!);
  expect((await host.runCli([...args, id])).exitCode).toBe(0);
  for (const row of [enabled!, disabled!]) {
    const saved = host.server.store.routine(row.id)!;
    expect(host.automations.rows.get(saved.automationId!)?.enabled).toBe(row === enabled);
  }
});

test("an unrepairable target cannot trap the source during abort", async () => {
  const { host, id } = await beforeBinding();
  const [lost, other] = host.server.store.routinesOf(id);
  host.automations.rows.delete(lost!.automationId!);
  host.automations.refuseCreate = "schedule service refused";
  const result = await host.runCli(["switch-model", "--captain", id, "--abort"]);
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toContain(lost!.id);
  expect(host.server.store.isMoving(id)).toBe(false);
  expect(host.automations.rows.get(other!.automationId!)?.enabled).toBe(true);
});
