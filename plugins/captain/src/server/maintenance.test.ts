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
      "maintenance drop-comment|role set|role import|role rollback|new|switch-model|archive|repo bind|repo add|repo remove|create|claim|release|dispatch|verdict|report|milestone|task status|tell|ask|routine add|routine update|routine pause|routine resume|routine run|routine remove",
      "ask resolve|routine fire",
      "migrate inventory|migrate switch|migrate canary|migrate recover|migrate rollback|migrate apply|migrate dry-run|maintenance on|maintenance off|role show|maintenance status|repo list|drive read|drive write|report show|task list|task show|ask bind|ask show|post|post clear|status|routine list|routine show|icon",
    ],
    [
      rpcPolicies,
      "adopt|newCaptain|reopenBrowser|routineAction|saveRoutine",
      "resolveAsk|dismiss|finishSteps|reportPreviewResult",
      "setLadder|setHidden|seeNote|moveSteps|defer|setIcon|ladders|captains|hiddenCaptains|homeProjects|asks|notes|crew|crewRoster|tasks|activeTasks|drive|needsYou|crewOf|adoptOptions|icons|captainIcons|routines|routinePresets|routineRuns|shipReview|shipTaskTitle|reportPreview",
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
    tell: ["--all", "--message", "test"],
    ask: ["Test?"],
    claim: ["TEST-1"],
    release: ["TEST-1"],
    report: ["TEST-1", "--body-file", "missing"],
    milestone: ["TEST-1", "--body", "test"],
    dispatch: ["TEST-1", "--role", "Implement"],
    create: ["--project", "TEST", "--title", "test"],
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
    newCaptain: { name: "Other", repos: [] },
    adopt: {
      captainId,
      threadId: captainId,
      role: "implement",
      task: { kind: "existing", key: "TEST-1" },
    },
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
