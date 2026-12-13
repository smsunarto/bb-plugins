import { expect, test } from "vitest";
import { captainSession } from "../../test/test-host.ts";
import { bound, uuid, V2Fake, refusal } from "../../test/tasks-v2-fake.ts";

test("v1 checks attachments in one batch without fetching 100 unrelated threads", async () => {
  const { host, rpc } = await captainSession();
  const keys = Array.from({ length: 100 }, (_, i) => "thr_side_" + i);
  keys.forEach((id) => host.addThread({ id, status: "idle", title: "Side" }));
  const count = () => host.harness.inspection.sdk.callsTo("threads.get").length;
  const before = count();
  host.tasks.calls.length = 0;
  await rpc("crewOf", { keys });
  expect(count() - before).toBe(0);
  expect(host.tasks.calls.filter((c) => c.method === "crewSnapshot")).toHaveLength(1);
});

test.each(["collision", "rate_limited", "failed continuation"])(
  "rename discovery refuses before lookup on %s",
  async (scenario) => {
    const v2 = new V2Fake();
    const other = { organizationId: uuid(40), teamId: uuid(41), key: "ALT", name: "Other" };
    v2.teams.push(other);
    v2.maps.set(other.teamId, structuredClone(v2.maps.get(bound.teamId)!));
    v2.projectMaps.set("proj_rampage", { kind: "mapped", teamId: other.teamId });
    const { host, captainId, as } = await captainSession({ tasksMode: "v2", v2 });
    expect((await as(["repo", "add", "rampage"])).exitCode).toBe(0);
    v2.projectMaps.set("proj_rampage", null);
    v2.projectMap = null;
    v2.teams.forEach((t) => (t.key = "NEW"));
    v2.tasks[0]!.key = "NEW-3";
    v2.tasks.push({
      ...v2.tasks[0]!,
      organizationId: other.organizationId,
      teamId: other.teamId,
      id: uuid(42),
    });
    v2.calls = [];
    let pages = 0;
    v2.overrides.set("v2ListTeams", () => {
      pages++;
      // A second independent lookup must never let one renamed team win by default.
      if (scenario === "rate_limited" || pages > 1) return refusal("rate_limited");
      const partial = scenario === "failed continuation";
      return {
        ...v2.success,
        items: partial ? v2.teams.slice(0, 1) : v2.teams,
        projectMap: null,
        nextCursor: partial ? "next" : null,
        truncated: false,
      };
    });
    const result = await as(["task", "status", "NEW-3", "done"]);
    expect(pages).toBe(scenario === "failed continuation" ? 2 : 1);
    expect(result.stderr).toContain(scenario === "collision" ? "ambiguous" : "rate_limited");
    expect(host.server.store.captain(captainId)?.repos.map((r) => r.linearTeamKey)).toEqual(
      scenario === "collision" ? ["NEW", "NEW"] : ["BBP", "ALT"],
    );
    expect(v2.calls).not.toContain("v2GetTaskByKey");
    expect(result.exitCode).not.toBe(0);
    expect(v2.calls).not.toContain("v2UpdateTask");
  },
);

test("an unknown prefix uses a single grant listing across 16 repositories", async () => {
  const v2 = new V2Fake();
  const { host, as, captainId } = await captainSession({ tasksMode: "v2", v2 });
  const { store, registry } = host.server;
  for (let i = 1; i < 16; i++) {
    const team = {
      organizationId: bound.organizationId,
      teamId: uuid(100 + i),
      key: "T" + i,
      name: "Other",
    };
    v2.teams.push(team);
    store.putRepo(captainId, {
      bbProjectId: "proj_" + i,
      tasksProjectKey: null,
      linearTeamKey: team.key,
      linearOrganizationId: team.organizationId,
      linearTeamId: team.teamId,
    });
  }
  registry.setRepos(captainId, store.captain(captainId)!.repos);
  v2.calls = [];
  expect((await as(["task", "show", "TYPO-3"])).exitCode).not.toBe(0);
  expect(v2.calls).toEqual(["v2ListTeams"]);
});
