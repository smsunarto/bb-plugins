import { expect, test } from "vitest";
import { newCaptain } from "../../test/test-host.ts";
import { refusal, V2Fake, v2Session } from "../../test/tasks-v2-fake.ts";

const secondArgs = ["--name", "Other", "--repo", "rampage"];
const children = Array.from({ length: 500 }, (_, i) => "thr_" + i);

test("a shared-team Overview read cannot break another Captain's milestone, report or adoption", async () => {
  const { v2, host, rpc, adopt, dispatch, run, ok } = await v2Session();
  const crew = await dispatch("BBP-3");
  const post = (body: string) => run(["milestone", "BBP-3", "--body", body], crew);
  expect((await post("before")).exitCode).toBe(0);
  await rpc("tasks", { captainId: await newCaptain(host, secondArgs) });
  expect((await post("after")).exitCode).toBe(0);
  expect((await run(["report", "BBP-3", "--body", "Final: done"], crew)).exitCode).toBe(0);
  v2.calls = [];
  await ok("task show BBP-3");
  expect(v2.callsOf("v2CrewSnapshot")).toHaveLength(0);
  expect(v2.callsOf("v2ListAttachments")).toHaveLength(1);
  expect(v2.calls).not.toContain("v2ListTaskThreads");
  host.addThread({ id: "thr_side", status: "idle", title: "Side" });
  expect(await adopt("thr_side", { kind: "existing", key: "BBP-4" })).toMatchObject({ ok: true });
});

test("crew snapshots deduplicate ids and retain the last of 501 distinct children", async () => {
  const { v2, tasks } = await v2Session();
  const read = tasks.nativeCrew!;
  expect(await read([...children, ...children])).toEqual({ rows: [], complete: true });
  expect(v2.callsOf("v2CrewSnapshot")).toHaveLength(1);
  expect(await read([...children, "thr_a", "thr_a"])).toMatchObject({
    rows: [{ threadId: "thr_a" }],
    complete: true,
  });
  expect(v2.callsOf("v2CrewSnapshot")).toHaveLength(3);
});

test("a failed second crew batch never returns the first batch as complete", async () => {
  const { v2, tasks } = await v2Session();
  let calls = 0;
  v2.overrides.set("v2CrewSnapshot", () =>
    ++calls === 1 ? v2.pageOf([]) : refusal("unauthorized"),
  );
  await expect(tasks.nativeCrew!([...children, "thr_a"])).rejects.toThrow(/unauthorized/u);
  expect(calls).toBe(2);
});

test("dispatch finds a renamed team before any refresh, despite an unrelated lost grant", async () => {
  const v2 = new V2Fake();
  v2.addTeam("ALT", "proj_rampage");
  const { ok, store, captainId } = await v2Session({ v2 });
  await ok("repo add rampage");
  v2.teams.pop();
  v2.teams[0]!.key = "NEW";
  v2.projectMap = null;
  v2.tasks[0]!.key = "NEW-3";
  await ok("dispatch NEW-3 --role Implement");
  expect(store.captain(captainId)?.repos[0]?.linearTeamKey).toBe("NEW");
});

test("native thread headers ignore Linear links without local bindings", async () => {
  const { v2, host, rpc, captainId } = await v2Session();
  const second = await newCaptain(host, secondArgs);
  host.addThread({ id: "thr_side", status: "idle", title: "Side" });
  host.addThread({ id: "thr_other", status: "idle", parentThreadId: "thr_side" });
  v2.calls = [];
  await rpc("crewOf", { keys: ["thr_side", "thr_other", second, captainId] });
  expect(v2.calls).toEqual([]);
  for (const id of ["thr_a", "thr_b"])
    host.addThread({ id, status: "idle", parentThreadId: captainId });
  v2.links[0]!.liveStatus = "idle";
  expect(await rpc("crewOf", { keys: ["thr_a", "thr_b"] })).toEqual({ thr_a: null, thr_b: null });
  expect(v2.callsOf("v2CrewSnapshot")).toHaveLength(0);
});
