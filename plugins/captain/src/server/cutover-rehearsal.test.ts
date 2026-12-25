import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  captainSession,
  fireRoutine as fireCaptainRoutine,
  queuedRow,
  seedIssueThread,
  writeDrive,
  type CaptainHost,
} from "../../test/test-host.ts";
import {
  excludedEntry,
  migratedEntry,
  migrationManifest,
  refusal,
  runPasses,
  task,
  uuid,
  V2Fake,
} from "../../test/tasks-v2-fake.ts";
import { MIGRATIONS } from "./store.ts";

const key = "BBPLUGINS-1";
const history = '\n> BBPLUGINS-1\n~~~md\nBBPLUGINS-1\n~~~\n```\nBBPLUGINS-1\n```\n"BBPLUGINS-1"\n';
const original = `${key} /plugins/scott-tasks/tasks/task/${key} file_1 BAD-9 BBPLUGINS-2${history}`;
const expected = `BBP-3 ${task(3).url} ${uuid(8)} BAD-9 BBPLUGINS-2${history}`;
const makeEvents = (text: string) =>
  Array.from({ length: 201 }, (_, i) => ({ type: "message", createdAt: i, data: { text } }));
const shipJson = (head: string) =>
  `{"head":"${head}","path":"direct","targetBranch":"main","pr":null,"verdict":"passed","reviewRounds":null,"commitsTruncated":false,"filesTruncated":false,"totalAdditions":0,"totalDeletions":0,"checks":{"status":"none","passed":0,"pending":0,"failed":0,"total":0,"items":[]},"checksCapturedAt":null,"checksStale":false,"headMoved":null,"unavailableReason":null,"diffAvailable":true,"mergeBase":null,"repo":null,"crewBranch":null,"note":null,"commits":[],"files":[]}`;
const routineOf = (host: CaptainHost) =>
  host.server.store.allRoutines().find((r) => r.automationId)!;
const fireRoutine = (host: CaptainHost) => {
  const r = routineOf(host);
  return fireCaptainRoutine(host, r.id, r.automationId!);
};
const exportTask = (
  id: string,
  taskKey: string,
  projectKey: string,
  title: string,
  status = "todo",
  aliases: string[] = [],
) => ({ id, key: taskKey, projectKey, aliases, parentId: null, title, status });
const sent = (host: CaptainHost, match: string, tid?: string) =>
  host.sent.filter((s) => (!tid || s.threadId === tid) && s.text.includes(match));

async function abortOn(host: CaptainHost, when: string, msg: string, fn: () => Promise<unknown>) {
  host.database().exec(`CREATE TRIGGER tmp BEFORE ${when} BEGIN SELECT RAISE(ABORT,'${msg}'); END`);
  try {
    await fn();
  } finally {
    host.database().exec("DROP TRIGGER tmp");
  }
}

async function fixture(extra = 0) {
  const v2 = new V2Fake();
  const { host, captainId, dispatch, as } = await captainSession({
    v2,
    tasks: [key],
    pokeDebounceMs: 60000,
  });
  const id = host.tasks.tasks[0]!.id;
  const thread = await dispatch(key);
  host.updateThread(thread, { status: "idle", title: "Old title" });
  const db = () => host.server.store.cutover;
  const sql = host.bb.storage.database();
  const head = "a".repeat(40);
  sql
    .prepare(
      "INSERT INTO asks(id,captain_id,kind,task_key,text,detail,asked_at,head,ship_data) VALUES('a1',?,'ship',?,'ship','',1,?,?),('a2',?,'access',?,'question','',2,NULL,NULL)",
    )
    .run(captainId, key, head, shipJson(head), captainId, key);
  sql
    .prepare("UPDATE routines SET instruction=? WHERE seq=(SELECT min(seq) FROM routines)")
    .run(original);
  const ownerStmt = sql.prepare(
    "INSERT INTO task_owners(captain_id,task_id,task_key,source,recorded_at) VALUES(?,?,?,'claimed',1)",
  );
  const addOwner = (taskId: string, taskKey: string) => ownerStmt.run(captainId, taskId, taskKey);
  const reportStmt = sql.prepare(
    "INSERT INTO crew_reports(thread_id,task_id,task_key,comment_id,notify,created_at,delivery_state,delivery_attempts) VALUES(?,?,?,?,1,?,'delivered',1)",
  );
  const addReport = (taskId: string, taskKey: string, commentId: string, at = 2) =>
    reportStmt.run(thread, taskId, taskKey, commentId, at);
  const addRepo = (bbId: string, projectKey: string) =>
    host
      .database()
      .prepare(
        "INSERT INTO captain_repos(captain_id,bb_project_id,tasks_project_key) VALUES(?,?,?)",
      )
      .run(captainId, bbId, projectKey);
  addOwner("closed", "BBPLUGINS-2");
  addReport(id, key, "legacy-report", 1);
  const others = Array.from({ length: extra }, (_, i) => host.addTask("BBPLUGINS-" + (i + 10)));
  for (const t of others) addOwner(t.id, t.key);
  const old = exportTask(id, key, "BBPLUGINS", "Rehearsal", "todo", ["OLD-1"]);
  const page = [
    old,
    exportTask("closed", "BBPLUGINS-2", "BBPLUGINS", "Rehearsal", "done"),
    ...others.map((t) => exportTask(t.id, t.key, "BBPLUGINS", "Rehearsal")),
  ];
  const deps = JSON.parse((await as(["migrate", "inventory", "--json"])).stdout).dependencies;
  const { raw, digest, manifest } = migrationManifest([page], [], deps);
  manifest.tasks = [
    migratedEntry(id, key, old.projectKey, 3, {
      aliases: old.aliases,
      comments: [{ legacyCommentId: "legacy-report", commentId: uuid(6), origin: "proven" }],
      files: [{ legacyFileId: "file_1", attachmentId: uuid(8) }],
    }),
    excludedEntry("closed", "BBPLUGINS-2", old.projectKey, digest, 1, 1),
    ...others.map((t, i) => migratedEntry(t.id, t.key, old.projectKey, i + 100)),
  ];
  const path = (p: string) => join(host.storageRoot, captainId, p);
  const read = (p: string) => readFileSync(path(p), "utf8");
  const put = (p: string, v: string) => writeDrive(host, captainId, p, v);
  for (const p of ["NOTES.md", "CREW.md", "CAPTAIN.md", "briefs/t.md", "repos/BBPLUGINS.md"])
    put(p, original);
  put("crew/bbplugins-1-steps.json", '{"key":"BBPLUGINS-1"}');
  const args = [
    "--manifest",
    put("manifest", JSON.stringify(manifest)),
    "--export",
    put("export", raw),
  ];
  const run = (name: string, ...opts: string[]) =>
    as(["migrate", name, ...(["apply", "dry-run"].includes(name) ? args : opts), "--json"]);
  const ok = async (name: string, ...opts: string[]) => {
    const res = await run(name, ...opts);
    expect(res.exitCode, res.stdout + res.stderr).toBe(0);
    return JSON.parse(res.stdout);
  };
  const out = async (name: string, text: string, ...opts: string[]) =>
    expect((await run(name, ...opts)).stdout).toContain(text);
  const freeze = async (on: boolean) =>
    expect((await as(["maintenance", on ? "on" : "off"])).exitCode).toBe(0);
  const answer = () =>
    sql.exec("UPDATE asks SET answer='saved',answered_by='user',answered_at=3 WHERE id='a2'");
  const meta = () => host.metadata.get(thread + " captain");
  const before = structuredClone(meta());
  const restore = () => {
    expect(meta()).toEqual(before);
    expect(host.threads.get(thread)?.title).toBe("Old title");
    expect(read("repos/BBPLUGINS.md")).toBe(original);
    expect(read("crew/bbplugins-1-steps.json")).toBe('{"key":"BBPLUGINS-1"}');
    expect(existsSync(path("repos/BBP.md"))).toBe(false);
    expect(read("NOTES.md")).toBe(original);
    expect(db().routines(captainId)[0]?.instruction).toBe(original);
  };
  const patchManifest = (opts: {
    extraPage?: Record<string, unknown>[];
    extraTasks?: (digest: string, pageLength: number) => unknown[];
    mutateTasks?: (tasks: any[]) => void;
  }) => {
    const manifest = JSON.parse(read("manifest"));
    const page = [...JSON.parse(read("export").trim()).tasks, ...(opts.extraPage ?? [])];
    const updated = migrationManifest([page], [], manifest.dependencies);
    for (const t of manifest.tasks)
      if (t.status === "excluded") t.archiveLocator.exportDigest = updated.digest;
    opts.mutateTasks?.(manifest.tasks);
    updated.manifest.tasks = [
      ...manifest.tasks,
      ...(opts.extraTasks?.(updated.digest, page.length) ?? []),
    ];
    writeFileSync(path("manifest"), JSON.stringify(updated.manifest));
    writeFileSync(path("export"), updated.raw);
  };
  return {
    host,
    captainId,
    db,
    sql,
    thread,
    v2,
    run,
    ok,
    out,
    freeze,
    answer,
    meta,
    restore,
    path,
    read,
    addOwner,
    addReport,
    addRepo,
    patchManifest,
  };
}

type Fix = Awaited<ReturnType<typeof fixture>>;
const toV2 = async (f: Fix) => {
  await f.freeze(true);
  await f.ok("apply");
  await f.ok("switch", "--mode", "v2");
  await f.host.reload();
};
const cycleRollback = async (f: Fix) => {
  await f.ok("apply");
  await f.ok("rollback");
  await f.freeze(false);
};
const expectResumed = async (ok: Fix["ok"], id: string) => {
  expect((await ok("recover")).resumed).toEqual([id]);
  expect((await ok("recover")).resumed).toEqual([]);
};
const freezeAndSkip = async (f: Fix) => {
  await f.freeze(true);
  f.answer();
  const r = routineOf(f.host);
  for (let i = 0; i < 2; i++) expect((await fireRoutine(f.host)).state).toBe("skipped");
  return r;
};

test.each([1, 2])("four stages from a fresh legacy Captain %i", async () => {
  expect(MIGRATIONS).toHaveLength(58);
  const f = await fixture();
  const { host, captainId, thread, db, v2, ok, out, freeze, meta, read, run } = f;
  expect(await ok("inventory")).toMatchObject({
    drained: true,
    dependencies: expect.arrayContaining([expect.objectContaining({ kind: "ship_work" })]),
  });
  expect((await run("apply")).exitCode).not.toBe(0);
  const r = await freezeAndSkip(f);
  expect((await ok("dry-run")).results[0].warnings.join()).toContain("BAD-9");
  await ok("apply");
  expect(read("repos/BBP.md")).toBe(expected);
  expect(read("crew/bbp-3-steps.json")).toContain("BBP-3");
  expect(meta()).toMatchObject({ crew: { issueId: uuid(3), issueKey: "BBP-3", taskKey: key } });
  expect(host.threads.get(thread)?.title).toBe("BBP-3 · Rehearsal");
  expect(db().routines(captainId)[0]?.instruction).toBe(expected);
  await ok("switch", "--mode", "v2");
  await host.reload();
  expect(host.server.store.native).toBe(true);
  v2.calls.length = 0;
  expect(await ok("canary")).toMatchObject({
    teams: 1,
    ships: 1,
    reports: 1,
    migrated: 1,
    excluded: 1,
    held: 1,
  });
  expect(v2.calls).toContain("v2ListTasks");
  expect(v2.calls).toContain("v2ListComments");
  expect(v2.calls).not.toContain("v2GetTask");
  expect(v2.calls).not.toContain("v2GetComment");
  v2.tasks[0]!.url = "https://linear.app/team/issue/WRONG-1";
  await out("canary", "canonical issue mismatch");
  v2.tasks[0]!.url = task(3).url;
  expect(v2.calls.every((m) => /^(version|v2Get|v2List)/u.test(m))).toBe(true);
  await freeze(false);
  await expectResumed(ok, r.id);
  expect(sent(host, "--issue " + uuid(3)).filter((s) => s.text.includes("Refresh"))).toHaveLength(
    2,
  );
  expect(sent(host, "freeze-refused")).toHaveLength(1);
  await runPasses(host, 2);
  expect(host.server.store.heldComments()).toEqual([]);
  expect(v2.callsOf("v2CreateComment")).toHaveLength(1);
  await freeze(true);
  await out("rollback", "rollback window closed");
  await out("switch", "rollback window closed", "--mode", "v1");
});
test("every external acknowledgement can be lost in either direction", async () => {
  const f = await fixture();
  const { host, db, ok, out, run, freeze, restore, thread } = f;
  const r = await freezeAndSkip(f);
  for (const name of ["apply", "rollback"]) {
    const sql = host.database();
    const state = name === "apply" ? "applied" : "reverted";
    const mk = (extra = "") =>
      `CREATE TRIGGER interrupt BEFORE UPDATE OF state ON cutover_steps WHEN NEW.state='${state}' AND OLD.state<>'${state}'${extra} BEGIN SELECT RAISE(ABORT,'interrupt'); END`;
    sql.exec(mk());
    let count = 0;
    for (;;) {
      const res = await run(name);
      if (!res.exitCode) break;
      expect(res.stdout).toContain("interrupt");
      const step = db()
        .steps()
        .find((s) => s.writing);
      expect(step).toBeDefined();
      sql.exec("DROP TRIGGER interrupt;" + mk(` AND NEW.seq<>${step!.seq}`));
      count++;
    }
    expect(count).toBe(db().steps().length);
    sql.exec("DROP TRIGGER interrupt");
    if (name === "apply") {
      await abortOn(host, "UPDATE OF tasksMode ON cutover_state", "stopflip", () =>
        out("switch", "stopflip", "--mode", "v2"),
      );
      await ok("switch", "--mode", "v2");
      await host.reload();
      await abortOn(host, "UPDATE ON cutover_recoveries", "lost ack", () =>
        out("recover", "lost ack"),
      );
      const notice = host.sent.at(-1)!;
      host.sendFails.add(thread);
      expect((await run("recover")).exitCode).not.toBe(0);
      host.sendFails.clear();
      await ok("recover");
      expect(
        host.sent.filter((s) => s.threadId === notice.threadId && s.text === notice.text),
      ).toHaveLength(1);
    }
  }
  expect((await ok("rollback")).quarantine).toEqual([{ issueId: uuid(3), identifier: "BBP-3" }]);
  await host.reload();
  expect(host.server.store.native).toBe(false);
  restore();
  await freeze(false);
  await expectResumed(ok, r.id);
  expect(sent(host, "Rollback to v1")).toHaveLength(2);
  await runPasses(host, 2);
  expect(host.server.store.heldComments()).toEqual([]);
  expect(host.tasks.comments.filter((c) => c.body.includes("saved"))).toHaveLength(1);
});
test("recover leaves crew the user stopped alone, tells the rest, and tells it once continued", async () => {
  const f = await fixture();
  await toV2(f);
  f.host.stopThread(f.thread);
  // Unread is not a no: the first try holds it too, and goes on.
  f.host.eventsFail.add(f.thread);
  const first = await f.ok("recover");
  expect([first.sent, first.stopped]).toEqual([[f.captainId], [f.thread]]);
  f.host.eventsFail.clear();
  expect(await f.ok("recover")).toMatchObject({ sent: [], stopped: [f.thread] });
  f.host.events
    .get(f.thread)!
    .push({ type: "client/turn/requested", createdAt: f.host.now(), data: {} });
  expect(await f.ok("recover")).toMatchObject({ sent: [f.thread], stopped: [] });
});
test("drain and intervening edits fail closed", async () => {
  const { host, thread, sql, ok, out, freeze, path, read } = await fixture();
  host.updateThread(thread, { status: "active" });
  expect((await ok("inventory")).drained).toBe(false);
  await freeze(true);
  await out("apply", "active crew");
  host.updateThread(thread, { status: "idle" });
  sql.exec("UPDATE crew_reports SET delivery_state='pending'");
  await out("apply", "crew_reports");
  sql.exec("UPDATE crew_reports SET delivery_state='delivered'");
  const comment = host.report(key, thread);
  comment.delivery.state = "pending";
  await out("apply", "notify-parent");
  comment.delivery.state = "delivered";
  await abortOn(host, "UPDATE ON cutover_steps", "stop", () => out("apply", "stop"));
  for (const [cmd, edit, revert] of [
    ["apply", "user edit", original],
    ["rollback", "second edit", expected],
  ] as const) {
    writeFileSync(path("NOTES.md"), edit);
    await out(cmd, "intervening edit");
    expect(read("NOTES.md")).toBe(edit);
    writeFileSync(path("NOTES.md"), revert);
    await ok(cmd);
  }
});
test("an incomplete apply reverses without touching unstarted edits", async () => {
  const { host, thread, ok, out, freeze, path, read, meta } = await fixture();
  await freeze(true);
  const before = structuredClone(meta());
  await abortOn(
    host,
    "UPDATE OF state ON cutover_steps WHEN NEW.state='applied' AND NEW.kind='title'",
    "lost title ack",
    () => out("apply", "lost title ack"),
  );
  writeFileSync(path("NOTES.md"), "user edit");
  await host.reload();
  await ok("rollback");
  expect(meta()).toEqual(before);
  expect(host.threads.get(thread)?.title).toBe("Old title");
  expect(read("NOTES.md")).toBe("user edit");
});
test("existing native-only evidence locks rollback even after deletion", async () => {
  const { captainId, sql, ok, out, freeze } = await fixture();
  await freeze(true);
  await ok("apply");
  sql
    .prepare(
      "INSERT INTO task_owners(captain_id,linear_issue_id,linear_issue_key,source,recorded_at) VALUES(?,?,'BBP-99','claimed',1)",
    )
    .run(captainId, uuid(99));
  await out("rollback", "rollback window closed");
  sql.exec("DELETE FROM task_owners WHERE task_id IS NULL");
  await out("switch", "rollback window closed", "--mode", "v1");
});
test("repeating maintenance on preserves the missed schedule boundary", async () => {
  const { host, freeze, db } = await fixture();
  await freeze(true);
  await fireRoutine(host);
  const pending = () => db().missedSchedules(host.server.store.maintenance().at);
  const missed = pending();
  expect(missed).toHaveLength(1);
  host.setNow(host.now() + 5000);
  await freeze(true);
  expect(pending()).toEqual(missed);
});

test("schedule catch-up reconciles a lost acknowledgement without another wake", async () => {
  const f = await fixture();
  const { host, freeze, run, ok } = f;
  await freeze(true);
  await fireRoutine(host);
  await cycleRollback(f);
  await abortOn(
    host,
    "UPDATE OF ack_at ON cutover_recoveries WHEN NEW.kind LIKE 'routine:%'",
    "lost",
    async () => expect((await run("recover")).exitCode).not.toBe(0),
  );
  const count = host.sent.length;
  await host.reload();
  expect(host.server.store.cutover.pendingRecovery().recoveries).toBe(1);
  expect(host.server.store.cutover.missedSchedules()).toHaveLength(0);
  await ok("recover");
  await ok("recover");
  expect(host.server.store.cutover.pendingRecovery().recoveries).toBe(0);
  expect(host.sent).toHaveLength(count);
});
test("schedule catch-up reconciles a lost run insert past the first page", async () => {
  const f = await fixture();
  const { host, captainId, freeze, run, ok } = f;
  await freeze(true);
  await fireRoutine(host);
  await cycleRollback(f);
  await abortOn(
    host,
    "INSERT ON routine_runs WHEN NEW.status IN ('sent','queued')",
    "lost",
    async () => expect((await run("recover")).exitCode).not.toBe(0),
  );
  const events = host.events.get(captainId)!;
  const receipt = events.pop()!;
  events.push(...makeEvents("other"), receipt);
  const count = host.sent.length;
  await host.reload();
  await ok("recover");
  await ok("recover");
  expect(host.sent.length).toBe(count);
  expect(host.server.store.cutover.missedSchedules()).toEqual([]);
});
test("a busy session with 201 prior events can retry from its saved cursor", async () => {
  const f = await fixture();
  const { host, captainId, ok, run, db } = f;
  await toV2(f);
  host.events.set(captainId, makeEvents("older"));
  host.sendFails.add(captainId);
  expect((await run("recover")).exitCode).not.toBe(0);
  const pending = db().recovery(captainId, "switch")!;
  expect(pending.after_seq).toBe(200);
  host.events.get(captainId)![0]!.data = { text: pending.message };
  host.sendFails.clear();
  await ok("recover");
  expect(
    host.sent.filter((s) => s.threadId === captainId && s.text === pending.message),
  ).toHaveLength(1);
});
test("canonical dependency keys survive a frozen inventory round trip", async () => {
  const { host, thread, meta, sql, ok, freeze, path, read } = await fixture();
  Object.assign(meta()!["crew"] as object, { taskKey: "OLD-1" });
  sql.prepare("UPDATE issue_threads SET task_key='OLD-1' WHERE thread_id=?").run(thread);
  host.tasks.tasks[0]!.formerKeys = ["OLD-1"];
  await freeze(true);
  const { dependencies } = await ok("inventory");
  expect(dependencies.filter((r: { kind: string }) => r.kind === "pending_crew")).toHaveLength(1);
  expect(JSON.stringify(dependencies)).not.toContain("OLD-1");
  writeFileSync(
    path("manifest"),
    JSON.stringify({ ...JSON.parse(read("manifest")), dependencies }),
  );
  await ok("dry-run");
  await ok("apply");
});
test("missing asks and crew IDs block inventory without invalid manifest rows", async () => {
  const { sql, ok, meta, thread } = await fixture();
  sql.exec("UPDATE asks SET task_key='BAD-9' WHERE id='a2'");
  Object.assign(meta()!["crew"] as object, { taskId: "lost", taskKey: "LOST-1" });
  const inv = await ok("inventory");
  expect(inv.drained).toBe(false);
  expect(inv.blockers).toContain("unresolved ask a2 missing task BAD-9");
  expect(inv.blockers).toContain("unresolved crew " + thread + " missing task LOST-1");
  expect(
    inv.dependencies.every(
      (r: { sourceTaskId: string; targetTaskId: string }) => r.sourceTaskId && r.targetTaskId,
    ),
  ).toBe(true);
});
test("multi-line quoted history ends at its closing quote, unmatched quotes leave active prose", async () => {
  const { freeze, ok, path, read } = await fixture();
  const text = `“History\n${key}\nends”\n`;
  writeFileSync(path("NOTES.md"), `${text}${key}\n“Unclosed\n${key}`);
  await freeze(true);
  await ok("apply");
  expect(read("NOTES.md")).toBe(`${text}BBP-3\n“Unclosed\nBBP-3`);
});
test.each(["delivered", "pending", "missing"])(
  "recovery checks actual report delivery (%s)",
  async (state) => {
    const f = await fixture();
    await f.freeze(true);
    await cycleRollback(f);
    if (state !== "missing") f.host.report(key, f.thread).delivery.state = state;
    await f.ok("recover");
    await f.ok("recover");
    expect(sent(f.host, "freeze-refused")).toHaveLength(state === "delivered" ? 0 : 1);
  },
);
test.each(["link", "report"])(
  "ignore unrelated children, scope role-only crew by %s and cap the Captain's map",
  async (source) => {
    const f = await fixture(25);
    const { host, captainId, thread, freeze, ok } = f;
    host.metadata.delete(thread + " captain");
    if (source === "report")
      host.database().prepare("DELETE FROM issue_threads WHERE thread_id=?").run(thread);
    host.addThread({ id: "thr_extra", parentThreadId: captainId, status: "active" });
    const inventory = await ok("inventory");
    expect(inventory.drained).toBe(true);
    expect(inventory.crew.map((c: { id: string }) => c.id)).toEqual([thread]);
    await toV2(f);
    await freeze(false);
    await ok("recover");
    expect(host.sent.filter((s) => s.threadId === "thr_extra")).toEqual([]);
    const notice = (id: string) => sent(host, "Refresh NOTES", id)[0]!.text;
    expect(notice(thread)).toContain("--issue " + uuid(3));
    expect(notice(thread).match(/ → /gu)).toHaveLength(1);
    expect(notice(captainId).match(/ → /gu)).toHaveLength(20);
    expect(notice(captainId)).toContain("+6 more");
  },
);
test.each([false, true])(
  "a skipped catch-up ignores the old queued wake, including when drained to history (%s)",
  async (drain) => {
    const f = await fixture();
    const { host, captainId, freeze, ok, out, db } = f;
    const r = routineOf(host);
    host.busy.add(captainId);
    expect((await fireRoutine(host)).state).toBe("queued");
    const old = host.queued.get(captainId)![0]!;
    await freeze(true);
    expect((await fireRoutine(host)).state).toBe("skipped");
    await cycleRollback(f);
    const kind = `routine:${r.id}:${db().missedSchedules()[0]!.missedRunId}`;
    for (let i = 0; i < 2; i++) {
      await out("recover", "retry skipped routine");
      expect(db().recovery(captainId, kind)).toBeUndefined();
    }
    host.busy.delete(captainId);
    host.queued.delete(captainId);
    if (drain)
      host.events.set(captainId, [
        ...(host.events.get(captainId) ?? []),
        { type: "message", createdAt: host.now(), data: { text: old.text } },
      ]);
    await expectResumed(ok, r.id);
    expect(db().recovery(captainId, kind)?.ack_at).toBeTypeOf("number");
  },
);
test.each(["prior", "failed_exhausted", "queued"])(
  "only a new pending queue row proves receipt (%s)",
  async (state) => {
    const f = await fixture();
    const { host, captainId, ok, run, db } = f;
    await toV2(f);
    const old = queuedRow("qm_old", "old", { kind: "turn" });
    host.queued.set(captainId, [old]);
    host.sendFails.add(captainId);
    expect((await run("recover")).exitCode).not.toBe(0);
    const receipt = db().recovery(captainId, "switch")!;
    expect(JSON.parse(receipt.prior_queued)).toEqual([old.id]);
    const match = queuedRow(state === "prior" ? old.id : "qm_new", receipt.message, {
      kind: "turn",
    });
    if (state === "failed_exhausted") match.state = state;
    host.queued.set(captainId, [match]);
    host.sendFails.clear();
    await ok("recover");
    expect(
      host.sent.filter((s) => s.threadId === captainId && s.text === receipt.message),
    ).toHaveLength(state === "queued" ? 0 : 1);
  },
);
test("the v1 delivery at switch survives reload and a repeated native switch", async () => {
  const { host, thread, sql, freeze, ok, db } = await fixture();
  sql.exec("DELETE FROM crew_reports");
  await freeze(true);
  await ok("apply");
  const comment = host.report(key, thread);
  expect(comment.delivery.state).toBe("delivered");
  expect(await ok("inventory")).not.toHaveProperty("snapshots");
  await ok("switch", "--mode", "v2");
  const evidence = db().legacySnapshot();
  expect(evidence).toEqual([
    {
      threadId: thread,
      taskId: host.tasks.tasks[0]!.id,
      lastNotifyingComment: {
        id: comment.id,
        createdAt: comment.createdAt,
        delivery: comment.delivery,
      },
    },
  ]);
  await host.reload();
  await ok("switch", "--mode", "v2");
  expect(db().legacySnapshot()).toEqual(evidence);
  await freeze(false);
  await ok("recover");
  expect(sent(host, "freeze-refused")).toHaveLength(0);
});
test("a legacy attachment alone restores role-only crew and Captain key maps", async () => {
  const f = await fixture();
  const { host, thread, captainId, sql, freeze, ok } = f;
  host.metadata.delete(thread + " captain");
  sql.exec("DELETE FROM issue_threads;DELETE FROM crew_reports;DELETE FROM task_owners");
  await freeze(true);
  expect((await ok("inventory")).dependencies).toContainEqual(
    expect.objectContaining({ kind: "pending_crew", sourceKey: key }),
  );
  await ok("apply");
  await ok("switch", "--mode", "v2");
  await host.reload();
  await freeze(false);
  await ok("recover");
  for (const id of [captainId, thread]) {
    const notice = sent(host, "Refresh NOTES", id)[0]!;
    expect(notice.text).toContain(`${key} → BBP-3 (--issue ${uuid(3)})`);
    expect(notice.text.match(/ → /gu)).toHaveLength(1);
  }
});
test("paired historical quotes span opaque citations and fences without leaking their quote marks", async () => {
  const { freeze, ok, path, read } = await fixture();
  const citation = `“History\n${key}\n> cited text\nends”\n`;
  const fenced = `‘Before\r\n${key}\r\n~~~\r\n’\r\n~~~\r\n${key}\r\nends’\r\n`;
  const opaque = '> “unmatched\n```\n“\n```\n`“` "“"\n';
  const input = `${citation}${key}\n${fenced}${opaque}${key}”`;
  writeFileSync(path("NOTES.md"), input);
  await freeze(true);
  await ok("apply");
  expect(read("NOTES.md")).toBe(`${citation}BBP-3\n${fenced}${opaque}BBP-3”`);
  await ok("rollback");
  expect(read("NOTES.md")).toBe(input);
});
test("inventory flags a stale closed link read-only, then the first check clears it for migration", async () => {
  const { host, captainId, ok, freeze, answer } = await fixture();
  const { store, check } = host.server;
  const threadId = "thr_closed";
  const t = host.addTask("BBPLUGINS-2", { id: "closed", status: "done" });
  host.attach(t.id, threadId, "Implement");
  host.tasks.taskThreads.find((r) => r.threadId === threadId)!.liveStatus = "archived";
  seedIssueThread(store, captainId, {
    threadId,
    taskId: t.id,
    taskKey: t.key,
    liveStatus: "idle",
    role: null,
    rung: null,
    presetName: null,
    attachedAt: 1,
    updatedAt: 1,
  });
  const before = store.cutover.inventory();
  expect((await ok("inventory")).blockers).toContain(
    "stale issue_threads live_status thr_closed (local=idle, tasks=archived)",
  );
  expect(store.cutover.inventory()).toEqual(before);
  await check.pass();
  expect(store.issueThreadsOf([threadId])[0]?.liveStatus).toBe("archived");
  await freeze(true);
  answer();
  await ok("dry-run");
  await ok("apply");
});
test("canary skips unbound closed-only legacy repos while still verifying bound repos", async () => {
  const f = await fixture();
  const { host, captainId, ok, addRepo, patchManifest } = f;
  patchManifest({
    extraPage: [
      exportTask("closed_rampage", "RAMPAGE-1", "RAMPAGE", "Closed legacy repo task", "done"),
    ],
    extraTasks: (digest, pageLength) => [
      excludedEntry("closed_rampage", "RAMPAGE-1", "RAMPAGE", digest, 1, pageLength - 1),
    ],
  });
  addRepo("proj_rampage", "RAMPAGE");
  await toV2(f);
  expect(host.server.store.captain(captainId)?.repos).toEqual([
    expect.objectContaining({
      bbProjectId: "proj_plugins",
      tasksProjectKey: "BBPLUGINS",
      linearTeamId: uuid(2),
    }),
    expect.objectContaining({
      bbProjectId: "proj_rampage",
      tasksProjectKey: "RAMPAGE",
      linearTeamId: null,
    }),
  ]);
  expect(await ok("canary")).toMatchObject({
    teams: 1,
    ships: 1,
    reports: 1,
    migrated: 1,
    excluded: 2,
  });
});
test("canary fails when an unbound legacy repo still has migrated issues", async () => {
  const f = await fixture();
  const { run, addRepo } = f;
  await toV2(f);
  addRepo("proj_rampage", "BBPLUGINS");
  const res = await run("canary");
  expect(res.exitCode).not.toBe(0);
  expect(res.stdout).toContain("select one granted team");
});
test("canary batches team task lookups and paginated issue comment lookups, catching mismatches", async () => {
  const f = await fixture(3);
  const { host, v2, db, ok, out, addOwner, addReport, addRepo, patchManifest } = f;
  const ram = v2.addTeam("RAM", "proj_rampage");
  addRepo("proj_rampage", "RAMPAGE");
  const ram1 = host.addTask("RAMPAGE-1");
  const ram2 = host.addTask("RAMPAGE-2");
  addOwner(ram1.id, ram1.key);
  addOwner(ram2.id, ram2.key);
  const primaryId = host.tasks.tasks[0]!.id;
  addReport(primaryId, key, "legacy-report-2");
  addReport(primaryId, key, "legacy-report-page2");
  addReport(ram1.id, ram1.key, "legacy-report-ram");

  for (const n of [100, 101, 102]) v2.tasks.push(task(n));
  const ramTask = (n: number) => ({
    ...task(n),
    organizationId: ram.organizationId,
    teamId: ram.teamId,
    key: "RAM-" + n,
    url: "https://linear.app/team/issue/RAM-" + n,
  });
  const ramTask1 = ramTask(200);
  const ramTask2 = ramTask(201);
  v2.tasks.push(ramTask1, ramTask2);

  // Add enough comments on uuid(3) so legacy-report-page2 lands on page 2 (limit 500).
  const baseComment = v2.comments[0]!;
  const addComment = (n: number, taskId: string, body: string) =>
    v2.comments.push({ ...baseComment, id: uuid(n), taskId, parentId: null, body });
  for (let i = 0; i < 503; i++) addComment(600 + i, uuid(3), "Filler " + i);
  addComment(510, uuid(3), "Page 2 report");
  addComment(520, uuid(200), "RAM report");

  patchManifest({
    extraPage: [
      exportTask(ram1.id, ram1.key, "RAMPAGE", "Ram 1"),
      exportTask(ram2.id, ram2.key, "RAMPAGE", "Ram 2"),
    ],
    mutateTasks: (tasks) => {
      const primary = tasks.find((t) => t.status === "migrated" && t.legacyTaskId === primaryId);
      primary?.comments.push(
        { legacyCommentId: "legacy-report-2", commentId: uuid(7), origin: "proven" },
        { legacyCommentId: "legacy-report-page2", commentId: uuid(510), origin: "proven" },
      );
    },
    extraTasks: () => [
      migratedEntry(ram1.id, ram1.key, "RAMPAGE", 200, {
        organizationId: ram.organizationId,
        teamId: ram.teamId,
        identifier: ramTask1.key,
        url: ramTask1.url,
        comments: [
          { legacyCommentId: "legacy-report-ram", commentId: uuid(520), origin: "proven" },
        ],
      }),
      migratedEntry(ram2.id, ram2.key, "RAMPAGE", 201, {
        organizationId: ram.organizationId,
        teamId: ram.teamId,
        identifier: ramTask2.key,
        url: ramTask2.url,
      }),
    ],
  });

  await toV2(f);
  v2.calls.length = 0;

  expect(await ok("canary")).toMatchObject({
    teams: 2,
    migrated: 6,
    reports: 4,
  });
  expect(v2.callsOf("v2ListTasks")).toHaveLength(2);
  expect(v2.callsOf("v2GetTask")).toHaveLength(0);
  expect(v2.callsOf("v2ListComments")).toHaveLength(3);
  expect(v2.callsOf("v2GetComment")).toHaveLength(0);
  expect(v2.calls.every((m) => /^(version|v2Get|v2List)/u.test(m))).toBe(true);
  expect(db().state().rollback_closed_at).toBeNull();

  // Missing migrated issue is caught.
  const removedTask = v2.tasks.pop()!;
  await out("canary", `canonical issue mismatch ${uuid(201)}`);
  v2.tasks.push(removedTask);

  // Mismatched issue URL is caught.
  ramTask1.url = "https://linear.app/team/issue/WRONG-200";
  await out("canary", `canonical issue mismatch ${uuid(200)}`);
  ramTask1.url = "https://linear.app/team/issue/RAM-200";

  // Missing paginated report comment is caught.
  const idx = v2.comments.findIndex((c) => c.id === uuid(510));
  const [removedComment] = v2.comments.splice(idx, 1);
  await out("canary", `report mismatch ${uuid(510)}`);
  v2.comments.push(removedComment!);

  // A cold team returning warming falls back cleanly to getTask without failing canary.
  v2.calls.length = 0;
  let warmingHits = 0;
  const restore = v2.intercept((method, input, next) => {
    if (method === "v2ListTasks" && (input as { teamId?: string }).teamId === ram.teamId) {
      warmingHits++;
      return refusal("warming", 2000);
    }
    return next();
  });
  try {
    expect(await ok("canary")).toMatchObject({ teams: 2, migrated: 6, reports: 4 });
    expect(warmingHits).toBe(2);
    expect(v2.callsOf("v2ListTasks")).toHaveLength(1);
    expect(v2.callsOf("v2GetTask")).toHaveLength(2);
    expect(db().state().rollback_closed_at).toBeNull();
  } finally {
    restore();
  }
});
test("canary retries rate_limited responses across version, checkTeams, listTasks and listComments", async () => {
  const f = await fixture(2);
  const { v2, db, ok } = f;
  v2.tasks.push(task(100), task(101));
  await toV2(f);
  v2.calls.length = 0;

  // Cutover owns rate-limit retries for both version and read RPCs.
  const expectedHits = {
    version: 1,
    v2ListTeams: 3,
    v2GetStateMap: 3,
    v2ListTasks: 3,
    v2ListComments: 3,
  };
  const remaining = new Map(Object.entries(expectedHits));
  const hit = new Map<string, number>();
  const restore = v2.intercept((method, _input, next) => {
    const left = remaining.get(method) ?? 0;
    if (left > 0) {
      remaining.set(method, left - 1);
      hit.set(method, (hit.get(method) ?? 0) + 1);
      return refusal("rate_limited", 1);
    }
    return next();
  });
  try {
    expect(await ok("canary")).toMatchObject({
      teams: 1,
      migrated: 3,
      reports: 1,
    });
    expect([...remaining.values()].every((n) => n === 0)).toBe(true);
    expect(Object.fromEntries(hit)).toEqual(expectedHits);
    expect(v2.callsOf("v2GetTask")).toHaveLength(0);
    expect(v2.callsOf("v2GetComment")).toHaveLength(0);
    expect(v2.calls.every((m) => /^(version|v2Get|v2List)/u.test(m))).toBe(true);
    expect(db().state().rollback_closed_at).toBeNull();
  } finally {
    restore();
  }
});
test("recover skips deleted threads (HTTP 404), records ack, and continues to live Captains and crew", async () => {
  const f = await fixture();
  const { host, captainId, thread, db, ok, freeze } = f;
  const ghost = "thr_ghost_captain";
  host.database().exec(`
    INSERT INTO captains(thread_id,name,home_project_id,created_at) VALUES('${ghost}','Ghost','proj_plugins',1);
    INSERT INTO routines(id,captain_id,name,instruction,schedule,automation_id,created_at,updated_at) VALUES('r_ghost','${ghost}','Ghost sweep','sweep','{"cron":"0 9 * * *","timezone":"UTC"}','auto_ghost',1,1);`);
  await toV2(f);
  host
    .database()
    .exec(
      "INSERT INTO routine_runs(routine_id,trigger,status,reason,at) SELECT 'r_ghost','schedule','skipped','Captain maintenance',at+1 FROM captain_maintenance",
    );
  await freeze(false);
  const notFound = () => Object.assign(new Error("HTTP 404: Thread not found"), { status: 404 });
  host
    .currentHarness()
    .sdk.stub("threads.queuedMessages.list", async (req: { threadId: string }) => {
      if (req.threadId === ghost) throw notFound();
      return host.queued.get(req.threadId) ?? [];
    });
  const first = await ok("recover");
  expect(first.sent).toEqual([captainId, thread, thread]);
  expect(first.sent).not.toContain(ghost);
  expect(first.resumed).not.toContain("r_ghost");
  expect(db().recovery(ghost, "switch")?.ack_at).toBeTypeOf("number");
  expect(
    db()
      .missedSchedules()
      .map((m) => m.id),
  ).not.toContain("r_ghost");
  // Rerun is a clean no-op without retrying the deleted thread.
  const second = await ok("recover");
  expect(second.sent).toEqual([]);
  expect(second.resumed).toEqual([]);
});
