import { expect, test } from "vite-plus/test";
import { bound, refusal, uuid, v2Session } from "../../test/tasks-v2-fake.ts";

test.each(["collision", "rate_limited", "failed continuation"])(
  "rename discovery refuses before lookup on %s",
  async (scenario) => {
    const { v2, store, captainId, fail } = await v2Session({ extraTeam: "ALT" });
    const other = v2.teams[1]!;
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
      return v2.pageOf(partial ? v2.teams.slice(0, 1) : v2.teams, {
        projectMap: null,
        nextCursor: partial ? "next" : null,
      });
    });
    const result = await fail("task status NEW-3 done");
    expect(pages).toBe(scenario === "failed continuation" ? 2 : 1);
    expect(result.stderr).toContain(scenario === "collision" ? "ambiguous" : "rate_limited");
    expect(store.captain(captainId)?.repos.map((r) => r.linearTeamKey)).toEqual(
      scenario === "collision" ? ["NEW", "NEW"] : ["BBP", "ALT"],
    );
    expect(v2.calls).not.toContain("v2GetTaskByKey");
    expect(v2.calls).not.toContain("v2UpdateTask");
  },
);

test("an unknown prefix uses a single grant listing across 16 repositories", async () => {
  const { v2, store, registry, captainId, fail } = await v2Session();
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
      linearTeamKey: team.key,
      linearOrganizationId: team.organizationId,
      linearTeamId: team.teamId,
    });
  }
  registry.setRepos(captainId, store.captain(captainId)!.repos);
  v2.calls = [];
  await fail("task show TYPO-3");
  expect(v2.calls).toEqual(["v2ListTeams"]);
});
