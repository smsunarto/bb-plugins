import { expect, test } from "vitest";
import { captainHost, newCaptain, writeDrive } from "../../test/test-host.ts";
import { bound, uuid, V2Fake, v2Session } from "../../test/tasks-v2-fake.ts";
import { bindings, VALIDATE_TTL_MS } from "./native-bindings.ts";
import { contract } from "./tasks-v2-contract.ts";
import { selectTasksClient } from "./tasks-v2.ts";

const create = (project = "BBP") => `create --project ${project} --title Native`;
const unboundArgs = ["--name", "Test", "--repo", "bb-plugins", "--unbound"];

test("mixed bound/unbound Overview, list, remove and exact bind guidance", async () => {
  const v2 = new V2Fake();
  v2.projectMaps.set("proj_rampage", null);
  const { ok, stderr, as, host, captainId, rpc } = await v2Session({
    v2,
    captainArgs: ["--name", "Personal", "--repo", "bb-plugins,rampage"],
  });
  expect((await as(["repo", "list", "--json"])).stdout).toContain("proj_rampage");
  await stderr(create("proj_rampage"), "bb captain repo bind proj_rampage --team");
  await ok(create());
  expect(await rpc("tasks", { captainId })).toMatchObject({
    tasks: [{ key: "BBP-30" }],
    unavailable: [],
  });
  await ok("repo remove proj_rampage");
  await ok("repo add rampage --unbound");
  await host.reload();
  expect(host.server.registry.get(captainId)?.repos[1]?.linearTeamId).toBeNull();
  expect(v2.calls.every((c) => c === "version" || c.startsWith("v2"))).toBe(true);
});

test("same prefix across orgs needs UUID and distinct project IDs, duplicate binding refused", async () => {
  const v2 = new V2Fake();
  const other = v2.addTeam("BBP", "proj_rampage", null);
  const { ok, fail, stderr, asJson } = await v2Session({ v2 });
  await fail("repo add rampage --team BBP");
  await stderr(`repo add rampage --team ${bound.teamId}`, "duplicate");
  await ok("repo add rampage --unbound");
  expect((await asJson(["repo", "bind", "rampage", "--team", other.teamId])).result.exitCode).toBe(
    0,
  );
  await fail(create());
  await ok(create("proj_rampage"));
  expect(v2.tasks.at(-1)).toMatchObject({
    teamId: other.teamId,
    organizationId: other.organizationId,
  });
});

test("triage maps to backlog, missing review blocks new and existing bindings", async () => {
  const { v2, ok, stderr } = await v2Session();
  await ok(create());
  v2.maps.set(
    bound.teamId,
    v2.maps.get(bound.teamId)!.filter(([, name]) => name !== "In Review"),
  );
  await stderr(create(), "invalid_state_map");
  await expect(newCaptain(await captainHost({ tasksMode: "v2", v2 }))).rejects.toThrow(
    /invalid_state_map/u,
  );
});

test("renamed team survives null and labelScoped with warnings and keeps legacy key", async () => {
  const { v2, ok, host, captainId, store } = await v2Session();
  host.bb.storage.database().prepare("UPDATE captain_repos SET tasks_project_key='OLD'").run();
  v2.teams[0]!.key = "NEW";
  for (const map of [null, { kind: "labelScoped" }]) {
    v2.projectMap = map;
    await ok(create("proj_plugins"));
  }
  expect(store.captain(captainId)?.repos[0]).toMatchObject({
    linearTeamKey: "NEW",
    tasksProjectKey: "OLD",
  });
  expect(JSON.stringify(host.logs())).toContain("continuing with stored team");
});

test.each([
  { kind: "ambiguous", teamIds: [bound.teamId, uuid(41)] },
  { kind: "mapped", teamId: uuid(41) },
])("projectMap conflict %j isolates the affected repo", async (map) => {
  const v2 = new V2Fake();
  v2.addTeam("ALT", "proj_rampage");
  const { ok, stderr, rpc, captainId } = await v2Session({ v2 });
  await ok("repo add rampage");
  v2.projectMap = map;
  await stderr(create(), "projectMap conflict");
  await ok(create("ALT"));
  expect(await rpc("tasks", { captainId })).toMatchObject({
    tasks: [{ key: "ALT-30" }],
    unavailable: ["proj_plugins"],
  });
});

test("grant loss and cross-team moves pause dispatch before attach", async () => {
  const { v2, stderr } = await v2Session();
  v2.fail("v2GetTaskByKey", "wrong_team");
  await stderr("dispatch BBP-3 --role Implement", "wrong_team");
  v2.teams = [];
  await stderr(create(), "grant lost");
  expect(v2.calls).not.toContain("v2TaskThreadsAttach");
});

test("bound dispatch attaches and advances backlog, unbound repos are absent from adoption", async () => {
  const { v2, host, as, rpc, adopt, dispatch, captainId } = await v2Session();
  await as(["repo", "add", "rampage", "--unbound"]);
  host.bb.storage
    .database()
    .prepare("UPDATE captain_repos SET tasks_project_key='RAMP' WHERE bb_project_id='proj_rampage'")
    .run();
  await host.reload();
  for (const [f, body] of [
    ["RAMP", "Legacy rule"],
    ["null", "Null rule"],
    ["BBP", "Bound rule"],
  ] as const)
    writeDrive(host, captainId, `repos/${f}.md`, body);
  const config = (id: string) =>
    host.resolveConfig({ thread: { id: "thr_crew", parentThreadId: captainId }, project: { id } });
  expect((await config("proj_rampage")).instructions).not.toMatch(/Legacy rule|Null rule/u);
  expect((await config("proj_plugins")).instructions).toContain("Bound rule");
  host.addThread({ id: "thr_side", status: "idle", title: "Side" });
  const menu = await rpc<{ captains: { repos: { key: string }[] }[] }>("adoptOptions", {
    threadId: "thr_side",
    open: 1,
  });
  expect(menu.captains[0]?.repos.map((r) => r.key)).toEqual(["BBP"]);
  expect(await adopt("thr_side", { kind: "new", projectKey: "RAMP", title: "Side" })).toMatchObject(
    { ok: false },
  );
  await dispatch("BBP-3");
  expect(v2.tasks[0]?.status).toBe("in_progress");
  expect(v2.calls).toContain("v2TaskThreadsAttach");
});

test("new unbound, strict keys, map conflicts and label-only projects", async () => {
  const v2 = new V2Fake();
  const other = v2.addTeam("BBP");
  const { ok, fail, stderr, store, captainId } = await v2Session({ v2, captainArgs: unboundArgs });
  expect(v2.calls).toEqual([]);
  for (const team of ["LONGNAME", "bbp", "1TEAM", other.teamId])
    await fail(`repo bind proj_plugins --team ${team}`);
  v2.projectMap = { kind: "ambiguous", teamIds: [bound.teamId, other.teamId] };
  await stderr(`repo bind proj_plugins --team ${bound.teamId}`, "ambiguous");
  v2.projectMap = { kind: "labelScoped" };
  await ok("repo add rampage");
  expect(store.captain(captainId)?.repos.map((r) => r.linearTeamId)).toEqual([null, null]);
  await fail("dispatch BBP-3 --role Implement");
  expect(v2.calls).not.toContain("v2GetTaskByKey");
});

test("UUID detail detects a move between key lookup and close and never sends the write", async () => {
  const { v2, stderr } = await v2Session();
  v2.fail("v2GetTask", "wrong_team");
  await stderr("task status BBP-3 done", "wrong_team");
  expect(v2.calls).not.toContain("v2UpdateTask");
});

test("explicit native new can remove its last unbound project and remain in inventory", async () => {
  const { ok, store, captainId } = await v2Session({ captainArgs: unboundArgs });
  await ok("repo remove proj_plugins");
  expect(store.allCaptains()).toMatchObject([{ threadId: captainId, repos: [] }]);
});

test("UUID lookup refreshes a key and duplicate attachments pause before detach", async () => {
  const { v2, store, captainId, tasks } = await v2Session();
  v2.tasks[0]!.key = "NOW-3";
  expect(await tasks.getTask(uuid(3))).toMatchObject({ key: "NOW-3" });
  expect(store.captain(captainId)?.repos[0]?.linearTeamKey).toBe("NOW");
  v2.teams[0]!.key = "NOW";
  v2.links.push({ ...v2.links[0]!, id: uuid(800) });
  await expect(tasks.detachThread({ taskId: uuid(3), threadId: "thr_a" })).rejects.toThrow(
    /ambiguous thread attachment/u,
  );
  expect(v2.calls).not.toContain("v2TaskThreadsDetach");
});

test("native project pages respect the requested limit and cursor", async () => {
  const { tasks } = await v2Session();
  const projectId = (await tasks.listProjects())[0]!.id;
  const first = await tasks.listOpenTasks({ projectId, limit: 1 });
  expect(first.tasks.map((t) => t.key)).toEqual(["BBP-3"]);
  expect(first.nextCursor).toBeTruthy();
  const second = await tasks.listOpenTasks({ projectId, limit: 1, cursor: first.nextCursor! });
  expect(second.tasks.map((t) => t.key)).toEqual(["BBP-4"]);
});

test("validate caches within TTL and invalidates immediately on expiry, binding change, or grant/conflict fault", async () => {
  let clock = 100_000;
  const { v2, host, store, registry, scope, captainId } = await v2Session({ clearCalls: true });
  const client = selectTasksClient(host.bb, "v2");
  const binds = bindings(
    client,
    store,
    registry,
    () => {},
    () => clock,
  );

  await binds.validate(scope);
  await binds.validate(scope);
  expect(v2.callsOf("v2ListTeams")).toHaveLength(1);
  expect(v2.callsOf("v2GetStateMap")).toHaveLength(1);

  // Expiry after VALIDATE_TTL_MS forces revalidation.
  clock += VALIDATE_TTL_MS + 1;
  await binds.validate(scope);
  expect(v2.callsOf("v2ListTeams")).toHaveLength(2);

  // Any unauthorized/scope_mismatch/wrong_team/conflict client failure invalidates immediately.
  for (const code of ["unauthorized", "scope_mismatch", "wrong_team", "conflict"] as const) {
    const before = v2.callsOf("v2ListTeams").length;
    v2.fail("v2GetTask", code);
    await client.getTask(
      contract.getTask.input.parse({
        organizationId: bound.organizationId,
        teamId: bound.teamId,
        taskId: uuid(3),
        consistency: "fresh",
      }),
    );
    v2.overrides.delete("v2GetTask");
    await binds.validate(scope);
    expect(v2.callsOf("v2ListTeams")).toHaveLength(before + 1);
  }

  // Binding changes via registry invalidate immediately.
  const beforeRepoChange = v2.callsOf("v2ListTeams").length;
  registry.setRepos(captainId, store.captain(captainId)!.repos);
  await binds.validate(scope);
  expect(v2.callsOf("v2ListTeams")).toHaveLength(beforeRepoChange + 1);
});
