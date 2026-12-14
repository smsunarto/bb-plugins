import { createHash } from "node:crypto";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { captainSession, writeDrive } from "../../test/test-host.ts";
import { bound, task, uuid, V2Fake } from "../../test/tasks-v2-fake.ts";
import { MIGRATIONS } from "./store.ts";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const key = "BBPLUGINS-1";
const history = '\n> BBPLUGINS-1\n~~~md\nBBPLUGINS-1\n~~~\n```\nBBPLUGINS-1\n```\n"BBPLUGINS-1"\n';
const original =
  key + " /plugins/scott-tasks/tasks/task/" + key + " file_1 BAD-9 BBPLUGINS-2" + history;
const expected = "BBP-3 " + task(3).url + " " + uuid(8) + " BAD-9 BBPLUGINS-2" + history;
async function fixture() {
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
  const ship = {
    head,
    path: "direct",
    targetBranch: "main",
    pr: null,
    verdict: "passed",
    reviewRounds: null,
    commitsTruncated: false,
    filesTruncated: false,
    totalAdditions: 0,
    totalDeletions: 0,
    checks: { status: "none", passed: 0, pending: 0, failed: 0, total: 0, items: [] },
    checksCapturedAt: null,
    checksStale: false,
    headMoved: null,
    unavailableReason: null,
    diffAvailable: true,
    mergeBase: null,
    repo: null,
    crewBranch: null,
    note: null,
    commits: [],
    files: [],
  };
  sql
    .prepare(
      "INSERT INTO asks(id,captain_id,kind,task_key,text,detail,asked_at,head,ship_data) VALUES('a1',?,'ship',?,'ship','',1,?,?),('a2',?,'access',?,'question','',2,NULL,NULL)",
    )
    .run(captainId, key, head, JSON.stringify(ship), captainId, key);
  sql
    .prepare("UPDATE routines SET instruction=? WHERE seq=(SELECT min(seq) FROM routines)")
    .run(original);
  sql
    .prepare(
      "INSERT INTO task_owners(captain_id,task_id,task_key,source,recorded_at) VALUES(?,'closed','BBPLUGINS-2','claimed',1)",
    )
    .run(captainId);
  sql
    .prepare(
      "INSERT INTO crew_reports(thread_id,task_id,task_key,comment_id,notify,created_at,delivery_state,delivery_attempts) VALUES(?,?,?,'legacy-report',1,1,'delivered',1)",
    )
    .run(thread, id, key);
  const old = {
    id,
    key,
    projectKey: "BBPLUGINS",
    aliases: [],
    parentId: null,
    title: "Rehearsal",
    status: "todo",
  };
  const line = JSON.stringify({
    page: 1,
    tasks: [old, { ...old, id: "closed", key: "BBPLUGINS-2", status: "done" }],
  });
  const raw = line + "\n";
  const manifest = {
    version: 1,
    dependencies: [],
    export: { digest: hash(raw), pages: [{ page: 1, count: 2, digest: hash(line) }] },
    tasks: [
      {
        legacyTaskId: id,
        legacyKey: key,
        legacyProject: old.projectKey,
        aliases: [],
        status: "migrated",
        ...bound,
        issueId: uuid(3),
        identifier: "BBP-3",
        url: task(3).url,
        comments: [{ legacyCommentId: "legacy-report", commentId: uuid(6), origin: "proven" }],
        files: [{ legacyFileId: "file_1", attachmentId: uuid(8) }],
      },
      {
        legacyTaskId: "closed",
        legacyKey: "BBPLUGINS-2",
        legacyProject: old.projectKey,
        aliases: [],
        status: "excluded",
        archiveLocator: { exportDigest: hash(raw), page: 1, index: 1 },
      },
    ],
  };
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
    const result = await run(name, ...opts);
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  };
  const freeze = async (on: boolean) => {
    const r = await as(["maintenance", on ? "on" : "off"]);
    expect(r.exitCode, r.stderr).toBe(0);
  };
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
  return {
    host,
    captainId,
    db,
    sql,
    thread,
    v2,
    run,
    ok,
    freeze,
    answer,
    meta,
    restore,
    path,
    read,
    as,
  };
}

test.each([1, 2])("four stages from a fresh legacy Captain %i", async () => {
  expect(MIGRATIONS).toHaveLength(58);
  const { host, captainId, thread, db, v2, ok, freeze, answer, meta, read, run } = await fixture();
  expect(await ok("inventory")).toMatchObject({
    drained: true,
    dependencies: expect.arrayContaining([expect.objectContaining({ kind: "ship_work" })]),
  });
  expect((await run("apply")).exitCode).not.toBe(0);
  await freeze(true);
  answer();
  const routine = host.server.store.allRoutines().find((r) => r.automationId)!;
  for (let i = 0; i < 2; i++)
    expect(
      (
        await host.server.routines.fire(routine.id, {
          automationId: routine.automationId!,
          runId: null,
        })
      ).state,
    ).toBe("skipped");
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
  expect(v2.calls).toContain("v2GetComment");
  v2.tasks[0]!.url = "https://linear.app/team/issue/WRONG-1";
  expect((await run("canary")).stdout).toContain("canonical issue mismatch");
  v2.tasks[0]!.url = task(3).url;
  expect(v2.calls.every((m) => /^(version|v2Get|v2List)/u.test(m))).toBe(true);
  await freeze(false);
  expect((await ok("recover")).resumed).toEqual([routine.id]);
  expect((await ok("recover")).resumed).toEqual([]);
  expect(
    host.sent.filter((s) => s.text.includes("--issue " + uuid(3)) && s.text.includes("Refresh")),
  ).toHaveLength(2);
  expect(host.sent.filter((s) => s.text.includes("freeze-refused"))).toHaveLength(1);
  await host.server.check.pass();
  await host.server.check.pass();
  expect(host.server.store.heldComments()).toEqual([]);
  expect(v2.calls.filter((m) => m === "v2CreateComment")).toHaveLength(1);
  await freeze(true);
  for (const cmd of [["rollback"], ["switch", "--mode", "v1"]])
    expect((await run(cmd[0]!, ...cmd.slice(1))).stdout).toContain("rollback window closed");
});

test("every external acknowledgement can be lost in either direction", async () => {
  const { host, db, ok, run, freeze, answer, restore, thread } = await fixture();
  await freeze(true);
  answer();
  const routine = host.server.store.allRoutines().find((r) => r.automationId)!;
  for (let i = 0; i < 2; i++)
    expect(
      (
        await host.server.routines.fire(routine.id, {
          automationId: routine.automationId!,
          runId: null,
        })
      ).state,
    ).toBe("skipped");
  for (const name of ["apply", "rollback"]) {
    const sql = host.database();
    const state = name === "apply" ? "applied" : "reverted";
    sql.exec(
      `CREATE TRIGGER interrupt BEFORE UPDATE OF state ON cutover_steps WHEN NEW.state='${state}' AND OLD.state<>'${state}' BEGIN SELECT RAISE(ABORT,'interrupt'); END`,
    );
    let count = 0;
    for (;;) {
      const r = await run(name);
      if (!r.exitCode) break;
      expect(r.stdout).toContain("interrupt");
      const step = db()
        .steps()
        .find((s) => s.writing);
      expect(step).toBeDefined();
      sql.exec("DROP TRIGGER interrupt");
      sql.exec(
        `CREATE TRIGGER interrupt BEFORE UPDATE OF state ON cutover_steps WHEN NEW.state='${state}' AND OLD.state<>'${state}' AND NEW.seq<>${step!.seq} BEGIN SELECT RAISE(ABORT,'interrupt'); END`,
      );
      count++;
    }
    expect(count).toBe(db().steps().length);
    sql.exec("DROP TRIGGER interrupt");
    if (name === "apply") {
      sql.exec(
        "CREATE TRIGGER stopflip BEFORE UPDATE OF tasksMode ON cutover_state BEGIN SELECT RAISE(ABORT,'stopflip'); END",
      );
      expect((await run("switch", "--mode", "v2")).stdout).toContain("stopflip");
      sql.exec("DROP TRIGGER stopflip");
      await ok("switch", "--mode", "v2");
      await host.reload();
      host
        .database()
        .exec(
          "CREATE TRIGGER lostack BEFORE UPDATE ON cutover_recoveries BEGIN SELECT RAISE(ABORT,'lost ack'); END",
        );
      expect((await run("recover")).stdout).toContain("lost ack");
      host.database().exec("DROP TRIGGER lostack");
      const notice = host.sent.at(-1)!;
      host.events.set(notice.threadId, [
        { type: "message", createdAt: 1, data: { text: notice.text } },
      ]);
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
  expect((await ok("recover")).resumed).toEqual([routine.id]);
  expect((await ok("recover")).resumed).toEqual([]);
  expect(host.sent.filter((s) => s.text.includes("Rollback to v1"))).toHaveLength(2);
  await host.server.check.pass();
  await host.server.check.pass();
  expect(host.server.store.heldComments()).toEqual([]);
  expect(host.tasks.comments.filter((c) => c.body.includes("saved"))).toHaveLength(1);
});

test("drain and intervening edits fail closed", async () => {
  const { host, thread, run, sql, ok, freeze, path, read } = await fixture();
  host.updateThread(thread, { status: "active" });
  expect((await ok("inventory")).drained).toBe(false);
  await freeze(true);
  expect((await run("apply")).stdout).toContain("active crew");
  host.updateThread(thread, { status: "idle" });
  sql.exec("UPDATE crew_reports SET delivery_state='pending'");
  expect((await run("apply")).stdout).toContain("crew_reports");
  sql.exec("UPDATE crew_reports SET delivery_state='delivered'");
  const comment = host.report(key, thread);
  comment.delivery.state = "pending";
  expect((await run("apply")).stdout).toContain("notify-parent");
  comment.delivery.state = "delivered";
  sql.exec(
    "CREATE TRIGGER stop BEFORE UPDATE ON cutover_steps BEGIN SELECT RAISE(ABORT,'stop'); END",
  );
  expect((await run("apply")).stdout).toContain("stop");
  sql.exec("DROP TRIGGER stop");
  writeFileSync(path("NOTES.md"), "user edit");
  expect((await run("apply")).stdout).toContain("intervening edit");
  expect(read("NOTES.md")).toBe("user edit");
  writeFileSync(path("NOTES.md"), original);
  await ok("apply");
  writeFileSync(path("NOTES.md"), "second edit");
  expect((await run("rollback")).stdout).toContain("intervening edit");
  expect(read("NOTES.md")).toBe("second edit");
  writeFileSync(path("NOTES.md"), expected);
  await ok("rollback");
});

test("an incomplete apply reverses without touching unstarted edits", async () => {
  const { host, thread, run, sql, ok, freeze, path, read, meta } = await fixture();
  await freeze(true);
  const before = structuredClone(meta());
  sql.exec(
    "CREATE TRIGGER interrupted BEFORE UPDATE OF state ON cutover_steps WHEN NEW.state='applied' AND NEW.kind='title' BEGIN SELECT RAISE(ABORT,'lost title ack'); END",
  );
  expect((await run("apply")).stdout).toContain("lost title ack");
  sql.exec("DROP TRIGGER interrupted");
  writeFileSync(path("NOTES.md"), "user edit");
  await host.reload();
  await ok("rollback");
  expect(meta()).toEqual(before);
  expect(host.threads.get(thread)?.title).toBe("Old title");
  expect(read("NOTES.md")).toBe("user edit");
});

test("existing native-only evidence locks rollback even after deletion", async () => {
  const { captainId, run, sql, ok, freeze } = await fixture();
  await freeze(true);
  await ok("apply");
  sql
    .prepare(
      "INSERT INTO task_owners(captain_id,linear_issue_id,linear_issue_key,source,recorded_at) VALUES(?,?,'BBP-99','claimed',1)",
    )
    .run(captainId, uuid(99));
  expect((await run("rollback")).stdout).toContain("rollback window closed");
  sql.exec("DELETE FROM task_owners WHERE task_id IS NULL");
  expect((await run("switch", "--mode", "v1")).stdout).toContain("rollback window closed");
});
