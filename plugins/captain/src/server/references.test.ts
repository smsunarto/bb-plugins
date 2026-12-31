import { expect, test } from "vite-plus/test";
import { captainSession } from "../../test/test-host.ts";
import {
  excludedEntry,
  migratedEntry,
  migrationManifest,
  openTestAsk,
  sealManifest,
  task,
  uuid,
  v2Session,
} from "../../test/tasks-v2-fake.ts";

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

test("a damaged record of old keys fails closed; an exact match is allowed", async () => {
  const { host, ok, stderr } = await v2Session();
  await ok("task show BBP-3");
  sealManifest(host, fixture(null, 3).manifest);
  await ok("task show BBP-3");
  host.bb.storage.database().exec("DELETE FROM migration_checkpoints");
  await stderr("task show BBP-3", "manifest");
});
test.each(["create", "claim", "dispatch"])(
  "%s enables bare commands for the current occupant until release",
  async (source) => {
    const { v2, store, ok, stderr, captainId, host } = await v2Session();
    const number = source === "create" ? 30 : 3;
    const key = `BBP-${number}`;
    const override = `--issue ${uuid(number)}`;
    const { manifest, migrated } = fixture(null, 4, key);
    sealManifest(host, manifest);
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
  const { v2, ok, fail, stderr, host, captainId, adopt, store } = await v2Session();
  const { manifest, migrated } = fixture();
  sealManifest(host, manifest);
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
test("rows archived with an unmoved task never join reads, updates or taskless dedupe", async () => {
  const { host, captainId: c } = await captainSession();
  const db = host.bb.storage.database();
  db.exec(`INSERT INTO asks(id,captain_id,kind,task_key,text,detail,asked_at,answer,answer_delivered_at,dismissed_at,excluded_archive_locator) VALUES('a1','${host.captainKey(c)}','access','BBP-8','old','',1,'dismissed',2,2,'{}');
 INSERT INTO fallbacks(failed_thread_id,captain_id,task_id,task_key,role,from_rung,from_label,skipped,created_at,woke_at,excluded_archive_locator) VALUES('thr_history','${host.captainKey(c)}','closed','BBP-8','review',1,'x','[]',1,2,'{}');
 INSERT INTO issue_verdicts(task_id,task_key,field,value,written_at,recorded_at,excluded_archive_locator) VALUES('closed','BBP-8','review','passed','then',1,'{}');`);
  const { store } = host.server;
  expect(store.ask("a1")).toBeNull();
  expect(store.findDismissedAsk(c, "access", null, { text: "old" })).toBeNull();
  expect(store.fallback("thr_history")).toBeNull();
  expect(store.verdictsOf(["closed"])).toEqual(new Map());
  store.setFallbackHoldChecked("thr_history", 9);
  expect(db.prepare("SELECT held_checked_at AS at FROM fallbacks").get()).toEqual({ at: null });
  const ask = openTestAsk(store, c, {
    taskKey: "BBP-4",
    issueId: uuid(4),
    text: "new",
    options: [],
  });
  db.exec("UPDATE captain_maintenance SET enabled=1");
  expect(store.answerAsk(ask.id, "ok", "user", 1)).toBe(true);
  expect(db.prepare("SELECT id FROM held_answer_comments").all()).toEqual([{ id: ask.id }]);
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
  const { v2, ok, stderr, host } = await v2Session();
  const { manifest, migrated } = fixture();
  sealManifest(host, manifest);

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
