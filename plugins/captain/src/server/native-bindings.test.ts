import { expect, test } from "vite-plus/test";
import { bound, uuid, V2Fake, v2Session } from "../../test/tasks-v2-fake.ts";

const create = (project = "BBP") => `create --project ${project} --title Native`;

test("same prefix across orgs needs UUID and distinct project IDs, duplicate binding refused", async () => {
  const v2 = new V2Fake();
  const other = v2.addTeam("BBP", "proj_rampage", null);
  const { ok, fail, stderr } = await v2Session({ v2 });
  await fail("repo add rampage --team BBP");
  await stderr(`repo add rampage --team ${bound.teamId}`, "duplicate");
  await ok("repo add rampage --unbound");
  await ok(`repo bind rampage --team ${other.teamId} --json`);
  await fail(create());
  await ok(create("proj_rampage"));
  expect(v2.tasks.at(-1)).toMatchObject({
    teamId: other.teamId,
    organizationId: other.organizationId,
  });
});

test("renamed team survives null and labelScoped with warnings and keeps legacy key", async () => {
  const { v2, ok, host, captainId, store } = await v2Session();
  host.bb.storage.database().prepare("UPDATE captain_repos SET tasks_project_key='OLD'").run();
  v2.teams[0]!.key = "NEW";
  for (const map of [null, { kind: "labelScoped" }]) {
    v2.projectMap = map;
    await ok(create("proj_plugins"));
  }
  expect(store.captain(captainId)?.repos[0]).toMatchObject({ linearTeamKey: "NEW" });
  expect(host.database().prepare("SELECT tasks_project_key FROM captain_repos").all()).toEqual([
    { tasks_project_key: "OLD" },
  ]);
  expect(JSON.stringify(host.logs())).toContain("continuing with stored team");
});

test("UUID detail detects a move between key lookup and close and never sends the write", async () => {
  const { v2, stderr } = await v2Session();
  v2.fail("v2GetTask", "wrong_team");
  await stderr("task status BBP-3 done", "wrong_team");
  expect(v2.calls).not.toContain("v2UpdateTask");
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
