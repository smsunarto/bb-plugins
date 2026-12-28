import { expect, test } from "vitest";
import { captainSession } from "../../test/test-host.ts";
import { commandPolicies } from "./cli.ts";
import { rpcPolicies } from "./rpc.ts";

test("every CLI and RPC entry has an explicit maintenance policy", async () => {
  const { host, as, rpc, captainId } = await captainSession();
  const { store } = host.server;
  const all = [
    [
      commandPolicies,
      "maintenance drop-comment|role set|role import|role rollback|new|switch-model|archive|repo bind|repo add|repo remove|create|claim|release|dispatch|round update|round rescope|verdict|report|milestone|task status|ack|tell|ask|routine add|routine update|routine pause|routine resume|routine run|routine remove",
      "ask resolve|routine fire",
      "maintenance decision open|maintenance decision approve|maintenance decision reject|maintenance decision list|migrate inventory|migrate switch|migrate canary|migrate recover|migrate rollback|migrate apply|migrate dry-run|maintenance on|maintenance off|role show|maintenance status|repo list|drive read|drive write|round show|report show|task list|task show|ask bind|ask show|post|post clear|status|routine list|routine show|icon",
    ],
    [
      rpcPolicies,
      "retryObligation|adopt|newCaptain|continueCrew|reopenBrowser|routineAction|saveRoutine",
      "resolveAsk|shipReady|dismiss|finishSteps|itemImageResult",
      "maintenanceStatus|answerMaintenance|setLadder|setHidden|seeNote|moveSteps|defer|setIcon|ladders|captains|hiddenCaptains|homeProjects|asks|notes|crew|crewRoster|tasks|activeTasks|drive|needsYou|crewOf|adoptOptions|icons|captainIcons|routines|routinePresets|routineRuns|shipReview|shipTaskTitle",
    ],
  ] as const;
  await store.guarded("freeze", async () =>
    expect((await as(["maintenance", "on"])).stderr).toContain("in flight"),
  );
  expect((await as(["maintenance", "on"])).exitCode).toBe(0);
  for (const [policies, frozen, record, allowed] of all) {
    const names = (value: string) =>
      Object.keys(policies)
        .filter((k) => Reflect.get(policies, k) === value)
        .sort();
    expect(names("freeze")).toEqual(frozen.split("|").sort());
    expect(names("record")).toEqual(record.split("|").sort());
    expect(names("allow")).toEqual(allowed.split("|").sort());
  }
  const calls = {
    "maintenance drop-comment": ["a1"],
    "role set": ["implement", "--permission-mode", "auto"],
    "role import": [],
    "role rollback": [],
    new: ["--name", "Other", "--repo", "Sample"],
    archive: [],
    "switch-model": [],
    "repo add": ["Sample"],
    "repo bind": ["Sample", "--team", "ABC"],
    "repo remove": ["Sample"],
    ack: ["report", "x"],
    tell: ["--all", "--message", "test"],
    ask: ["Test?"],
    claim: ["TEST-1"],
    release: ["TEST-1"],
    report: ["TEST-1", "--body-file", "missing"],
    milestone: ["TEST-1", "--body", "test"],
    dispatch: ["TEST-1", "--role", "Implement"],
    create: ["--project", "TEST", "--title", "test"],
    "round update": ["TEST-1"],
    "round rescope": ["TEST-1"],
    verdict: ["TEST-1", "review", "passed"],
    "task status": ["TEST-1", "done"],
    "routine add": ["--name", "test", "--prompt-file", "missing"],
    "routine update": ["r1", "--name", "test"],
    "routine pause": ["r1"],
    "routine resume": ["r1"],
    "routine remove": ["r1"],
    "routine run": ["r1"],
  };
  const inputs = {
    retryObligation: { captainId, obligationKind: "report", obligationId: "x" },
    newCaptain: { name: "Other", repos: [] },
    adopt: {
      captainId,
      threadId: captainId,
      role: "implement",
      task: { kind: "existing", key: "TEST-1" },
    },
    continueCrew: { threadId: captainId },
    reopenBrowser: {
      captainId,
      threadId: captainId,
      sessionId: "00000000-0000-0000-0000-000000000000",
    },
    routineAction: { captainId, routineId: "r1", action: "run" },
    saveRoutine: {
      captainId,
      routine: { name: "test", instruction: "test", schedule: { at: 10000 } },
    },
  };
  expect(Object.keys(calls).sort()).toEqual(all[0][1].split("|").sort());
  expect(Object.keys(inputs).sort()).toEqual(all[1][1].split("|").sort());
  for (const [name, args] of Object.entries(calls))
    expect((await as([...name.split(" "), ...args])).stderr, name).toContain("maintenance");
  for (const [name, input] of Object.entries(inputs))
    await expect(rpc(name, input), name).rejects.toThrow(/maintenance/);
});

test("operator decisions bind the entire scope and survive reload without touching migrated state", async () => {
  const { host, run, as, rpc } = await captainSession();
  const cmd = ["maintenance", "decision"];
  const head = "a".repeat(40);
  const expiresAt = host.now() + 60000;
  const args = ["--incident", "INC-1", "--head", head, "--expires", String(expiresAt), "--action"];
  const open = (action: string) => run([...cmd, "open", "--json", ...args, action]);
  expect((await open("rollback")).stderr).toContain("off");
  await as(["maintenance", "on"]);
  expect((await as(["post", "Blocked", "--kind", "blocker"])).exitCode).toBe(0);
  const rows = (table: string) =>
    host
      .database()
      .prepare("SELECT * FROM " + table)
      .all();
  const snapshot = () =>
    ["asks", "notes", "issue_verdicts", "write_intents", "cutover_state"].map(rows);
  const before = snapshot();
  for (const a of ["review", "ship", "rollback and ship"])
    expect((await open(a)).exitCode).not.toBe(0);
  expect(rows("maintenance_decisions")).toHaveLength(0);
  const { id } = JSON.parse((await open("resume-cutover")).stdout);
  const scope = { id, head, expiresAt, incident: "INC-1", action: "resume-cutover" };
  const answer = (verb: string) => [...cmd, verb, "--id", id, ...args, scope.action];
  await host.reload();
  for (const verb of ["approve", "reject"]) {
    for (const thread of ["thr_crew", "thr_captain"])
      expect((await run(answer(verb), thread)).stderr).toContain("Operator only");
    expect((await as(answer(verb))).stderr).toContain("Operator only");
    await expect(
      host.callRpc(
        "answerMaintenance",
        { ...scope, answer: verb === "approve" ? "approved" : "rejected" },
        { experimental_caller: { kind: "plugin", pluginId: "x" } },
      ),
    ).rejects.toThrow(/Operator only/);
  }
  for (const change of [
    { head: "b".repeat(40) },
    { incident: "INC-2" },
    { action: "rollback" },
    { expiresAt: expiresAt + 1 },
  ])
    await expect(
      rpc("answerMaintenance", { ...scope, ...change, answer: "approved" }),
    ).rejects.toThrow(/scope mismatch/);
  expect(rows("maintenance_decision_audit")).toHaveLength(1);
  expect((await run(answer("approve"))).exitCode).toBe(0);
  await host.reload();
  const audit = rows("maintenance_decision_audit");
  expect(audit).toHaveLength(2);
  for (const v of ["approve", "reject"])
    expect((await run(answer(v))).stderr).toContain("already answered");
  expect(rows("maintenance_decision_audit")).toEqual(audit);
  expect(rows("maintenance_decisions")).toMatchObject([{ state: "approved" }]);
  expect(snapshot()).toEqual(before);
});

test("expiry, rollback closure and incomplete migration fail closed", async () => {
  const { host, run, as, rpc } = await captainSession();
  await as(["maintenance", "on"]);
  const expiresAt = host.now() + 1000;
  const open = (action: string) =>
    run([
      "maintenance",
      "decision",
      "open",
      "--action",
      action,
      "--incident",
      "INC",
      "--head",
      "a".repeat(40),
      "--expires",
      String(expiresAt),
      "--json",
    ]);
  const scope = async (action: string) => {
    const { id, head, incident } = JSON.parse((await open(action)).stdout);
    return { id, head, incident, action, expiresAt };
  };
  const rollback = await scope("rollback");
  const resume = await scope("resume-cutover");
  host.server.store.cutover.close();
  await host.reload();
  expect((await open("rollback")).stderr).toContain("closed");
  await expect(rpc("answerMaintenance", { ...rollback, answer: "approved" })).rejects.toThrow(
    /closed/,
  );
  await rpc("answerMaintenance", { ...rollback, answer: "rejected" });
  expect(host.server.store.cutover.state().rollback_closed_at).not.toBeNull();
  host.setNow(expiresAt + 1);
  for (const answer of ["approved", "rejected"])
    await expect(rpc("answerMaintenance", { ...resume, answer })).rejects.toThrow(/expired/);
  expect(await rpc("maintenanceStatus")).toMatchObject({
    rollback: "closed",
    decisions: [{ state: "expired" }, { state: "rejected" }],
  });
  const off = async () => expect((await as(["maintenance", "off"])).stderr).toContain("incomplete");
  await host.server.store.cutover.exclusive(off);
  host.database().exec("UPDATE cutover_state SET phase='applying'");
  await off();
  expect(host.server.store.maintenance().enabled).toBe(true);
  expect(
    host
      .database()
      .prepare("SELECT event FROM maintenance_decision_audit WHERE id=?")
      .all(resume.id),
  ).toEqual([{ event: "open" }]);
});

test("a second freeze cannot revive an interrupted operator decision", async () => {
  const { host, as, run, rpc } = await captainSession();
  await as(["maintenance", "on"]);
  const expiresAt = host.now() + 60000;
  const head = "b".repeat(40);
  const { id } = JSON.parse(
    (
      await run([
        "maintenance",
        "decision",
        "open",
        "--incident",
        "INC",
        "--action",
        "rollback",
        "--head",
        head,
        "--expires",
        String(expiresAt),
        "--json",
      ])
    ).stdout,
  );
  const original = host.server.store.maintenance();
  host.setNow(host.now() + 5000);
  expect((await run(["maintenance", "on", "--reason", "retry"], "thr_crew")).exitCode).toBe(0);
  await host.reload();
  expect(host.server.store.maintenance()).toEqual(original);
  expect(host.server.store.decisions(host.now())).toMatchObject([{ id, state: "open" }]);
  expect(host.database().prepare("SELECT event FROM maintenance_decision_audit").all()).toEqual([
    { event: "open" },
  ]);
  await as(["maintenance", "off"]);
  await host.reload();
  await as(["maintenance", "on"]);
  await expect(
    rpc("answerMaintenance", {
      id,
      incident: "INC",
      action: "rollback",
      head,
      expiresAt,
      answer: "approved",
    }),
  ).rejects.toThrow(/cancelled/);
  expect(
    JSON.parse((await run(["maintenance", "decision", "list", "--json"])).stdout),
  ).toMatchObject([{ id, state: "cancelled" }]);
});

test("status selects active decisions and ten recent rows while list retains history", async () => {
  const { host, as, run, rpc } = await captainSession();
  await as(["maintenance", "on"]);
  const insert = host.database().prepare("INSERT INTO maintenance_decisions VALUES(?,?,?,?,?,?)");
  for (let i = 0; i < 16; i++)
    insert.run(
      String(i),
      "INC",
      "rollback",
      "a".repeat(40),
      host.now() + (i === 1 ? -1 : 1000),
      i < 2 || i === 15 ? "open" : "rejected",
    );
  const ids = ["15", "14", "13", "12", "11", "10", "9", "8", "7", "6", "0"];
  expect(host.server.store.decisions(host.now(), true).map((d) => d.id)).toEqual(ids);
  expect(await rpc("maintenanceStatus")).toMatchObject({ decisions: ids.map((id) => ({ id })) });
  expect(
    JSON.parse((await run(["maintenance", "decision", "list", "--json"])).stdout),
  ).toHaveLength(16);
});
