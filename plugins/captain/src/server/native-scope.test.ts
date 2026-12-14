import { expect, test } from "vitest";
import { captainSession, newCaptain } from "../../test/test-host.ts";
import { bound, refusal, uuid, V2Fake } from "../../test/tasks-v2-fake.ts";
import { bindings } from "./native-bindings.ts";
import { nativeTasks } from "./native-tasks.ts";
import { selectTasksClient } from "./tasks-v2.ts";

const secondArgs = ["--name", "Other", "--repo", "rampage"];
const children = Array.from({ length: 500 }, (_, i) => "thr_" + i);
const snapshots = (v2: V2Fake) => v2.calls.filter((c) => c === "v2CrewSnapshot").length;

test("a shared-team Overview read cannot break another Captain's milestone, report or adoption", async () => {
  const v2 = new V2Fake();
  const { host, captainId, rpc, dispatch, run, as } = await captainSession({ tasksMode: "v2", v2 });
  const crew = await dispatch("BBP-3");
  const post = (body: string) => run(["milestone", "BBP-3", "--body", body], crew);
  expect((await post("before")).exitCode).toBe(0);
  const second = await newCaptain(host, secondArgs);
  await rpc("tasks", { captainId: second });
  expect((await post("after")).exitCode).toBe(0);
  expect((await run(["report", "BBP-3", "--body", "Final: done"], crew)).exitCode).toBe(0);
  v2.calls = [];
  expect((await as(["task", "show", "BBP-3"])).exitCode).toBe(0);
  expect(snapshots(v2)).toBe(0);
  expect(v2.calls.filter((c) => c === "v2ListAttachments")).toHaveLength(1);
  expect(v2.calls).not.toContain("v2ListTaskThreads");
  host.addThread({ id: "thr_side", status: "idle", title: "Side" });
  expect(
    await rpc("adopt", {
      captainId,
      threadId: "thr_side",
      role: "implement",
      task: { kind: "existing", key: "BBP-4" },
    }),
  ).toMatchObject({ ok: true });
});

async function crewReader(v2: V2Fake) {
  const { host, captainId } = await captainSession({ tasksMode: "v2", v2 });
  const client = selectTasksClient(host.bb, "v2");
  const { store, registry } = host.server;
  return nativeTasks(
    client,
    bindings(client, store, registry, () => {}),
    store,
  ).forCaptain!(captainId).nativeCrew!;
}
test("crew snapshots deduplicate ids and retain the last of 501 distinct children", async () => {
  const v2 = new V2Fake();
  const read = await crewReader(v2);
  expect(await read([...children, ...children])).toEqual({ rows: [], complete: true });
  expect(snapshots(v2)).toBe(1);
  expect(await read([...children, "thr_a", "thr_a"])).toMatchObject({
    rows: [{ threadId: "thr_a" }],
    complete: true,
  });
  expect(snapshots(v2)).toBe(3);
});
test("a failed second crew batch never returns the first batch as complete", async () => {
  const v2 = new V2Fake();
  const read = await crewReader(v2);
  let calls = 0;
  v2.overrides.set("v2CrewSnapshot", () =>
    ++calls === 1
      ? { ...v2.success, items: [], nextCursor: null, truncated: false }
      : refusal("unauthorized"),
  );
  await expect(read([...children, "thr_a"])).rejects.toThrow(/unauthorized/u);
  expect(calls).toBe(2);
});
test("dispatch finds a renamed team before any refresh, despite an unrelated lost grant", async () => {
  const v2 = new V2Fake();
  const other = { organizationId: uuid(40), teamId: uuid(41), key: "ALT", name: "Other" };
  v2.teams.push(other);
  v2.maps.set(other.teamId, structuredClone(v2.maps.get(bound.teamId)!));
  v2.projectMaps.set("proj_rampage", { kind: "mapped", teamId: other.teamId });
  const { as, host, captainId } = await captainSession({ tasksMode: "v2", v2 });
  expect((await as(["repo", "add", "rampage"])).exitCode).toBe(0);
  v2.teams.pop();
  v2.teams[0]!.key = "NEW";
  v2.projectMap = null;
  v2.tasks[0]!.key = "NEW-3";
  expect((await as(["dispatch", "NEW-3", "--role", "Implement"])).exitCode).toBe(0);
  expect(host.server.store.captain(captainId)?.repos[0]?.linearTeamKey).toBe("NEW");
});
test("native thread headers ignore Linear links without local bindings", async () => {
  const v2 = new V2Fake();
  const { host, rpc, captainId } = await captainSession({ tasksMode: "v2", v2 });
  const second = await newCaptain(host, secondArgs);
  host.addThread({ id: "thr_side", status: "idle", title: "Side" });
  host.addThread({ id: "thr_other", status: "idle", parentThreadId: "thr_side" });
  v2.calls = [];
  await rpc("crewOf", { keys: ["thr_side", "thr_other", second, captainId] });
  expect(v2.calls).toEqual([]);
  for (const id of ["thr_a", "thr_b"])
    host.addThread({ id, status: "idle", parentThreadId: captainId });
  v2.links[0]!.liveStatus = "idle";
  expect(await rpc("crewOf", { keys: ["thr_a", "thr_b"] })).toEqual({
    thr_a: null,
    thr_b: null,
  });
  expect(snapshots(v2)).toBe(0);
});
