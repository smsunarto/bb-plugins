import type { Database } from "./store/sql.ts";
import { dumpRows, loadOldDatabase } from "../../test/old-database.ts";
import { readFileSync } from "node:fs";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, onTestFinished, test } from "vite-plus/test";
import type { NoteItem, AskItem } from "../core/queue.ts";
import { uuid, V2Fake } from "../../test/tasks-v2-fake.ts";
import {
  captainHost,
  expectCliOk,
  makeShipSummary,
  parseCliJson,
  runPasses,
  type FakeOptions,
} from "../../test/test-host.ts";
import { DEFAULT_ROUTINES } from "./default-routines.ts";
import plugin from "./server.ts";

// The Captains and crew in the `linear` database; see `loadOldDatabase`.
const CAPTAIN = "thr_captain2";
const SHELVED = "thr_captain8";
const [MOVED_CREW, NATIVE_CREW] = ["thr_crew10", "thr_crew17"];
const HEAD = "a".repeat(40);
const OLD_PAGE = "/plugins/scott-tasks/tasks/task/BBPLUGINS-1";

const fixture = (name: string) =>
  readFileSync(new URL(`../../test/fixtures/${name}`, import.meta.url), "utf8");

/**
 * What the upgrade gives the rows of that database: an id of its own for each Captain, in every
 * column that held its thread, and the tables no older build had.
 */
function withCaptainIds(before: ReturnType<typeof dumpRows>): Record<string, unknown[]> {
  const captains = before["captains"] as { thread_id: string }[];
  const keys = new Map(
    captains.map(({ thread_id: id }) => [id, `cap_${id.slice("thr_".length)}`] as const),
  );
  const rows = Object.entries(before).map(([table, all]) => [
    table,
    all.map(({ thread_id, captain_id, key, ...row }) => ({
      ...row,
      ...(thread_id === undefined
        ? {}
        : table === "captains"
          ? { active_thread_id: thread_id, captain_id: keys.get(thread_id as string) }
          : { thread_id }),
      ...(captain_id === undefined
        ? {}
        : { captain_id: keys.get(captain_id as string) ?? captain_id }),
      ...(key === undefined
        ? {}
        : { key: String(key).replace(/thr_[^:]+/u, (id) => keys.get(id) ?? id) }),
    })),
  ]);
  return { ...Object.fromEntries(rows), captain_schema: [{ version: 1 }], crew_starts: [] };
}

/** A routine row once the plugin has given it the newest text of its default. */
function released(row: unknown) {
  const { default_key, seeded_hash } = row as { default_key: string; seeded_hash: string };
  const spec = DEFAULT_ROUTINES.find(({ key }) => key === default_key);
  const hash = spec?.released.at(-1);
  if (!spec || hash === seeded_hash) return row;
  return Object.assign({}, row, {
    instruction: readFileSync(
      new URL(`../../instructions/${spec.instructionFile}.md`, import.meta.url),
      "utf8",
    ).trim(),
    seeded_hash: hash,
    updated_at: expect.any(Number),
    // This bb holds none of the fixture's automations, so the change makes one.
    automation_id: expect.any(String),
  });
}

/** What the fixture's own session had no reason to write: a review round, a saved ladder, a ship. */
function addSettledRows(db: Database): void {
  db.prepare(
    `INSERT INTO review_rounds(captain_id,linear_issue_id,repo,host_id,target_repo,branch,round,version,
       base_ref,base_sha,current_sha,reviewer_thread_id,report_floor,findings_json,dispositions_json,
       accepted_decisions_json,fixture_refs_json,check_evidence_json,final_round,updated_at,bb_project_id)
     VALUES (?,?,'smsunarto/bb-plugins','host','smsunarto/bb-plugins','crew/one',2,1,'main',?,?,?,0,'[]','[]','[]','[]','[]',0,2000,'proj_plugins')`,
  ).run(CAPTAIN, uuid(3), "b".repeat(40), HEAD, MOVED_CREW);
  // An operator's decision about undoing the move, which this version no longer offers.
  db.prepare(
    "INSERT INTO maintenance_decisions(id,incident,action,head,expiresAt,state) VALUES (?,'INC-1','rollback',?,3000,'rejected')",
  ).run(uuid(90), HEAD);
  db.prepare("INSERT INTO role_ladders(role,rungs,updated_at) VALUES ('review',?,2000)").run(
    JSON.stringify([{ providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" }]),
  );
  db.prepare(
    `INSERT INTO asks(id,captain_id,task_key,kind,text,detail,asked_at,head,verdict,ship_path,ship_data,
       linear_issue_id,linear_issue_key)
     VALUES ('a5',?,'BBPLUGINS-1','ship','Ship BBPLUGINS-1?','',2500,?,'passed','pr',?,?,'BBP-3')`,
  ).run(CAPTAIN, HEAD, JSON.stringify({ ...makeShipSummary(HEAD), taskUrl: OLD_PAGE }), uuid(3));
}

async function upgraded() {
  let before: ReturnType<typeof dumpRows> = {};
  const host = await captainHost({
    v2: new V2Fake(),
    tasksDeadlineMs: 10_000,
    before(h) {
      loadOldDatabase(h.database(), "linear");
      addSettledRows(h.database());
      for (const thread of JSON.parse(fixture("linear.json")).threads) h.addThread(thread);
      before = dumpRows(h.database());
    },
  });
  return { host, before };
}

test("an install on Linear keeps every row through the upgrade and a second restart", async () => {
  const { host, before } = await upgraded();
  for (const table of ["captains", "asks", "notes", "issue_threads", "review_rounds", "routines"])
    expect(before[table]!.length, table).toBeGreaterThan(0);
  await runPasses(host);
  const after = withCaptainIds(before);
  // Tables added since, and default routines nobody edited whose text changed since.
  after.drive_purges = [];
  after.routines = after.routines!.map(released);
  expect(after["asks"]).toContainEqual(expect.objectContaining({ captain_id: "cap_captain2" }));
  expect(dumpRows(host.database())).toEqual(after);
  await host.reload();
  await runPasses(host);
  expect(dumpRows(host.database())).toEqual(after);
  // Nor did the start tell anyone anything, or write to Linear.
  expect(host.sdkCalls("threads.send")).toEqual([]);
});

test("after the upgrade its Captains, crew, asks, notes, rounds, routines and settings all still read", async () => {
  const { host } = await upgraded();
  const as = (argv: string) => host.runCli(argv.split(" "), { threadId: CAPTAIN });
  const rpc = <T>(method: string) => host.callRpc(method, { captainId: CAPTAIN }) as Promise<T>;
  for (const restart of [false, true]) {
    if (restart) await host.reload();
    const { store } = host.server;
    expect(store.liveCaptains().map((c) => [c.threadId, c.name])).toEqual([
      [CAPTAIN, "Plugins"],
      [SHELVED, "Shelved"],
    ]);
    // Crew: the thread that moved with its task, and the one started on Linear.
    const status = await as("status --all --json");
    expectCliOk(status);
    const { rows } = parseCliJson<{ rows: { thread: string | null; task: string }[] }>(
      status.stdout,
    );
    const crew = rows.filter((r) => r.thread !== null);
    expect(crew.map((r) => [r.thread, r.task]).sort()).toEqual([
      [MOVED_CREW, "BBP-3"],
      [NATIVE_CREW, "BBP-4"],
    ]);
    // Asks and notes name their Linear issue. A moved one links it from the record of the move, and
    // one made on Linear once the app watches its team. As before, the note on a task that was
    // closed before the move (n2) is kept but not listed.
    const { items: asks } = await rpc<{ items: AskItem[] }>("asks");
    const links = (items: (AskItem | NoteItem)[]) =>
      Object.fromEntries(items.map((i) => [i.id, [i.task, i.taskUrl ?? null]]));
    expect(links(asks)).toEqual({
      a1: ["BBP-3", "https://linear.app/team/issue/BBP-3"],
      a4: ["BBP-4", null],
      a5: ["BBP-3", "https://linear.app/team/issue/BBP-3"],
    });
    // The ship question's card was saved with a page of local Tasks, which no longer exists.
    expect(asks.find((a) => a.id === "a5")!.ship).toMatchObject({
      head: HEAD,
      taskUrl: "https://linear.app/team/issue/BBP-3",
    });
    expect(JSON.stringify(asks)).not.toContain(OLD_PAGE);
    const { items: notes } = await rpc<{ items: NoteItem[] }>("notes");
    expect(links(notes)).toEqual({
      n1: ["BBP-3", "https://linear.app/team/issue/BBP-3"],
      n3: ["BBP-4", null],
    });
    expect(store.reviewRound(CAPTAIN, uuid(3))).toMatchObject({ round: 2, currentSha: HEAD });
    expect(store.routinesOf(CAPTAIN).map((r) => r.name)).toContain("Sweep");
    expect(store.routinesOf(SHELVED)).toHaveLength(4);
    expect(store.unseenRules(CAPTAIN, "thr_new").map((r) => r.text)).toEqual(["Use few workers"]);
    const role = await as("role show");
    expectCliOk(role);
    expect(role.stdout).toMatch(/^implement  saved /u);
    expect(store.ladderJson("review")).toContain("gpt-6-astra");
    // A task's old key says which issue it is now, and a closed one's where it was archived.
    expect((await as("task show BBPLUGINS-1")).stderr).toContain("BBP-3");
    expect((await as("task show BBPLUGINS-2")).stderr).toContain("BBPLUGINS-2");
  }
  // And it goes on working there: an old question can be answered.
  await host.callRpc("resolveAsk", { askId: "a1", answer: "Redis" });
  expect(host.server.store.ask("a1")).toMatchObject({ answer: "Redis" });
  // Maintenance still turns on, and its banner still reads the old decision.
  expectCliOk(await host.runCli(["maintenance", "on", "--reason", "check"]));
  expect(await host.callRpc("maintenanceStatus", {})).toMatchObject({
    enabled: true,
    decisions: [{ action: "rollback", state: "rejected" }],
  });
});

test("an install still on local Tasks says it needs Linear and how to go on, and nothing in it changes", async () => {
  const host = createFakePluginHost({ pluginId: "captain" });
  let current = host;
  onTestFinished(() => current.harness.lifecycle.dispose());
  loadOldDatabase(host.bb.storage.database(), "local-tasks");
  const before = dumpRows(host.bb.storage.database());
  await plugin(host.bb);
  for (const restart of [false, true]) {
    if (restart) current = await current.harness.lifecycle.reload(plugin);
    const { behavior } = current.harness;
    for (const argv of [
      ["status"],
      ["new", "--name", "X"],
      ["migrate", "status"],
      ["--help"],
      [],
    ]) {
      const refused = await behavior.runCli(argv, { threadId: CAPTAIN });
      expect(refused.exitCode, argv.join(" ")).not.toBe(0);
      expect(refused.stderr).toContain("This version of Captain needs Linear");
      expect(refused.stderr).toContain("Nothing was changed or deleted");
      expect(refused.stderr).toContain("linear-cutover-checklist.md");
    }
    const problem = await behavior.callRpc("linearProblem", {});
    expect(problem).toMatchObject({
      reason: expect.stringContaining("needs Linear"),
      fix: expect.stringContaining("b9eb54e457"),
    });
    await expect(behavior.callRpc("captains", {})).rejects.toThrow("needs Linear");
    expect(dumpRows(current.bb.storage.database())).toEqual(before);
  }
  // Nor does it touch anything else on this bb.
  expect(host.harness.inspection.sdk.calls).toEqual([]);
});

test("a fresh install starts on Linear with no migration step", async () => {
  const host = await captainHost();
  expect(await host.callRpc("linearProblem", {})).toBeNull();
  expectCliOk(await host.runCli(["new", "--name", "Plugins", "--repo", "bb-plugins"]));
  // An older Captain, put back later, must find this install on Linear too.
  expect(host.database().prepare("SELECT tasksMode, phase FROM cutover_state").get()).toEqual({
    tasksMode: "v2",
    phase: "applied",
  });
  await host.reload();
  expect(host.server.store.liveCaptains()).toHaveLength(1);
});

/** A Linear Agent plugin bb refuses to call. */
const tasksGone = (code: string) => ({
  v2: Object.assign(new V2Fake(), {
    handle: () => {
      throw Object.assign(new Error("HTTP 503"), { code });
    },
  }),
});

test.each<[string, FakeOptions, string, string]>([
  [
    "with no Linear Agent plugin",
    tasksGone("plugin_not_found"),
    "the Linear Agent plugin (linear-agent) is not installed",
    "connect Linear with bb linear install",
  ],
  [
    "with the Linear Agent plugin disabled",
    tasksGone("plugin_not_running"),
    "the Linear Agent plugin (linear-agent) is not running",
    "bb plugin enable linear-agent",
  ],
  ["with no Linear team granted", { teams: [] }, "Linear grants bb no team", "bb linear install"],
])(
  "a fresh install %s starts, and says what is missing and how to connect",
  async (_, options, reason, fix) => {
    const host = await captainHost(options);
    expect(await host.callRpc("linearProblem", {})).toMatchObject({
      reason: expect.stringContaining(reason),
      fix: expect.stringContaining(fix),
    });
    const refused = await host.runCli(["new", "--name", "Plugins", "--repo", "bb-plugins"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(fix);
    expect(await host.callRpc("captains", {})).toMatchObject({ ids: [] });
    expect(host.sdkCalls("threads.spawn")).toEqual([]);
  },
);
