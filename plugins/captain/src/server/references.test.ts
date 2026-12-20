import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { captainSession } from "../../test/test-host.ts";
import {
  excludedEntry,
  migratedEntry,
  migrationManifest,
  openTestAsk,
  sha256,
  task,
  uuid,
  v2Session,
} from "../../test/tasks-v2-fake.ts";
import { openNotes } from "./notes.ts";
import { NOTICE, openStore } from "./store.ts";

const dep = (kind: string, src: [string, string], dst: [string, string], unresolved: boolean) => ({
  kind,
  sourceTaskId: src[0],
  sourceKey: src[1],
  targetTaskId: dst[0],
  targetKey: dst[1],
  unresolved,
});
function fixture(parentId: string | null = null, issue = 4, key = "BBP-3") {
  const child = {
    id: "old",
    projectKey: "BBP",
    key,
    aliases: ["ABC-7"],
    status: "todo",
    parentId,
    title: "é",
  };
  const parent = {
    ...child,
    id: "closed",
    key: "BBP-8",
    status: "done",
    aliases: [],
    parentId: null,
  };
  const { raw, digest, manifest } = migrationManifest([[child], [parent]], []);
  const migrated = migratedEntry("old", child.key, "BBP", issue, {
    aliases: child.aliases,
    url: "https://linear.app/bbp/" + issue,
    comments: [{ legacyCommentId: "comment", commentId: uuid(9), origin: "proven" }],
    files: [{ legacyFileId: "file", attachmentId: uuid(10) }],
  });
  const excluded = excludedEntry("closed", parent.key, "BBP", digest, 2, 0);
  manifest.tasks = [migrated, excluded];
  return { manifest, raw, migrated, excluded };
}

test("verify exact pages, counts, locators, bijection, dependencies and rollback", async () => {
  const { host } = await captainSession();
  const db = host.bb.storage.database();
  const { migrateReferences } = host.server.store;
  const { manifest: m, raw, migrated: a, excluded: b } = fixture();
  const apply = (input: unknown, bytes = raw) =>
    migrateReferences(JSON.stringify(input), bytes, true);
  const bad = (patch: object) => expect(() => apply({ ...m, ...patch })).toThrow();
  bad({ version: 2 });
  for (const field of ["pageCount", "totalTasks", "migratedCount", "excludedCount", "digest"])
    bad({ export: { ...m.export, [field]: field === "digest" ? sha256("") : 55 } });
  for (const patch of [{ page: 0 }, { digest: sha256("") }, { count: 2 }])
    bad({
      export: { ...m.export, pages: [m.export.pages[0], { ...m.export.pages[1], ...patch }] },
    });
  for (const patch of [{ page: 1 }, { index: 1 }, { page: 3 }, { exportDigest: sha256("") }])
    bad({ tasks: [a, { ...b, archiveLocator: { ...b.archiveLocator, ...patch } }] });
  const extra = migratedEntry("extra", "A-5", "BBP", 100, { identifier: "A-1" });
  for (const tasks of [
    [a],
    [a, b, extra],
    [a, { ...b, issueId: uuid(12) }],
    [a, { ...b, aliases: ["ABC-7"] }],
    [{ ...a, aliases: [] }, b],
    [{ ...a, files: [{ legacyFileId: "x", attachmentId: uuid(9) }] }, b],
  ])
    bad({ tasks });
  bad({ dependencies: [dep("ask", ["old", "BBP-3"], ["old", "BBP-3"], true)] });
  const closed = fixture("closed");
  expect(() => apply(closed.manifest, closed.raw)).toThrow("closed parent");
  db.exec(
    "INSERT INTO task_owners(captain_id,task_id,task_key,source,recorded_at) VALUES('thr_c','old','BBP-3','claimed',1)",
  );
  const rows = `asks|id,captain_id,kind,task_key,text,detail,asked_at|'a1','thr_c','ship','BBP-8','a','',1
pending_adoptions|thread_id,captain_id,task_key|'thr_a','thr_c','BBP-8'
issue_threads|thread_id,task_id,task_key,source,attached_at,updated_at|'thr_a','closed','BBP-8','dispatch',1,1
fallbacks|failed_thread_id,captain_id,task_id,task_key,role,from_rung,from_label,skipped,created_at|'thr_a','thr_c','closed','BBP-8','review',1,'x','[]',1
notes|id,captain_id,kind,task_key,text,detail,posted_at|'n1','thr_c','result','BAD-1','x','',1`;
  for (const line of rows.split("\n")) {
    const [table, cols, vals] = line.split("|");
    db.exec(`INSERT INTO ${table}(${cols}) VALUES(${vals})`);
    expect(() => apply(m)).toThrow(table!);
    db.exec("DELETE FROM " + table);
    expect(db.prepare("SELECT linear_issue_id FROM task_owners").get()).toEqual({
      linear_issue_id: null,
    });
    expect(db.prepare("SELECT * FROM migration_manifest").get()).toBeUndefined();
  }
});
test("maintenance CLI audits all nine tables, preserves inert fields, dedupe and history, then replays without writes", async () => {
  const { host, as, captainId: c } = await captainSession();
  host.addTask("BBP-3", { id: "old" });
  host.attach("old", "thr_a", "Implement");
  const db = host.bb.storage.database();
  db.exec(`
 UPDATE captains SET dream_task_key='BBP-8',merge_task_key='ABC-7';
 INSERT INTO issue_verdicts_carried VALUES('old','BBP-3',1);
 INSERT INTO task_owners(captain_id,task_id,task_key,source,recorded_at) VALUES('${c}','old','BBP-3','claimed',1),('${c}','closed','BBP-8','claimed',2);
 INSERT INTO issue_threads(thread_id,task_id,task_key,source,attached_at,updated_at,live_status) VALUES('thr_a','old','BBP-3','dispatch',1,2,'working'),('thr_b','closed','BBP-8','dispatch',2,3,'detached');
 INSERT INTO issue_verdicts(task_id,task_key,field,value,head,written_at,recorded_at,mirrored_at,mirror_abandoned_at) VALUES('old','BBP-3','review','passed','sha','iso',2,3,4);
 INSERT INTO pending_adoptions(thread_id,captain_id,task_key) VALUES('thr_a','${c}','ABC-7');
 INSERT INTO fallbacks(failed_thread_id,captain_id,task_id,task_key,role,from_rung,from_label,skipped,created_at,held_seq) VALUES('thr_a','${c}','old','BBP-3','review',1,'x','[]',1,5);
 INSERT INTO crew_reports(thread_id,task_id,task_key,comment_id,notify,created_at,delivery_state,delivery_attempts) VALUES('thr_a','old','BBP-3','comment',1,1,'delivered',3),('thr_b','closed','BBP-8','history',1,1,'delivered',2);
 INSERT INTO notices(key,first_seen,sent_at,dismissed_at) VALUES('health:report:comment',1,2,3),('push:undeliverable:comment',1,2,NULL),('health:report:history',1,2,3);
 INSERT INTO asks(id,captain_id,kind,task_key,text,detail,asked_at,head,ship_data) VALUES('a1','${c}','ship','ABC-7','x','',1,'sha','data'),('a2','${c}','access',NULL,'y','',1,NULL,NULL);
 INSERT INTO notes(id,captain_id,kind,task_key,text,detail,posted_at) VALUES('n1','${c}','blocker','ABC-7','x','',1),('n2','${c}','blocker','BBP-8','y','',1);`);
  const { manifest, raw } = fixture();
  const path = join(host.storageRoot, "manifest.json");
  writeFileSync(path, JSON.stringify(manifest));
  writeFileSync(path + ".ndjson", raw);
  const run = async (mode: string) => {
    const r = await as([
      "migrate",
      mode,
      "--manifest",
      path,
      "--export",
      path + ".ndjson",
      "--json",
    ]);
    expect(r.exitCode, r.stderr).toBe(0);
    return JSON.parse(r.stdout).results[0];
  };
  expect((await as(["maintenance", "on"])).exitCode).toBe(0);
  const audit = await run("dry-run");
  expect(Object.keys(audit.tables)).toHaveLength(9);
  expect(audit.inert).toEqual({
    merge_task_key: 1,
    dream_task_key: 1,
    issue_verdicts_carried: 1,
    mirrored_at: 1,
    mirror_abandoned_at: 1,
  });
  expect(audit).toMatchObject({
    migratedCount: 1,
    excludedCount: 1,
    totalTasks: 2,
    pageCount: 2,
    changed: 15,
  });
  expect(db.prepare("SELECT * FROM migration_manifest").get()).toBeUndefined();
  await run("apply");
  const changes = () => db.prepare("SELECT total_changes() AS n").get();
  const before = changes();
  expect((await run("apply")).changed).toBe(0);
  expect(changes()).toEqual(before);
  const legacy = host.server.store;
  expect(legacy.ownedTaskIds(c)).toEqual(new Set(["old", "closed"]));
  expect(legacy.ask("a1")?.taskKey).toBe("ABC-7");
  const native = openStore(host.bb, true);
  const id = uuid(4);
  expect(native.ownedTaskIds(c)).toEqual(new Set([id]));
  expect(native.issueThreadsOf(["thr_a", "thr_b"])).toMatchObject([{ taskId: id, attachedAt: 1 }]);
  expect(native.verdictsOf([id]).get(id)).toMatchObject([{ head: "sha", writtenAt: "iso" }]);
  expect(native.pendingAdoption("thr_a", c)?.taskId).toBe(id);
  expect(native.openFallbacks(c)).toMatchObject([{ taskId: id, heldSeq: 5 }]);
  expect(native.reportsOfTask(id)).toMatchObject([
    { commentId: uuid(9), delivery: { state: "delivered" } },
  ]);
  expect(native.reportsOfTask("closed")).toHaveLength(0);
  expect(native.claimNotice(NOTICE.undeliverablePush(uuid(9)), 5)).toBe(false);
  expect(native.noticeDismissed(NOTICE.reportHealth(uuid(9)))).toBe(true);
  expect(native.noticeDismissed(NOTICE.reportHealth("history"))).toBe(false);
  expect(native.openAsksOnTask(id)).toMatchObject([{ issueId: id, taskKey: "BBP-4" }]);
  expect(native.openAsksOnTask("BBP-4")).toHaveLength(0);
  expect(native.shipSnapshotsAt(c, new Map([[id, "sha"]])).get(id)).toBe("data");
  expect(native.ask("a2")?.issueId).toBeNull();
  const notes = openNotes(host.bb, true);
  expect(notes.onBannerOf(c, 2)).toMatchObject([{ issueId: id }]);
  expect(notes.findOnBanner(c, "blocker", id, "x", 2)?.id).toBe("n1");
  expect(notes.findOnBanner(c, "blocker", null, "y", 2)).toBeNull();
});
test("bare keys fail closed, exact match is allowed, and v1 rejects --issue", async () => {
  const legacy = await captainSession();
  expect((await legacy.as(["task", "show", "--issue", uuid(3)])).stderr).toContain(
    "native mode only",
  );
  const { host, ok, stderr, store } = await v2Session({ manifest: null });
  await stderr("task show BBP-3", "manifest");
  const { manifest, raw } = fixture(null, 3);
  store.migrateReferences(JSON.stringify(manifest), raw, true);
  await ok("task show BBP-3");
  host.bb.storage.database().exec("DELETE FROM migration_checkpoints");
  await stderr("task show BBP-3", "manifest");
});
test.each(["create", "claim", "dispatch"])(
  "%s enables bare commands for the current occupant until release",
  async (source) => {
    const { v2, store, ok, stderr, captainId } = await v2Session({ manifest: null });
    const number = source === "create" ? 30 : 3;
    const key = `BBP-${number}`;
    const override = `--issue ${uuid(number)}`;
    const { manifest, raw, migrated } = fixture(null, 4, key);
    store.migrateReferences(JSON.stringify(manifest), raw, true);
    const dispatch = async (ref: string): Promise<string> => {
      const started = await ok(`dispatch ${ref} --role Implement --json`);
      return JSON.parse(started.stdout).results[0].thread;
    };
    let thread: string | undefined;
    if (source === "create") await ok("create --project BBP --title Native");
    else if (source === "claim") await ok(`claim ${override}`);
    else thread = await dispatch(override);

    const id = v2.tasks.find((t) => t.key === key)!.id;
    expect(store.ownedTaskIds(captainId)).toEqual(new Set([id]));
    expect(JSON.parse((await ok(`task show ${key} --json`)).stdout).task.id).toBe(id);
    thread ??= await dispatch(key);
    v2.links.at(-1)!.liveStatus = "working";
    await ok(`ask Pick --detail Choose --option A --option B --task ${key}`);
    await ok(`post Note --kind blocker --task ${key}`);
    await ok(`verdict ${key} review skipped --reason docs --head ${"a".repeat(40)}`);
    await ok(`milestone ${key} --body Ready`, thread);
    await ok(["report", key, "--body", "Final: ready"], thread);
    await ok(`task status ${key} done`);
    expect(store.openAsksOnTask(id)).toHaveLength(1);
    expect(store.verdictsOf([id]).get(id)).toHaveLength(1);
    expect(store.reportsOfTask(id)).toHaveLength(2);
    expect(v2.tasks.find((t) => t.id === id)?.status).toBe("done");
    expect(v2.tasks.find((t) => t.id === migrated.issueId)?.status).toBe("backlog");

    const redirect = `${migrated.url}; use --issue <uuid>`;
    await stderr("task show ABC-7", redirect);
    await ok(`release ${key}`);
    expect(store.ownedTaskIds(captainId)).toEqual(new Set());
    await stderr(`task show ${key}`, redirect);
  },
);
test("old keys, aliases and mixed batches refuse before any action, explicit UUID verifies current occupant", async () => {
  const { v2, ok, fail, stderr, host, captainId, adopt, store } = await v2Session({
    manifest: null,
  });
  const { manifest, raw, migrated } = fixture();
  store.migrateReferences(JSON.stringify(manifest), raw, true);
  const key = "BBP-3",
    override = ["--issue", uuid(3)],
    ask = ["ask", "Pick", "--detail", "Choose A", "--option", "A", "--option", "B"],
    post = ["post", "Note", "--kind", "blocker"],
    verdict = ["verdict", key, "review", "skipped", "--reason", "docs", "--head", "a".repeat(40)];
  v2.calls = [];
  for (const args of [
    `task show ${key}`.split(" "),
    `task status ${key} done`.split(" "),
    verdict,
    [...ask, "--task", key],
    [...post, "--task", key],
    `dispatch BBP-5 ${key} --role Implement`.split(" "),
    `tell BBP-5 ${key} --message Hello --rule`.split(" "),
    `claim BBP-5 ${key}`.split(" "),
  ])
    await stderr(args, migrated.url);
  expect(store.ownedTaskIds(captainId)).toEqual(new Set());
  expect(v2.calls).not.toContain("v2UpdateTask");
  await ok("claim BBP-5");
  expect(v2.callsOf("v2UpdateTask")).toHaveLength(1);
  expect(v2.tasks[2]?.delegate).toBe("app");
  v2.calls = [];
  await stderr(`release BBP-5 ${key}`, migrated.url);
  expect(store.ownedTaskIds(captainId)).toEqual(new Set([uuid(5)]));
  await stderr("task show ABC-7", "alias");
  await stderr("task show BBP-8", "exportDigest");
  for (const cmd of [
    `task show ${key} --issue ${uuid(4)}`,
    `task show --issue ${uuid(90)}`,
    `claim ${key} BBP-4`,
    `dispatch ${key} BBP-4 --role Implement`,
    `release ${key} BBP-4`,
    "tell --all --message Hello",
    "tell --stalled --message Hello",
    "tell thr_side --message Hello",
    `tell ${key} BBP-4 --message Hello`,
  ])
    await fail(cmd.includes("--issue") ? cmd : [...cmd.split(" "), ...override]);
  host.addThread({ id: "thr_side", title: "Side", status: "idle" });
  expect(await adopt("thr_side", { kind: "existing", key })).toMatchObject({ ok: false });
  expect(store.latestRuleId(captainId)).toBe(0);
  expect(store.ownedTaskIds(captainId)).toEqual(new Set([uuid(5)]));
  expect(store.asksOf(captainId)).toHaveLength(0);
  expect(v2.calls).not.toContain("v2UpdateTask");
  expect(v2.calls).not.toContain("v2AttachThread");
  for (const args of [["task", "show"], ["claim"], ["release"], post, ask, verdict])
    await ok([...args, ...override]);
  const started = await ok(["dispatch", "--role", "Implement", ...override, "--json"]);
  const thread = JSON.parse(started.stdout).results[0].thread;
  v2.links.at(-1)!.liveStatus = "working";
  await ok(["tell", "--message", "Hello", ...override]);
  for (const name of ["milestone", "report"]) {
    const body = ["--body", "Final: ready"];
    await ok([name, ...override, ...body], thread);
  }
  const db = host.bb.storage.database();
  for (const table of "asks notes task_owners issue_threads issue_verdicts crew_reports".split(" "))
    expect(
      db
        .prepare(`SELECT task_key,linear_issue_id FROM ${table} WHERE linear_issue_id=?`)
        .get(uuid(3)),
      table,
    ).toEqual({ task_key: null, linear_issue_id: uuid(3) });
  v2.teams[0]!.key = "NEW";
  v2.tasks[0]!.key = "NEW-3";
  v2.calls = [];
  await ok([...post, ...override]);
  await ok([...ask, ...override]);
  expect(store.asksOf(captainId)).toHaveLength(1);
  expect(db.prepare("SELECT count(*) AS n FROM notes").get()).toEqual({ n: 1 });
  expect(v2.calls).not.toContain("v2GetTaskByKey");
});
test.each(["BBP", "NEW"])(
  "BBP-423 validation detects collision on %s using only latest grants",
  async (prefix) => {
    const { v2, stderr } = await v2Session({ extraTeam: "ALT" });
    v2.teams[0]!.key = prefix;
    v2.tasks[0]!.key = prefix + "-3";
    v2.calls = [];
    let calls = 0;
    const expected = prefix === "NEW" ? 2 : 1;
    v2.overrides.set("v2ListTeams", () => {
      if (++calls === expected) v2.teams[1]!.key = prefix;
      return v2.pageOf(v2.teams, { projectMap: null });
    });
    await stderr(`task status ${prefix}-3 done`, "ambiguous");
    expect(calls).toBe(expected);
    expect(v2.calls).not.toContain("v2GetTaskByKey");
    expect(v2.calls).not.toContain("v2UpdateTask");
  },
);
test("native ask and pending adoption recover by ID after a rename and cold multi-team restart", async () => {
  const { v2, host, captainId, rpc, store } = await v2Session({ extraTeam: "ALT" });
  const task = v2.tasks[0]!;
  store.beginAdoption("thr_new", captainId, task);
  const ask = openTestAsk(store, captainId, {
    taskKey: task.key,
    issueId: task.id,
    kind: "ship",
    head: "sha",
    verdict: "passed",
    text: "ship",
    detail: "test",
    options: ["Ship", "Hold"],
  });
  v2.teams[0]!.key = "NEW";
  task.key = "NEW-3";
  await host.reload();
  v2.calls = [];
  expect(await rpc("shipTaskTitle", { captainId, askId: ask.id })).toEqual({ title: task.title });
  const fresh = host.server.store;
  expect(fresh.pendingAdoption("thr_new", captainId)?.taskId).toBe(task.id);
  expect(fresh.findShipAskForHead(captainId, task.id, "sha", "passed")?.id).toBe(ask.id);
  expect(fresh.findOpenAsk(captainId, "ship", task.id, "ship")?.id).toBe(ask.id);
  expect(fresh.dismissAsk(ask.id, 2)).toBe(true);
  expect(fresh.findDismissedAsk(captainId, "ship", task.id, { head: "sha" })?.id).toBe(ask.id);
  expect(v2.calls).not.toContain("v2GetTaskByKey");
});
test("excluded asks and fallbacks never participate in native reads, updates or taskless dedupe", async () => {
  const { host, captainId: c } = await captainSession();
  const db = host.bb.storage.database();
  db.exec(`INSERT INTO asks(id,captain_id,kind,task_key,text,detail,asked_at,answer,answer_delivered_at,dismissed_at) VALUES('a1','${c}','access','BBP-8','old','',1,'dismissed',2,2);
 INSERT INTO fallbacks(failed_thread_id,captain_id,task_id,task_key,role,from_rung,from_label,skipped,created_at,woke_at) VALUES('thr_history','${c}','closed','BBP-8','review',1,'x','[]',1,2);
 INSERT INTO issue_verdicts(task_id,task_key,field,value,written_at,recorded_at) VALUES('closed','BBP-8','review','passed','then',1);`);
  const { manifest, raw } = fixture();
  host.server.store.migrateReferences(JSON.stringify(manifest), raw, true);
  const native = openStore(host.bb, true);
  expect(native.ask("a1")).toBeNull();
  expect(native.findDismissedAsk(c, "access", null, { text: "old" })).toBeNull();
  expect(native.fallback("thr_history")).toBeNull();
  expect(native.verdictsOf(["closed"])).toEqual(new Map());
  native.setFallbackHoldChecked("thr_history", 9);
  expect(host.server.store.fallback("thr_history")?.heldCheckedAt).toBeNull();
  const ask = openTestAsk(native, c, {
    taskKey: "BBP-4",
    issueId: uuid(4),
    text: "new",
    options: [],
  });
  db.exec("UPDATE captain_maintenance SET enabled=1");
  db.prepare("UPDATE asks SET answer='ok' WHERE id=?").run(ask.id);
  expect(db.prepare("SELECT id FROM held_answer_comments").all()).toEqual([{ id: ask.id }]);
});
test("both migration modes check report ownership before archiving reports or their notices", async () => {
  const { host } = await captainSession();
  const db = host.bb.storage.database();
  const { manifest, raw, migrated } = fixture();
  const run = (apply: boolean) =>
    host.server.store.migrateReferences(JSON.stringify(manifest), raw, apply);
  db.exec(`INSERT INTO crew_reports(thread_id,task_id,task_key,comment_id,notify,created_at,delivery_state) VALUES('thr_history','closed','BBP-8','comment',1,1,'delivered');
 INSERT INTO notices(key,first_seen) VALUES('health:report:comment',1),('push:undeliverable:comment',1)`);
  for (const apply of [false, true])
    expect(() => run(apply)).toThrow("conflicting comment ownership");
  expect(db.prepare("SELECT * FROM migration_manifest").get()).toBeUndefined();
  migrated.comments = [];
  expect(run(false).changed).toBe(3);
  expect(run(true).changed).toBe(3);
  for (const table of ["crew_reports", "notices"]) {
    const result = db
      .prepare(
        `SELECT linear_comment_id,linear_issue_id FROM ${table} WHERE excluded_archive_locator IS NOT NULL`,
      )
      .all();
    expect(result).toHaveLength(table === "crew_reports" ? 1 : 2);
    for (const row of result)
      expect(row).toEqual({ linear_comment_id: null, linear_issue_id: null });
  }
});
test.each([
  ["task_owners", "captain_id,source,recorded_at", "'thr_c','claimed',1"],
  ["issue_threads", "thread_id,source,attached_at,updated_at", "'thr_crew','dispatch',1,1"],
  ["issue_verdicts", "field,value,written_at,recorded_at", "'review','passed','iso',1"],
  ["crew_reports", "thread_id,notify,created_at", "'thr_crew',1,1"],
] as const)(
  "preflight catches an occupied native destination in %s before any write",
  async (table, columns, values) => {
    const { host } = await captainSession();
    const db = host.bb.storage.database();
    const { manifest, raw, migrated } = fixture();
    const report = table === "crew_reports";
    const legacy = `INSERT INTO ${table}(${columns},task_id,task_key${report ? ",comment_id" : ""}) VALUES(${values},'old','BBP-3'${report ? ",'comment'" : ""})`;
    const native = `INSERT INTO ${table}(${columns},linear_issue_id,linear_issue_key${report ? ",linear_comment_id" : ""}) VALUES(${values},'${report ? uuid(88) : migrated.issueId}','BBP-4'${report ? ",'" + uuid(9) + "'" : ""})`;
    db.exec(
      `${legacy};${native};CREATE TRIGGER no_partial_updates BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'write before validation'); END;`,
    );
    for (const apply of [false, true])
      expect(() =>
        host.server.store.migrateReferences(JSON.stringify(manifest), raw, apply),
      ).toThrow("duplicate native destination in " + table);
    expect(db.prepare("SELECT * FROM migration_checkpoints").get()).toBeUndefined();
  },
);
test("Captain dependencies are self-references, closed parent edges can link distinct tasks", async () => {
  const { host } = await captainSession();
  const { manifest, raw } = fixture();
  const run = (kind: string, apply: boolean) =>
    host.server.store.migrateReferences(
      JSON.stringify({
        ...manifest,
        dependencies: [dep(kind, ["closed", "BBP-8"], ["old", "BBP-3"], false)],
      }),
      raw,
      apply,
    );
  for (const kind of ["ask", "pending_crew", "ship_work", "fallback"])
    for (const apply of [false, true])
      expect(() => run(kind, apply)).toThrow("invalid single-task dependency");
  expect(run("closed_parent", false).totalTasks).toBe(2);
});
test("tell preflights each normalized native key just once", async () => {
  const { v2, ok, dispatch } = await v2Session();
  await dispatch("BBP-3");
  v2.links.at(-1)!.liveStatus = "working";
  v2.calls = [];
  const result = await ok("tell BBP-3 bbp-3 BBP-3 --message Hello --json");
  expect(JSON.parse(result.stdout).results).toHaveLength(1);
  expect(v2.callsOf("v2GetTaskByKey")).toHaveLength(1);
});
test("tell limits concurrent native lookups to four before matching crew", async () => {
  const { v2, stderr } = await v2Session();
  const keys = Array.from({ length: 9 }, (_, i) => "BBP-" + (i + 100));
  for (const [i, key] of keys.entries()) v2.tasks.push({ ...v2.tasks[0]!, id: uuid(i + 100), key });
  let pending = 0,
    peak = 0;
  v2.intercept(async (method, _, next) => {
    if (method !== "v2GetTaskByKey") return next();
    peak = Math.max(peak, ++pending);
    await new Promise((resolve) => setImmediate(resolve));
    pending--;
    return next();
  });
  await stderr(["tell", ...keys, "--message", "Hello"], "no live");
  expect(v2.callsOf("v2GetTaskByKey")).toHaveLength(keys.length);
  expect(peak).toBe(4);
});
test("live Linear issue wins over excluded legacy key while absent excluded key still refuses with archiveLocator", async () => {
  const { v2, ok, stderr, store } = await v2Session({ manifest: null });
  const { manifest, raw, migrated } = fixture();
  store.migrateReferences(JSON.stringify(manifest), raw, true);

  // BBP-8 is excluded and not in Linear yet: refuse with archiveLocator.
  await stderr("task show BBP-8", "exportDigest");

  // Post-cutover Linear creates a new live issue BBP-8: live Linear key wins without --issue.
  v2.tasks.push({ ...task(8), key: "BBP-8", title: "Live post-cutover BBP-8" });
  const shown = JSON.parse((await ok("task show BBP-8 --json")).stdout);
  expect(shown.task).toMatchObject({
    id: uuid(8),
    key: "BBP-8",
    title: "Live post-cutover BBP-8",
  });

  // Migrated renamed key (BBP-3 -> BBP-4) still refuses with migration destination.
  await stderr("task show BBP-3", migrated.url);
});
