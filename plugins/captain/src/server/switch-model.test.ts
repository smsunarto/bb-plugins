import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import {
  captainHost,
  captainSession,
  deferred,
  expectCliOk,
  fireRoutine,
  giveOwnProject,
  makeShipProvider,
  parseCliJson,
  queuedRow,
  writeDrive,
  type CaptainHost,
} from "../../test/test-host.ts";
import {
  beforeBinding,
  releasedFor,
  SWITCH_ARGS,
  switchSession,
  V2Fake,
  v2Session,
} from "../../test/tasks-v2-fake.ts";
import { checks, finding, H1 } from "../../test/review-round.ts";
import { openStore } from "./store.ts";
import { OWNER_TABLES } from "./store/switch.ts";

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
  await host.server.check.pass();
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

test("auto notifications do not wake the old Captain during reparenting", async () => {
  const { host, moveOk, addMember, registry } = await switchSession();
  const child = "thr_auto";
  addMember(child, { parentNotifications: "auto" });
  const wakes: string[] = [];
  host.harness.sdk.stub(
    "threads.update",
    async (patch: {
      threadId: string;
      parentNotifications?: "auto" | "off" | "stuck";
      parentThreadId?: string;
    }) => {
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
  await moveOk();
  expect(wakes).toEqual([]);
  expect(host.threads.get(child)).toMatchObject({
    parentThreadId: registry.byName("Plugins")!.threadId,
    parentNotifications: "auto",
  });
});

test.each(["queued", "active", "background", "missing automation"] as const)(
  "preflight refuses %s before spawning or changing ownership",
  async (kind) => {
    const { host, id, move, store, registry, writeNotes } = await switchSession();
    const row = queuedRow("qm_user", "Wait for my review", { kind: "turn" });
    if (kind === "queued") host.queued.set(id, [row]);
    if (kind === "active") host.updateThread(id, { status: "active" });
    if (kind === "background")
      host.updateThread(id, { status: "idle", activeBackgroundAgentCount: 1 });
    if (kind === "missing automation")
      host.automations.rows.delete(store.routinesOf(id)[0]!.automationId!);
    const res = await move();
    expect(res.exitCode).toBe(1);
    if (kind === "queued") expect(res.stderr).toContain("no queued messages");
    if (kind === "active" || kind === "background") expect(res.stderr).toContain("idle");
    expect(host.threads.size).toBe(1);
    expect(store.modelMove(id)).toBeNull();
    expect(registry.byName("Plugins")?.threadId).toBe(id);
    if (kind === "queued") expect(host.queued.get(id)).toEqual([row]);
    if (kind === "missing automation")
      expect((await writeNotes("still available")).exitCode).toBe(0);
  },
);

test("dry run, transactional rollback and retry across a failed archive", async () => {
  const s = await switchSession();
  const { host, id, move, store, registry } = s;
  const db = host.bb.storage.database();
  s.addMember("thr_member");
  await s.setMeta("thr_member", { crew: { captainId: id, taskKey: "P-1" } });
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
 INSERT INTO task_owners(captain_id,task_id,task_key,source,recorded_at) VALUES('${id}','task','P-1','claimed',1);
 INSERT INTO issue_threads(thread_id,task_id,task_key,captain_id,source,attached_at,updated_at) VALUES('thr_member','task','P-1','${id}','dispatch',1,1);
 INSERT INTO crew_reports(thread_id,task_id,task_key,captain_id,notify,created_at) VALUES('thr_member','task','P-1','${id}',1,1);
 INSERT INTO pending_adoptions(thread_id,captain_id,task_key,task_id) VALUES('thr_other','${id}','P-2',NULL);
 INSERT INTO notices(key,first_seen) VALUES('health:${id}:123',1);
 CREATE TRIGGER fail_move BEFORE UPDATE ON asks BEGIN SELECT RAISE(ABORT,'reject move'); END;`);
  const preview = await move("Plugins", "--dry-run");
  for (const s of ["thr_member", "section", "Remove old captain metadata"])
    expect(preview.stdout).toContain(s);
  expect(host.threads.size).toBe(2);
  expect(store.modelMove(id)).toBeNull();
  expect(host.threads.get("thr_member")?.parentThreadId).toBe(id);
  await s.moveErr("reject move");
  expect(store.captain(id)).toBeTruthy();
  expect(host.threads.get(id)?.archivedAt).toBeNull();
  db.exec("DROP TRIGGER fail_move");
  host.archiveFails.add(id);
  await s.moveErr("archive");
  const next = store.modelMove(id)!.successor;
  expect(registry.get(next)?.name).toBe("Plugins");
  expect(store.hiddenCaptainIds()).toEqual([next]);
  expect(host.threads.get("thr_member")).toMatchObject({
    parentThreadId: next,
    parentNotifications: "stuck",
  });
  expect(await s.getMeta("thr_member")).toMatchObject({
    crew: { captainId: next, taskKey: "P-1" },
  });
  const tables =
    "captain_repos crew_roles asks notes last_seen crew_rules fallbacks served_instructions routines task_owners issue_threads crew_reports pending_adoptions";
  for (const table of tables.split(" ")) {
    const all = db.prepare(`SELECT captain_id FROM ${table}`).all();
    expect(all.length, table).toBeGreaterThan(0);
    expect(all, table).toEqual(all.map(() => ({ captain_id: next })));
  }
  expect(db.prepare("SELECT key FROM notices WHERE key=?").get(`health:${next}:123`)).toBeTruthy();
  // A leftover row of the removed table stays as it is.
  expect(db.prepare("SELECT thread_id FROM captain_icons").all()).toEqual([{ thread_id: id }]);
  const file = join(host.storageRoot, next, "binary");
  expect(readFileSync(file)).toEqual(bytes);
  writeFileSync(file, "new");
  const remaining = await move(id, "--dry-run");
  expect(remaining.stdout).toContain("Archive " + id);
  expect(remaining.stdout).not.toMatch(/Spawn|Copy|Rebind|Remove old captain metadata/);
  expect(db.prepare("SELECT * FROM last_seen").get()).toEqual({
    captain_id: next,
    client: "desktop",
    at: 1,
  });
  host.archiveFails.clear();
  await s.moveOk();
  expect(readFileSync(file, "utf8")).toBe("new");
  expect(host.threads.get(id)?.archivedAt).toBeTruthy();
  expect(releasedFor(host, next)).toHaveLength(1);
  expect(host.sdkCalls("threads.spawn")[1]).toMatchObject({
    environment: { type: "reuse", environmentId: "env_mac" },
    providerId: "codex",
    model: "gpt-6.3-astra",
    reasoningLevel: "medium",
    prompt: expect.stringContaining("bb captain status --all"),
  });
});

test("a busy Captain is never moved, and a failed release retries only the recorded message", async () => {
  const options = { queueSendDown: true };
  const { host, id, moveOk, moveErr, abort, store } = await switchSession(options);
  await moveErr("idle");
  expect(host.threads.size).toBe(1);
  host.queued.delete(id);
  await moveErr("claimed");
  const next = store.pendingDelivery(id)!.successor;
  expect(host.threads.get(id)?.archivedAt).toBeTruthy();
  expect(
    (await host.runCli([...SWITCH_ARGS.map((a) => (a === "medium" ? "high" : a)), "Plugins"]))
      .stderr,
  ).toContain("pending switch");
  expect(store.modelMove(id)).toBeNull();
  const reopened = openStore(host.bb);
  expect(reopened.holdsDispatch(next)).toBe(true);
  expect(reopened.pendingDelivery(id)?.successor).toBe(next);
  expect((await abort()).stderr).toContain("already committed");
  options.queueSendDown = false;
  await moveOk();
  expect(store.pendingDelivery(next)).toBeNull();
  expect(host.threads.size).toBe(2);
  expect(host.released).toEqual([
    expect.objectContaining({ threadId: next, registered: true, marked: true }),
  ]);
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

test("Drive writes and tells cannot race the snapshot", async () => {
  const { host, captainId, crew, run, move } = await withCrew();
  const [copying, resume] = [deferred(), deferred()];
  host.projectRead.wait = async () => {
    copying.resolve();
    await resume.promise;
  };
  const moving = move();
  await copying.promise;
  host.projectRead.wait = undefined;
  const write = await run(["drive", "write", "crew/test", "--content", "test"], crew);
  const tell = await run(["tell", "BBP-1", "--message", "hello"], captainId);
  resume.resolve();
  await moving;
  expect(write.stderr).toContain("Captain is moving");
  expect(tell.stderr).toContain("Captain is moving");
});

test("an in-flight report prevents the switch", async () => {
  const { host, captainId, crew, run, move } = await withCrew();
  const [posting, resume] = [deferred(), deferred()];
  host.tasks.onComment = async () => {
    posting.resolve();
    await resume.promise;
  };
  const report = run(["report", "BBP-1", "--body", "Final: ok"], crew);
  await posting.promise;
  const result = await move();
  resume.resolve();
  await report;
  expect(result.stderr).toContain("in flight");
  expect(host.threads.get(captainId)?.archivedAt).toBeNull();
});

test("a pre-bind retry discards the previous Drive snapshot", async () => {
  const { host, id, move, moveOk, store } = await switchSession();
  const db = host.bb.storage.database();
  const dir = join(host.storageRoot, id);
  writeFileSync(join(dir, "old"), "obsolete");
  db.exec(
    "CREATE TRIGGER fail_move BEFORE UPDATE ON captains BEGIN SELECT RAISE(ABORT,'reject move'); END;",
  );
  expect((await move()).exitCode).toBe(1);
  const next = store.modelMove(id)!.successor;
  db.exec("DROP TRIGGER fail_move");
  renameSync(join(dir, "old"), join(dir, "new"));
  await moveOk();
  expect(existsSync(join(host.storageRoot, next, "old"))).toBe(false);
  expect(readFileSync(join(host.storageRoot, next, "new"), "utf8")).toBe("obsolete");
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

test("a failed cutover holds routine fires and crew reports until retry", async () => {
  const { host, captainId, crew, run, move } = await withCrew();
  const { store } = host.server;
  const [r, off] = store.routinesOf(captainId);
  const enabled = host.automations.rows.get(r!.automationId!)!;
  const disabled = host.automations.rows.get(off!.automationId!)!;
  disabled.enabled = false;
  host.sdkFailing.add("threads.update");
  await move();
  expect(enabled.enabled).toBe(false);
  const plan = await move("--dry-run");
  expect(plan.stdout).toContain("Resume routine " + r!.id);
  expect(plan.stdout).not.toContain("Resume routine " + off!.id);
  expect(plan.stdout).not.toContain("Pause routine");
  await expect(fireRoutine(host, r!.id, r!.automationId!)).rejects.toThrow("Captain is moving");
  expect((await run(["report", "BBP-1", "--body", "Final: ok"], crew)).stderr).toContain(
    "Captain is moving",
  );
  host.sdkFailing.clear();
  expect((await move()).exitCode).toBe(0);
  expect(enabled.enabled).toBe(true);
  expect(disabled.enabled).toBe(false);
});

test("busy crew, queued crew and pending report deliveries block a switch", async () => {
  const { host, captainId, crew, run, move } = await withCrew();
  host.updateThread(crew, { status: "active" });
  expect((await move()).stderr).toContain(crew);
  host.updateThread(crew, { status: "idle", queuedWork: "waiting" });
  expect((await move()).stderr).toContain(crew);
  host.updateThread(crew, { queuedWork: "none" });
  host.sendFails.add(captainId);
  await run(["report", "BBP-1", "--body", "Final: ok"], crew);
  expect((await move()).stderr).toContain("in flight");
  expect(host.threads.size).toBe(2);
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

test("missing pre-bind row is recreated and verified before release", async () => {
  const { host, next, moveOk } = await beforeBinding();
  host.queued.delete(next);
  await moveOk();
  expect(host.sdkCalls("threads.send").at(-1)).toMatchObject({
    model: "gpt-6.3-astra",
    reasoningLevel: "medium",
    sendAt: expect.any(Number),
  });
  expect(releasedFor(host, next)).toHaveLength(1);
});

test.each(["prebind", "edited", "replaced"] as const)(
  "rejects a %s continuation mismatch",
  async (stage) => {
    const options = { queueSendDown: false };
    const { host, id, move, store } = await switchSession(options);
    host.addThread({ id: "thr_child", parentThreadId: id, status: "idle" });
    if (stage === "prebind") host.sdkFailing.add("projects.get");
    else options.queueSendDown = true;
    expect((await move()).exitCode).toBe(1);
    const next =
      stage === "prebind" ? store.modelMove(id)!.successor : store.pendingDelivery(id)!.successor;
    const row = host.queued.get(next)![0]!;
    options.queueSendDown = false;
    if (stage === "replaced") row.id = "qm_other";
    else row.content[0]!.text = "unrelated message";
    host.sdkFailing.clear();
    expect((await move()).exitCode).toBe(1);
    expect(host.threads.get(id)?.archivedAt === null).toBe(stage === "prebind");
    expect(host.released.some((r) => r.threadId === next)).toBe(false);
  },
);

test("preview skips an expired paused one-shot", async () => {
  const { host, id, move, store } = await switchSession();
  const owner = store.captain(id)!;
  const at = host.now() + 3600000;
  const routine = await host.server.routines.create(
    { threadId: id, name: owner.name, homeProjectId: owner.homeProjectId },
    { name: "Once", instruction: "Check", schedule: { at } },
  );
  host.sdkFailing.add("projects.get");
  await move();
  host.sdkFailing.clear();
  host.setNow(at + 1);
  const plan = await move(id, "--dry-run");
  expect(plan.stdout).toContain("Skip expired one-shot " + routine.id);
  expect(plan.stdout).not.toContain("Resume routine " + routine.id);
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
      id,
      JSON.stringify({ drive }),
    );
    const initial = store.routinesOf(id);
    const disabled = s.auto(initial[0]!);
    disabled.enabled = false;
    db.exec(
      `INSERT INTO asks(id,captain_id,kind,text,detail,asked_at,message_seq) VALUES('a','${id}','decision','q','d',1,31)`,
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
        .get(id),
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
      captain_id: id,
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

test("interrupted abort is resumable and cannot resume a forward cutover", async () => {
  const { host, next, moveErr, abort, store } = await beforeBinding();
  host.archiveFails.add(next);
  expect((await abort()).exitCode).toBe(1);
  await moveErr("Repeat --abort");
  host.archiveFails.clear();
  expect((await abort()).exitCode).toBe(0);
  expect(store.modelMove(next)).toBeNull();
  expect(host.threads.get(next)?.archivedAt).toBeTruthy();
});

test("post-archive retry replaces a missing target and keeps its previous pause state", async () => {
  const { host, id, move, moveOk, auto, store } = await switchSession();
  const [enabled, disabled] = store.routinesOf(id);
  auto(disabled!).enabled = false;
  host.automations.failNext.add("automations_resume");
  expect((await move()).exitCode).toBe(1);
  expect(host.threads.get(id)?.archivedAt).toBeTruthy();
  for (const row of [enabled!, disabled!]) host.automations.rows.delete(row.automationId!);
  await moveOk();
  for (const row of [enabled!, disabled!])
    expect(auto(store.routine(row.id)!)?.enabled).toBe(row === enabled);
});

test("an unrepairable target cannot trap the source during abort", async () => {
  const { host, id, abort, auto, store } = await beforeBinding();
  const [lost, other] = store.routinesOf(id);
  host.automations.rows.delete(lost!.automationId!);
  host.automations.refuseCreate = "schedule service refused";
  const result = await abort();
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toContain(lost!.id);
  expect(store.isMoving(id)).toBe(false);
  expect(auto(other!)?.enabled).toBe(true);
});

test("preflight lists every live and archived blocker without writing, then rechecks at binding", async () => {
  const { host, id, addMember, move, store, registry } = await switchSession();
  const db = host.bb.storage.database();
  const empty = {
    activeBackgroundAgentCount: 0,
    activeBackgroundCommandCount: 0,
    activeWorkflowCount: 0,
    activePlanModeCount: 0,
  };
  const keys = Object.keys(empty);
  for (let i = 0; i < 6; i++)
    addMember("thr_busy" + i, {
      archivedAt: i >= 3 ? 1 : null,
      activity: { ...empty, [keys[i % 4]!]: i + 1 },
      queuedWork: i === 4 ? "failed" : i === 5 ? "waiting" : "none",
    });
  const insert = `INSERT INTO write_intents VALUES('op','key','create_task','${id}','org','team',NULL,'sender',NULL,'author','hash','{}','pending',NULL,NULL,1,1)`;
  db.exec(
    `${insert}; INSERT INTO crew_reports(thread_id,task_id,task_key,captain_id,notify,created_at,delivery_state) VALUES('thr_busy0','task','P-1','${id}',1,1,'pending')`,
  );
  const changes = () => db.prepare("SELECT total_changes() AS n").get();
  const before = changes();
  const dry = await move(id, "--dry-run", "--json");
  const blockers = JSON.parse(dry.stdout!).results[0].blockers;
  expect(blockers).toHaveLength(8);
  const live = await move();
  for (let i = 0; i < 6; i++) {
    const threadId = "thr_busy" + i;
    expect(blockers).toContainEqual(
      expect.objectContaining({
        threadId,
        archived: i >= 3,
        status: "idle",
        [keys[i % 4]!]: i + 1,
      }),
    );
    expect(live.stderr).toContain(`bb thread show ${threadId} --json`);
    expect(live.stderr).toContain(`${keys[i % 4]}=${i + 1}`);
  }
  for (const condition of [
    "queuedWork=waiting",
    "queuedWork=failed",
    "write_intents=1",
    "crew_reports=1",
  ])
    expect(live.stderr).toContain(condition);
  expect(changes()).toEqual(before);
  expect(host.threads.size).toBe(7);
  db.exec("DELETE FROM write_intents; DELETE FROM crew_reports");
  host.updateThread("thr_busy0", { activity: empty });
  expect((await move()).stderr?.match(/bb thread show/gu)).toHaveLength(5);
  for (let i = 1; i < 6; i++)
    host.updateThread("thr_busy" + i, { activity: empty, queuedWork: "none" });
  db.exec(`CREATE TRIGGER inject AFTER INSERT ON model_moves BEGIN ${insert}; END;`);
  expect((await move()).stderr).toContain("write_intents=1");
  expect(registry.byName("Plugins")?.threadId).toBe(id);
  expect(store.modelMove(id)?.message).toBeNull();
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
  expect((await host.server.routines.view(store.routine("r52")!)).drivePreview).toBe(
    "Read drive:briefs/foo.md",
  );
});

test.each(["active", "paused", "enabled during copy"])(
  "standalone Drive root in a routine that is %s",
  async (mode) => {
    const { host, id, store, auto, move, registry } = await switchSession();
    const row = store.routinesOf(id)[0]!;
    const root = join(host.storageRoot, id);
    const instruction = `cd "${root}" && cat NOTES.md`;
    setRoutineInstruction(host, row.id, instruction);
    const automation = auto(row);
    automation.enabled = mode === "active";
    if (mode === "enabled during copy")
      host.projectRead.wait = async () => {
        automation.enabled = true;
      };
    const dry = JSON.parse((await move(id, "--dry-run", "--json")).stdout!).results[0];
    expect(dry.blockers).toHaveLength(mode === "active" ? 1 : 0);
    expect(JSON.stringify(dry)).toContain("drive:.");
    const result = await move();
    expect(result.exitCode, result.stderr).toBe(mode === "paused" ? 0 : 1);
    expect(mode === "paused" ? result.stdout : result.stderr).toContain('cd "drive:."');
    expect(registry.byName("Plugins")?.threadId === id).toBe(mode !== "paused");
    expect(store.routine(row.id)?.instruction).toBe(instruction);
    if (mode === "enabled during copy") {
      expect(result.stderr).toContain("--abort");
      expect(store.modelMove(id)?.message).toBeNull();
    }
  },
);

test("preview follows chained ownership and drops only the aborted move", async () => {
  const { host, id, store } = await switchSession();
  const b = "thr_second",
    c = "thr_third";
  const root = (key: string) => join(host.storageRoot, key);
  const other = root("thr_other") + "/b";
  const row = store.routinesOf(id)[0]!;
  setRoutineInstruction(host, row.id, `Read ${root(id)}/a ${root(b)}/b ${root(c)}/c ${other}`);
  const preview = () => host.server.routines.drivePreview(store.routine(row.id)!).drivePreview;
  expect(preview()).toBe(`Read drive:a ${root(b)}/b ${root(c)}/c ${other}`);
  store.startMove(id, b, "{}", []);
  store.bindMove(id, b, "held", root(b));
  store.finishMove(id, "commit");
  store.startMove(b, c, "{}", []);
  store.bindMove(b, c, "held", root(c));
  expect(preview()).toBe(`Read drive:a drive:b drive:c ${other}`);
  store.bindMove(c, b, null, root(b));
  store.finishMove(b, "abort");
  expect(store.predecessorIds(b)).toEqual([id]);
  expect(store.predecessorIds(c)).toEqual([]);
  expect(preview()).toBe(`Read drive:a drive:b ${root(c)}/c ${other}`);
});

/** A task on review round 1 with a fixed and an open finding, its crew idle. */
async function reviewed() {
  const { host, captainId, run, key } = await reviewTask();
  const patch = {
    ...checks,
    findings: [finding("F1"), finding("F2")],
    dispositions: { F1: "fixed" },
  };
  const update = (captain: string, data: unknown) =>
    run(["round", "update", key, "--head", H1, "--data", JSON.stringify(data)], captain);
  expectCliOk(await update(captainId, patch));
  for (const thread of host.threads.values())
    if (thread.parentThreadId === captainId) host.updateThread(thread.id, { status: "idle" });
  const show = async (captain: string) => {
    const result = await run(["round", "show", key, "--json"], captain);
    expectCliOk(result);
    const { captainId: owner, ...round } = parseCliJson(result.stdout).results[0]!;
    expect(owner).toBe(captain);
    return round;
  };
  const move = () => host.runCli([...SWITCH_ARGS, captainId]);
  const before = await show(captainId);
  expect(before).toMatchObject({ round: 1, currentSha: H1, dispositions: { F1: {} } });
  return {
    host,
    captainId,
    update,
    show,
    move,
    before,
    abort: () => host.runCli(["switch-model", "--captain", captainId, "--abort"]),
    /** Stop a move after ownership changed hands; returns the successor. */
    async interrupt() {
      host.archiveFails.add(captainId);
      expect((await move()).exitCode).toBe(1);
      host.archiveFails.clear();
      const pending = host.server.store.modelMove(captainId)!;
      expect(pending.message).toBeTruthy();
      return pending.successor;
    },
    owners: () =>
      host
        .database()
        .prepare<[], { id: string }>("SELECT DISTINCT captain_id AS id FROM review_rounds")
        .all()
        .map(({ id }) => id),
  };
}

async function reviewTask() {
  const v2 = new V2Fake();
  const task = v2.tasks[0]!;
  task.description = "Target branch: main\nRemote: yes";
  const s = await v2Session({
    v2,
    shipData: makeShipProvider({
      readBranchHead: async (_, branch) => (branch === "main" ? "b".repeat(40) : H1),
    }),
  });
  writeDrive(s.host, s.captainId, `repos/${task.key.split("-")[0]}.md`, "Repo: org/a");
  const impl = await s.dispatch(task.key);
  s.host.updateThread(impl, { environmentBranchName: "feature" });
  await s.dispatch(task.key, "Review");
  return { ...s, key: task.key };
}

test("review rounds follow a move and its abort", async () => {
  const { captainId, host, abort, before, interrupt, move, owners, show, update } =
    await reviewed();
  const first = await interrupt();
  expect(owners()).toEqual([first]);
  expectCliOk(await abort());
  expect(owners()).toEqual([captainId]);
  expect(await show(captainId)).toEqual(before);

  expectCliOk(await move());
  const next = host.server.registry.byName("Plugins")!.threadId;
  expect(next).not.toBe(captainId);
  expect(owners()).toEqual([next]);
  expect(await show(next)).toEqual(before);
  expectCliOk(await update(next, { dispositions: { F2: "fixed" } }));
  expect(await show(next)).toMatchObject({ round: 1, dispositions: { F1: {}, F2: {} } });
});

test.each(
  (["unbound", "bound", "bound without its rounds"] as const).flatMap((stage) =>
    (["commit", "abort"] as const).map((outcome) => [stage, outcome] as const),
  ),
)("a reload during a move that is %s, then %s, leaves one owner", async (stage, outcome) => {
  const s = await reviewed();
  const { captainId, host, owners } = s;
  const db = host.database();
  if (stage === "unbound") {
    host.sdkFailing.add("projects.get");
    expect((await s.move()).exitCode).toBe(1);
    host.sdkFailing.clear();
    expect(host.server.store.modelMove(captainId)?.message).toBeNull();
    // An earlier move left the rounds one id further back.
    db.prepare("INSERT INTO captain_predecessors VALUES(?,'thr_former')").run(captainId);
    db.exec("UPDATE review_rounds SET captain_id='thr_former'");
  } else {
    await s.interrupt();
    if (stage === "bound without its rounds")
      db.prepare("UPDATE review_rounds SET captain_id=?").run(captainId);
  }
  const next = host.server.store.modelMove(captainId)!.successor;
  await host.reload();
  expect(owners()).toEqual([stage === "unbound" ? captainId : next]);
  expectCliOk(await (outcome === "commit" ? s.move() : s.abort()));
  const owner = outcome === "commit" ? next : captainId;
  expect(owners()).toEqual([owner]);
  expect(await s.show(owner)).toEqual(s.before);
});

test("every table with a Captain id column moves or is a deliberate exception", async () => {
  const exceptions = {
    // A queue for archived Captains, keyed with held_routine_events. An archived Captain
    // cannot move, and a pause meant for an old id must not pause the successor's routines.
    held_pauses: "captain_id",
    // The successor's Drive is a copy whose files are new, so its first purge is due 3 days after.
    drive_purges: "captain_id",
  };
  const host = await captainHost();
  const columns = host
    .database()
    .prepare<[], { name: string; col: string }>(
      `SELECT t.name, c.name AS col FROM sqlite_master t, pragma_table_info(t.name) c
       WHERE t.type = 'table' AND (c.name = 'captain' OR c.name LIKE '%captain%id%') ORDER BY 1`,
    )
    .all();
  const moved = Object.fromEntries(OWNER_TABLES.map((table) => [table, "captain_id"]));
  expect(Object.fromEntries(columns.map(({ name, col }) => [name, col]))).toEqual({
    ...moved,
    ...exceptions,
  });
});
