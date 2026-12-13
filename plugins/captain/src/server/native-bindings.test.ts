import { bindings } from "./native-bindings.ts";
import { nativeTasks } from "./native-tasks.ts";
import { selectTasksClient } from "./tasks-v2.ts";
import { expect, test } from "vitest";
import { captainHost, captainSession, newCaptain, writeDrive } from "../../test/test-host.ts";
import { bound, uuid, V2Fake, refusal } from "../../test/tasks-v2-fake.ts";

const create = (project = "BBP") => ["create", "--project", project, "--title", "Native"];
const other = { organizationId: uuid(40), teamId: uuid(41), key: "BBP", name: "Other" };
function multi() {
  const fake = new V2Fake();
  fake.teams.push(other);
  fake.maps.set(other.teamId, structuredClone(fake.maps.get(bound.teamId)!));
  return fake;
}
test("mixed bound/unbound Overview, list, remove and exact bind guidance", async () => {
  const v2 = new V2Fake();
  v2.projectMaps.set("proj_rampage", null);
  const { as, host, captainId, rpc } = await captainSession({
    tasksMode: "v2",
    v2,
    captainArgs: ["--name", "Personal", "--repo", "bb-plugins,rampage"],
  });
  expect((await as(["repo", "list", "--json"])).stdout).toContain("proj_rampage");
  expect((await as(create("proj_rampage"))).stderr).toContain(
    "bb captain repo bind proj_rampage --team",
  );
  expect((await as(create())).exitCode).toBe(0);
  expect(await rpc("tasks", { captainId })).toMatchObject({
    tasks: [{ key: "BBP-30" }],
    unavailable: [],
  });
  expect((await as(["repo", "remove", "proj_rampage"])).exitCode).toBe(0);
  expect((await as(["repo", "add", "rampage", "--unbound"])).exitCode).toBe(0);
  await host.reload();
  expect(host.server.registry.get(captainId)?.repos[1]?.linearTeamId).toBeNull();
  expect(v2.calls.every((c) => c === "version" || c.startsWith("v2"))).toBe(true);
});
test("same prefix across orgs needs UUID and distinct project IDs, duplicate binding refused", async () => {
  const v2 = multi();
  v2.projectMaps.set("proj_rampage", null);
  const { as, asJson } = await captainSession({ tasksMode: "v2", v2 });
  expect((await as(["repo", "add", "rampage", "--team", "BBP"])).exitCode).not.toBe(0);
  expect((await as(["repo", "add", "rampage", "--team", bound.teamId])).stderr).toContain(
    "duplicate",
  );
  expect((await as(["repo", "add", "rampage", "--unbound"])).exitCode).toBe(0);
  expect((await asJson(["repo", "bind", "rampage", "--team", other.teamId])).result.exitCode).toBe(
    0,
  );
  expect((await as(create())).exitCode).not.toBe(0);
  expect((await as(create("proj_rampage"))).exitCode).toBe(0);
  expect(v2.tasks.at(-1)).toMatchObject({
    teamId: other.teamId,
    organizationId: other.organizationId,
  });
});
test("triage maps to backlog, missing review blocks new and existing bindings", async () => {
  const v2 = new V2Fake();
  const { as } = await captainSession({ tasksMode: "v2", v2 });
  expect((await as(create())).exitCode).toBe(0);
  v2.maps.set(
    bound.teamId,
    v2.maps.get(bound.teamId)!.filter(([, name]) => name !== "In Review"),
  );
  expect((await as(create())).stderr).toContain("invalid_state_map");
  const host = await captainHost({ tasksMode: "v2", v2 });
  await expect(newCaptain(host)).rejects.toThrow(/invalid_state_map/u);
});
test("renamed team survives null and labelScoped with warnings and keeps legacy key", async () => {
  const v2 = new V2Fake();
  const { as, host, captainId } = await captainSession({ tasksMode: "v2", v2 });
  host.bb.storage.database().prepare("UPDATE captain_repos SET tasks_project_key='OLD'").run();
  v2.teams[0]!.key = "NEW";
  for (const map of [null, { kind: "labelScoped" }]) {
    v2.projectMap = map;
    expect((await as(create("proj_plugins"))).exitCode).toBe(0);
  }
  expect(host.server.store.captain(captainId)?.repos[0]).toMatchObject({
    linearTeamKey: "NEW",
    tasksProjectKey: "OLD",
  });
  expect(JSON.stringify(host.logs())).toContain("continuing with stored team");
});
test.each([
  { kind: "ambiguous", teamIds: [bound.teamId, other.teamId] },
  { kind: "mapped", teamId: other.teamId },
])("projectMap conflict %j isolates the affected repo", async (map) => {
  const v2 = multi();
  v2.teams[1] = { ...other, key: "ALT" };
  v2.projectMaps.set("proj_rampage", { kind: "mapped", teamId: other.teamId });
  const { as, rpc, captainId } = await captainSession({ tasksMode: "v2", v2 });
  expect((await as(["repo", "add", "rampage"])).exitCode).toBe(0);
  v2.projectMap = map;
  expect((await as(create())).stderr).toContain("projectMap conflict");
  expect((await as(create("ALT"))).exitCode).toBe(0);
  expect(await rpc("tasks", { captainId })).toMatchObject({
    tasks: [{ key: "ALT-30" }],
    unavailable: ["proj_plugins"],
  });
});
test("grant loss and cross-team moves pause dispatch before attach", async () => {
  const v2 = new V2Fake();
  const { as } = await captainSession({ tasksMode: "v2", v2 });
  v2.overrides.set("v2GetTaskByKey", () => refusal("wrong_team"));
  expect((await as(["dispatch", "BBP-3", "--role", "Implement"])).stderr).toContain("wrong_team");
  v2.teams = [];
  expect((await as(create())).stderr).toContain("grant lost");
  expect(v2.calls).not.toContain("v2TaskThreadsAttach");
});

test("bound dispatch attaches and advances backlog, unbound repos are absent from adoption", async () => {
  const v2 = new V2Fake();
  const { host, as, rpc, dispatch, captainId } = await captainSession({ tasksMode: "v2", v2 });
  await as(["repo", "add", "rampage", "--unbound"]);
  host.bb.storage
    .database()
    .prepare("UPDATE captain_repos SET tasks_project_key='RAMP' WHERE bb_project_id='proj_rampage'")
    .run();
  await host.reload();
  writeDrive(host, captainId, "repos/RAMP.md", "Legacy rule");
  writeDrive(host, captainId, "repos/null.md", "Null rule");
  writeDrive(host, captainId, "repos/BBP.md", "Bound rule");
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
  expect(
    await rpc("adopt", {
      captainId,
      threadId: "thr_side",
      role: "implement",
      task: { kind: "new", projectKey: "RAMP", title: "Side" },
    }),
  ).toMatchObject({ ok: false });
  await dispatch("BBP-3");
  expect(v2.tasks[0]?.status).toBe("in_progress");
  expect(v2.calls).toContain("v2TaskThreadsAttach");
});
test("new unbound, strict keys, map conflicts and label-only projects", async () => {
  const v2 = multi();
  const { as, host, captainId } = await captainSession({
    tasksMode: "v2",
    v2,
    captainArgs: ["--name", "Test", "--repo", "bb-plugins", "--unbound"],
  });
  expect(v2.calls).toEqual([]);
  for (const team of ["LONGNAME", "bbp", "1TEAM", other.teamId]) {
    expect((await as(["repo", "bind", "proj_plugins", "--team", team])).exitCode).not.toBe(0);
  }
  v2.projectMap = { kind: "ambiguous", teamIds: [bound.teamId, other.teamId] };
  expect((await as(["repo", "bind", "proj_plugins", "--team", bound.teamId])).stderr).toContain(
    "ambiguous",
  );
  v2.projectMap = { kind: "labelScoped" };
  expect((await as(["repo", "add", "rampage"])).exitCode).toBe(0);
  expect(host.server.store.captain(captainId)?.repos.map((r) => r.linearTeamId)).toEqual([
    null,
    null,
  ]);
  expect((await as(["dispatch", "BBP-3", "--role", "Implement"])).exitCode).not.toBe(0);
  expect(v2.calls).not.toContain("v2GetTaskByKey");
});

test("UUID detail detects a move between key lookup and close and never sends the write", async () => {
  const v2 = new V2Fake();
  const { as } = await captainSession({ tasksMode: "v2", v2 });
  v2.overrides.set("v2GetTask", () => refusal("wrong_team"));
  expect((await as(["task", "status", "BBP-3", "done"])).stderr).toContain("wrong_team");
  expect(v2.calls).not.toContain("v2UpdateTask");
});
test("explicit native new can remove its last unbound project and remain in inventory", async () => {
  const v2 = new V2Fake();
  const { as, host, captainId } = await captainSession({
    tasksMode: "v2",
    v2,
    captainArgs: ["--name", "Test", "--repo", "bb-plugins", "--unbound"],
  });
  expect((await as(["repo", "remove", "proj_plugins"])).exitCode).toBe(0);
  expect(host.server.store.allCaptains()).toMatchObject([{ threadId: captainId, repos: [] }]);
});

test("UUID lookup refreshes a key and duplicate attachments pause before detach", async () => {
  const v2 = new V2Fake();
  const { host, captainId } = await captainSession({ tasksMode: "v2", v2 });
  const client = selectTasksClient(host.bb, "v2");
  const { store, registry } = host.server;
  const tasks = nativeTasks(
    client,
    bindings(client, store, registry, () => {}),
    store,
  ).forCaptain!(captainId);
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
  const v2 = new V2Fake();
  const { host, captainId } = await captainSession({ tasksMode: "v2", v2 });
  const client = selectTasksClient(host.bb, "v2");
  const { store, registry } = host.server;
  const tasks = nativeTasks(
    client,
    bindings(client, store, registry, () => {}),
    store,
  ).forCaptain!(captainId);
  const projectId = (await tasks.listProjects())[0]!.id;
  const first = await tasks.listOpenTasks({ projectId, limit: 1 });
  expect(first.tasks.map((t) => t.key)).toEqual(["BBP-3"]);
  expect(first.nextCursor).toBeTruthy();
  const second = await tasks.listOpenTasks({ projectId, limit: 1, cursor: first.nextCursor! });
  expect(second.tasks.map((t) => t.key)).toEqual(["BBP-4"]);
});
