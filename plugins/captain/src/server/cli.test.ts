import { OBLIGATION_OVERDUE_MS } from "./store/outcomes.ts";
import * as fs from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { captainCli } from "./cli.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { parseDuration } from "./commands/routine.ts";
import { DEFAULT_ROUTINES } from "./default-routines.ts";
import {
  captainHost,
  deferred,
  captainSession,
  expectCliFail,
  expectCliOk,
  expectCliRefused,
  firstResult,
  MAC_HOST,
  newCaptain,
  parseCliJson as json,
  queuedRow,
  seedCrewRole,
  SERVER_HOST,
  taskCalls,
  writeDrive,
  type CaptainHost,
  type FakeOptions,
} from "../../test/test-host.ts";

const NEW_PLUGINS = ["new", "--name", "Plugins", "--repo", "bb-plugins"];
const run = (h: CaptainHost, argv: string[], threadId?: string, cwd?: string) =>
  h.runCli(argv, { ...(threadId ? { threadId } : {}), ...(cwd ? { cwd } : {}) });
type CliRes = { exitCode: number; stdout: string; stderr: string };
const ok = async (pending: Promise<CliRes>, out?: string | RegExp) => {
  const res = expectCliOk(await pending);
  if (typeof out === "string") expect(res.stdout).toBe(out);
  else if (out) expect(res.stdout).toMatch(out);
  return res;
};
const fail = async (pending: Promise<CliRes>, ...errs: string[]) =>
  expectCliRefused(await pending, ...errs);

describe("bb captain new", () => {
  test("spawns a pinned Claude Code Captain on the server's machine and sets up its Drive", async () => {
    const host = await captainHost({ presets: [{ id: "pr_impl", name: "implement" }] });
    const [threadId, state, name] = (await ok(run(host, NEW_PLUGINS))).stdout
      .trim()
      .split(/\s{2,}/u);
    expect(threadId).toMatch(/^thr_/u);
    expect([state, name]).toEqual(["started", "Plugins"]);
    expect(host.sdkCalls("threads.spawn")).toEqual([
      expect.objectContaining({
        projectId: "proj_cap_plugins",
        providerId: "claude-code",
        model: "claude-opus-5-6",
        reasoningLevel: "high",
        environment: {
          type: "host",
          hostId: SERVER_HOST,
          workspace: { type: "unmanaged", path: null },
        },
        pinned: true,
        permissionMode: "full",
        pluginMetadata: { captain: { name: "Plugins" } },
        prompt:
          "Start as the Plugins Captain: read CAPTAIN.md and NOTES.md, then ask me what to start.",
      }),
    ]);
    // Its own project: main folder under ~/Captains, the Drive and the repo's checkout as folders.
    expect(host.sdkCalls("projects.create")[0]).toMatchObject({
      name: "Plugins Captain",
      source: { type: "local_path", hostId: SERVER_HOST, path: join(host.captainsDir, "plugins") },
    });
    expect(fs.existsSync(join(host.captainsDir, "plugins"))).toBe(true);
    expect(host.projectFolders.get("proj_cap_plugins")?.map((f) => f.path)).toEqual([
      join(host.storageRoot, threadId ?? ""),
      join(host.root, "git", "bb-plugins"),
    ]);
    for (const f of ["CAPTAIN.md", "CREW.md", "NOTES.md"])
      expect(fs.readFileSync(join(host.storageRoot, threadId ?? "", f), "utf8")).toBe("");
    expect(host.pushes).toEqual([
      { method: "threadNotifications.set", input: { threadId, level: "input-only" } },
    ]);
    // An existing preset is matched case-insensitively and left alone.
    const created = taskCalls(host, "createPreset");
    expect(created.map((c) => (c.input as { name: string }).name)).toEqual(["Review"]);
    // Crew run unattended like their Captain, so their presets skip auto mode's classifier.
    for (const c of created) expect(c.input).toMatchObject({ permissionMode: "full" });
    expect(host.tasks.projects).toContainEqual(
      expect.objectContaining({ prefix: "BBPLUGINS", linkedBbProjectId: "proj_plugins" }),
    );
  });

  test("a rerun with a live name converges: no second Captain, Drive kept, repos added, mark restored, held messages untouched", async () => {
    const { host, captainId, run: runAs } = await captainSession();
    const file = writeDrive(host, captainId, "CAPTAIN.md", "Ship on Fridays.");
    host.metadata.delete(`${captainId} genui`);
    host.queued.set(captainId, [queuedRow("qm_later", "later", { kind: "time" })]);
    const res = await ok(runAs(["new", "--name", "plugins", "--repo", "rampage", "--json"]));
    expect(firstResult(res)).toMatchObject({
      id: captainId,
      ok: true,
      state: "exists",
      repos: [
        { bbProjectId: "proj_plugins", tasksProjectKey: "BBPLUGINS" },
        { bbProjectId: "proj_rampage", tasksProjectKey: "RAMPAGE" },
      ],
      presetsCreated: [],
    });
    expect(host.sdkCalls("threads.spawn")).toHaveLength(1);
    expect(fs.readFileSync(file, "utf8")).toBe("Ship on Fridays.");
    expect(host.metadata.get(`${captainId} genui`)).toEqual({ audience: "person" });
    expect(host.released).toHaveLength(1);
    expect(host.queued.get(captainId)).toHaveLength(1);
  });

  test("first message waits for GenUI mark and registry, and respects another plugin's hold", async () => {
    const { host, captainId } = await captainSession({ metadataDelayMs: 20 });
    expect(host.sdkCalls("threads.spawn")[0]).toMatchObject({ sendAt: host.now() + 60_000 });
    expect(host.metadata.get(`${captainId} genui`)).toEqual({ audience: "person" });
    expect(host.released).toEqual([{ threadId: captainId, marked: true, registered: true }]);
    expect(host.queued.get(captainId)).toEqual([]);

    const held = await captainHost({ pluginHold: true });
    const res = await ok(run(held, NEW_PLUGINS));
    expect(res.stderr).not.toContain("warning");
    expect(held.sdkCalls("threads.queuedMessages.send")).toHaveLength(0);
    expect(held.queued.get(res.stdout.trim().split(/\s{2,}/u)[0] ?? "")).toHaveLength(1);
  });

  test.each<[string, FakeOptions, RegExp, number?]>([
    [
      "a refused GenUI mark is a warning, not a failure, and the first message still goes",
      { metadataDown: true },
      /warning: thr_\w+ not marked person-facing for GenUI/u,
      1,
    ],
    [
      "a first message that cannot be sent now is a warning: it starts when bb sends it",
      { queueSendDown: true },
      /warning: first message of thr_\w+ not sent now; it starts when bb sends it/u,
    ],
    [
      "a missing push plugin is a warning, not a failure",
      { pushDown: true },
      /warning: push level of thr_\w+ not set to input-only/u,
    ],
  ])("%s", async (_name, options, warning, queueSends) => {
    const host = await captainHost(options);
    expect((await ok(run(host, NEW_PLUGINS))).stderr).toMatch(warning);
    if (queueSends !== undefined)
      expect(host.sdkCalls("threads.queuedMessages.send")).toHaveLength(queueSends);
  });

  test("refuses all blockers at once with no side effects, and reads --prompt-file on invoking host", async () => {
    const h1 = await captainHost();
    h1.tasks.down = true;
    const body = json(
      (await fail(run(h1, ["new", "--name", "Plugins", "--repo", "nope", "--json"]))).stdout,
    );
    expect(body.ok).toBe(false);
    expect(body.blockers.map((b) => b.fix)).toEqual([
      "bb plugin list; enable it with bb plugin enable scott-tasks",
      "bb project list",
    ]);
    expect(h1.sdkCalls("threads.spawn")).toHaveLength(0);
    expect(h1.sdkCalls("projects.create")).toHaveLength(0);

    const h2 = await captainHost();
    h2.addThread({ id: "thr_user", environmentId: "env_mac" });
    fs.writeFileSync(join(h2.root, "purpose.md"), "Direct the plugins repo.");
    await ok(run(h2, [...NEW_PLUGINS, "--prompt-file", "purpose.md"], "thr_user", h2.root));
    expect(h2.sdkCalls("files.read")[0]).toMatchObject({
      hostId: MAC_HOST,
      path: join(h2.root, "purpose.md"),
    });
    expect(h2.sdkCalls("threads.spawn")[0]).toMatchObject({ prompt: "Direct the plugins repo." });
  });

  test("seeds all four daily default routines on a new Captain with staggered crons", async () => {
    const s = await captainSession({ defaultTimezone: "America/Los_Angeles" });
    const { host, captainId, as, asJson, run: runAs } = s;
    const { result, json: listJson } = await asJson(["routine", "list"]);
    expectCliOk(result);
    const expected = [
      ["Backlog grooming", "Every day at 9:00 AM", "0 9 * * *"],
      ["Drive sweep", "Every day at 9:30 AM", "30 9 * * *"],
      ["Rebase crew work", "Every day at 10:00 AM", "0 10 * * *"],
      ["Stuck crew cleanup", "Every day at 10:30 AM", "30 10 * * *"],
    ].map(([name, when, cron]) => ({
      name,
      state: "active",
      when,
      schedule: { cron, timezone: "America/Los_Angeles" },
      enabled: true,
    }));
    expect(listJson.results).toMatchObject(expected);
    for (const spec of DEFAULT_ROUTINES)
      expect(host.server.store.findRoutine(captainId, spec.name)?.instruction).toBe(
        host.server.files.read(spec.instructionFile),
      );
    // Removing a default and rerunning `new` keeps the removed default absent.
    await ok(as(["routine", "remove", "Drive sweep"]));
    await ok(runAs(NEW_PLUGINS));
    expect((await asJson(["routine", "list"])).json.results.map((r) => r["name"])).toEqual([
      "Backlog grooming",
      "Rebase crew work",
      "Stuck crew cleanup",
    ]);
  });

  test("Automations being down during new warns instead of failing and leaves seeding pending", async () => {
    const host = await captainHost({ defaultTimezone: "UTC" });
    const { store } = host.server;
    host.automations.down = true;
    const res = await ok(run(host, NEW_PLUGINS));
    expect(res.stderr).toContain("warning: default routine");
    const captainId = res.stdout.trim().split(/\s{2,}/u)[0] ?? "";
    const seeded = () =>
      DEFAULT_ROUTINES.map((spec) => store.defaultRoutineSeeded(captainId, spec.key));
    expect(host.released).toEqual([{ threadId: captainId, marked: true, registered: true }]);
    expect(seeded()).toEqual(DEFAULT_ROUTINES.map(() => false));
    expect(store.routinesOf(captainId)).toEqual([]);

    host.automations.down = false;
    await host.server.routines.maintain();
    expect(seeded()).toEqual(DEFAULT_ROUTINES.map(() => true));
    expect(store.routinesOf(captainId).map((r) => r.name)).toEqual(
      DEFAULT_ROUTINES.map((s) => s.name),
    );
  });
});

describe("bb captain repo", () => {
  const repoKeys = (h: CaptainHost, id: string) =>
    h.server.store.captain(id)?.repos.map((r) => r.tasksProjectKey);

  test("add links an unlinked Tasks project by key, creates one when absent, and reports existing on rerun", async () => {
    const s = await captainSession({
      tasksProjects: [{ id: "tp_ramp", name: "Rampage", prefix: "RAMP", linkedBbProjectId: null }],
    });
    await ok(
      s.as(["repo", "add", "rampage", "--tasks", "ramp"]),
      "RAMP  added  proj_rampage  rampage\n",
    );
    expect(s.host.tasks.projects.find((p) => p.prefix === "RAMP")?.linkedBbProjectId).toBe(
      "proj_rampage",
    );
    await ok(s.as(["repo", "add", "rampage"]), "RAMP  exists  proj_rampage  rampage\n");
    expect(repoKeys(s.host, s.captainId)).toEqual(["BBPLUGINS", "RAMP"]);

    const fresh = await captainSession();
    expect((await fresh.asJson(["repo", "add", "proj_rampage"])).json.results[0]).toMatchObject({
      id: "RAMPAGE",
      state: "added",
      bbProjectId: "proj_rampage",
    });
    expect(fresh.host.tasks.projects).toContainEqual(
      expect.objectContaining({ prefix: "RAMPAGE", linkedBbProjectId: "proj_rampage" }),
    );
  });

  test("remove drops a repo by its Tasks key, converges on a rerun, and keeps the last repo", async () => {
    const { host, captainId, as } = await captainSession({
      captainArgs: ["--name", "Plugins", "--repo", "bb-plugins,rampage"],
    });
    await ok(as(["repo", "remove", "rampage"]), "RAMPAGE  removed  proj_rampage\n");
    await ok(
      as(["repo", "remove", "RAMPAGE"]),
      "RAMPAGE  absent  not one of this Captain's repos\n",
    );
    await fail(as(["repo", "remove", "bb-plugins"]), "BBPLUGINS is this Captain's only repo");
    expect(repoKeys(host, captainId)).toEqual(["BBPLUGINS"]);
  });

  test.each([
    [
      "add refuses a key linked to another bb project and names the fix",
      "proj_elsewhere",
      ["repo", "add", "rampage", "--tasks", "RAMP"],
      false,
      {
        fix: expect.stringContaining("bb tasks project update RAMP --link-bb-project proj_rampage"),
      },
    ],
    [
      "refuses a caller that is not a Captain",
      null,
      ["repo", "add", "rampage"],
      true,
      {
        reason: "thr_other is not a Captain",
        fix: "run it in the Captain thread, or from your terminal with --captain <thread-id>",
      },
    ],
  ] as const)("%s", async (_name, linked, argv, asOther, blocker) => {
    const tasksProjects = linked
      ? [{ id: "tp_ramp", name: "Rampage", prefix: "RAMP", linkedBbProjectId: linked }]
      : undefined;
    const s = await captainSession(tasksProjects ? { tasksProjects } : {});
    if (asOther) s.host.addThread({ id: "thr_other" });
    const { result, json: body } = await s.asJson([...argv], asOther ? "thr_other" : s.captainId);
    expect(result.exitCode).toBe(1);
    expect(body).toMatchObject({ ok: false, blockers: [blocker] });
    expect(s.host.server.store.captain(s.captainId)?.repos).toHaveLength(1);
  });
});

describe("bb captain archive", () => {
  async function withTwoCrew() {
    const s = await captainSession();
    for (const id of ["thr_a", "thr_b"]) s.host.addThread({ id, parentThreadId: s.captainId });
    return s;
  }

  test("releases every live crew thread with notifications off, then archives the Captain", async () => {
    const { host, captainId, as, run: runAs } = await withTwoCrew();
    await ok(
      as(["archive"]),
      `thr_a  released\nthr_b  released\n${captainId}  archived  Plugins\n`,
    );
    const paths = host.harness.inspection.sdk.calls.map((c) => c.path);
    expect(paths.filter((p) => p === "threads.update" || p === "threads.archive")).toEqual([
      "threads.update",
      "threads.update",
      "threads.archive",
    ]);
    expect(host.sdkCalls("threads.update")).toEqual([
      { threadId: "thr_a", parentThreadId: null, parentNotifications: "off" },
      { threadId: "thr_b", parentThreadId: null, parentNotifications: "off" },
    ]);
    expect(host.server.store.captain(captainId)?.archivedAt).toBe(1_000);
    // It is no longer a Captain: its former crew get nothing, and a rerun only confirms.
    expect(
      (await host.resolveConfig({ thread: { id: "thr_a", parentThreadId: captainId } }))
        .instructions,
    ).toBeNull();
    await ok(runAs(["archive", "--captain", captainId]), `${captainId}  archived  Plugins\n`);
    expect(host.sdkCalls("threads.archive")).toHaveLength(1);
  });

  test("keeps the Captain when a crew thread cannot be released", async () => {
    const { host, captainId, as } = await withTwoCrew();
    host.harness.sdk.stub("threads.update", async (args: { threadId: string }) => {
      if (args.threadId === "thr_b") throw new Error("thread is busy");
      return {};
    });
    const res = await as(["archive"]);
    expect(res.exitCode).toBe(3);
    expect(res.stdout).toContain("thr_b  failed  thread is busy");
    expect(host.sdkCalls("threads.archive")).toHaveLength(0);
    expect(host.server.registry.get(captainId)).not.toBeNull();
  });
});

describe("bb captain drive", () => {
  async function withCrew() {
    const s = await captainSession();
    s.host.addThread({ id: "thr_crew", parentThreadId: s.captainId, environmentId: "env_mac" });
    const drive = join(s.host.storageRoot, s.captainId);
    return Object.assign(s, {
      drive,
      file: (rel: string) => fs.readFileSync(join(drive, rel), "utf8"),
      read: (p: string, thread: string | null = "thr_crew", extra: string[] = []) =>
        s.run(["drive", "read", p, ...extra], thread ?? undefined),
      write: (
        p: string,
        content: string,
        thread: string | null = "thr_crew",
        extra: string[] = [],
      ) => s.run(["drive", "write", p, "--content", content, ...extra], thread ?? undefined),
    });
  }

  test("crew writes/reads Drive files inline or from disk, and reads full file after head-only session build", async () => {
    const { host, captainId, file, read, write, run: runAs } = await withCrew();
    fs.writeFileSync(join(host.root, "report.md"), "# Report\nAll green.\n");
    await ok(read("CREW.md", captainId), "");
    await ok(write("crew/plan.md", "step one"), "crew/plan.md  written  8 bytes\n");
    await ok(
      runAs(["drive", "write", "crew/reports/r1.md", "--file", "report.md"], "thr_crew", host.root),
    );
    expect(file("crew/plan.md")).toBe("step one");
    await ok(read("crew/plan.md"), "step one");
    expect(firstResult(await read("crew/reports/r1.md", "thr_crew", ["--json"]))).toMatchObject({
      id: "crew/reports/r1.md",
      content: "# Report\nAll green.\n",
    });
    const big = `${"crew rule\n".repeat(20_000)}last line\n`;
    writeDrive(host, captainId, "CREW.md", big);
    await host.resolveConfig({ thread: { id: "thr_crew", parentThreadId: captainId } });
    await ok(read("CREW.md"), big);
  });

  test("refuses every path that leaves the Drive or escapes via symlink, and writes nothing outside it", async () => {
    const { host, drive, file, read, write } = await withCrew();
    const outside = join(host.root, "outside");
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, join(drive, "escape"));
    fs.symlinkSync(drive, join(drive, "crew"));
    for (const p of "../NOTES.md /etc/passwd a/../../x.md escape/x.md a\\b.md crew/CREW.md".split(
      " ",
    ))
      expect((await write(p, "x")).exitCode, p).toBe(1);
    expect(fs.existsSync(join(outside, "x.md"))).toBe(false);
    expect(file("CREW.md")).toBe("");
    await fail(read("../../etc/hostname"));
  });

  test("crew write only under crew/: the Captain's rules and files are refused, with or without --captain", async () => {
    const { host, captainId, drive, file, write } = await withCrew();
    writeDrive(host, captainId, "CREW.md", "rules");
    fs.mkdirSync(join(drive, "crew"));
    fs.symlinkSync(join(drive, "CREW.md"), join(drive, "crew", "rules.md"));
    const paths =
      "CAPTAIN.md CREW.md NOTES.md crew.md Crew.md skills/ship.md repos/BBP.md briefs/x.md crew/rules.md ./CREW.md".split(
        " ",
      );
    for (const extra of [[], ["--captain", captainId]])
      for (const p of paths)
        await fail(write(p, "x", "thr_crew", extra), "crew write only under crew/");
    expect(file("CREW.md")).toBe("rules");
    for (const p of ["CAPTAIN.md", "NOTES.md"]) expect(file(p), p).toBe("");
    for (const p of ["crew.md", "Crew.md", "skills", "repos", "briefs"])
      expect(fs.existsSync(join(drive, p)), p).toBe(false);
    // The Captain and the user's terminal still write anywhere in the Drive.
    await ok(write("CREW.md", "new", captainId));
    await ok(write("NOTES.md", "n", null, ["--captain", captainId]));
    expect(file("CREW.md")).toBe("new");
  });

  test("a re-parented crew thread follows its bb parent, not a stale crew row, and unauthorized callers are refused", async () => {
    const { host, captainId, read, write } = await withCrew();
    const other = await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
    seedCrewRole(host.server.store, captainId, { threadId: "thr_moved" });
    host.addThread({ id: "thr_moved", parentThreadId: other });
    host.addThread({ id: "thr_stranger" });
    writeDrive(host, other, "CREW.md", "other rules");
    await ok(read("CREW.md", "thr_moved"), "other rules");
    await ok(write("crew/n.md", "x", "thr_moved"));
    expect(fs.existsSync(join(host.storageRoot, other, "crew", "n.md"))).toBe(true);
    expect(fs.existsSync(join(host.storageRoot, captainId, "crew", "n.md"))).toBe(false);
    await fail(
      read("CREW.md", "thr_crew", ["--captain", other]),
      "acts only for the Plugins Captain",
    );
    await fail(read("CREW.md", "thr_stranger"), "thr_stranger is not a Captain or one of its crew");
  });
});

describe("bb captain routine", () => {
  async function routineCli() {
    const s = await captainSession({ clearRoutines: true });
    const prompt = join(s.host.root, "sweep.md");
    fs.writeFileSync(prompt, "Run bb captain status --all and nudge stalled crew.");
    const r = (args: string[], tid: string | undefined = s.captainId) =>
      s.run(["routine", ...args], tid);
    const shell = (args: string[]) => s.run(["routine", ...args]);
    return Object.assign(s, {
      prompt,
      r,
      shell,
      addRoutine: (name: string, ...sched: string[]) =>
        r(["add", "--name", name, ...sched, "--prompt-file", prompt]),
      fire: (id: string, auto: string, extra: string[] = []) =>
        shell(["fire", id, "--automation", auto, ...extra]),
    });
  }

  test("add prints the schedule in words and the next run, and --in/update/pause/resume/show/remove act by id or name", async () => {
    const { host, asJson, r, addRoutine } = await routineCli();
    await ok(
      addRoutine("Sweep", "--cron", "0 9 * * 1-5", "--timezone", "UTC"),
      /^r1 {2}added {2}"Sweep" {2}Every weekday at 9:00 AM \(UTC\) {2}next \w{3}, \w{3} \d+, \d+:\d\d (AM|PM) UTC\n$/u,
    );
    expect((await asJson(["routine", "list"])).json.results).toMatchObject([
      { id: "r1", state: "active", name: "Sweep", when: "Every weekday at 9:00 AM", enabled: true },
    ]);
    await addRoutine("Check deploy", "--in", "2h");
    const auto = [...host.automations.rows.values()][1];
    expect(auto?.trigger).toEqual({ triggerType: "once", runAt: host.now() + 2 * 3_600_000 });
    const updated = await r([
      "update",
      "check deploy",
      "--cron",
      "0 10 * * 1",
      "--timezone",
      "Europe/Berlin",
    ]);
    expect(updated.stdout).toContain(
      'r2  updated  "Check deploy"  Every Monday at 10:00 AM (Europe/Berlin)',
    );
    await ok(r(["pause", "r2"]), /^r2 {2}paused/u);
    expect(auto?.enabled).toBe(false);
    await ok(r(["resume", "r2"]), /^r2 {2}active/u);
    const shown = await r(["show", "r2", "--runs"]);
    for (const part of [
      "When to run: Every Monday at 10:00 AM (Europe/Berlin)",
      "Run bb captain status --all",
      "Runs:\nnone yet",
    ])
      expect(shown.stdout).toContain(part);
    await ok(r(["remove", "Check deploy"]), /^r2 {2}removed/u);
    expect(host.automations.rows.size).toBe(1);
  });

  test("quiet schedule ack survives reconnect, no chatter or overdue item", async () => {
    const { host, captainId, addRoutine, fire, as } = await routineCli();
    await addRoutine("Quiet", "--cron", "0 9 * * *");
    await fire("r1", [...host.automations.rows.values()][0]!.id);
    const id = host.server.store.routineRuns("r1")[0]!.wakeId!;
    const count = host.sent.length;
    expect((await as(["ack", "routine", "wrong"])).exitCode).toBe(1);
    for (const note of ["quiet", "duplicate"])
      expectCliOk(await as(["ack", "routine", id, "--note", note, "--json"]));
    await host.reload();
    host.setNow(host.now() + 1e6);
    await host.server.check.pass();
    expect(host.sent).toHaveLength(count);
    expect(host.server.store.pendingObligations(captainId, host.now())).toEqual([]);
    expect(host.server.store.routineRuns("r1")[0]).toMatchObject({
      outcomeState: "acked",
      outcomeDetail: "quiet",
    });
  });
  test("routine retry uses the saved wake after an edit and does not trigger Automations", async () => {
    const { host, captainId, addRoutine, fire, r, rpc, as } = await routineCli();
    await addRoutine("Quiet", "--cron", "0 9 * * *");
    await fire("r1", [...host.automations.rows.values()][0]!.id);
    const [run] = host.server.store.routineRuns("r1");
    const initial = host.sent.at(-1)!.text;
    expect(initial).toContain(run!.wakeId);
    await r(["update", "r1", "--name", "Changed"]);
    host.setNow(host.now() + 1e6);
    await host.server.check.pass();
    const retry = () =>
      rpc("retryObligation", { captainId, obligationKind: "routine", obligationId: run!.wakeId });
    expect(await retry()).toBe(true);
    expect(host.sent.at(-1)!.text).toBe(initial);
    await host.reload();
    expect(await retry()).toBe(false);
    expect(host.server.store.routineRuns("r1")).toHaveLength(1);
    expectCliOk(await as(["post", "Checked", "--kind", "result"]));
    expect(host.server.store.routineRuns("r1")[0]).toMatchObject({
      outcomeState: "handled",
      outcomeAction: "post",
    });
  });
  async function withQueuedWake() {
    const session = await routineCli();
    const { host, captainId, addRoutine, fire } = session;
    host.busy.add(captainId);
    await addRoutine("Quiet", "--cron", "0 9 * * *");
    await fire("r1", [...host.automations.rows.values()][0]!.id);
    return session;
  }

  test("a wake settling during a queue read is not handled by the earlier action", async () => {
    const { host, captainId, as, addRoutine, fire } = await withQueuedWake();
    host.busy.delete(captainId);
    await addRoutine("Late", "--cron", "0 10 * * *");
    const send = deferred(),
      entered = deferred(),
      release = deferred();
    const calls = host.sdkCalls("threads.send").length;
    host.threadHolds.send = send.promise;
    const late = fire("r2", host.server.store.routine("r2")!.automationId!);
    await expect.poll(() => host.sdkCalls("threads.send").length).toBeGreaterThan(calls);
    host.setNow(2000);
    host.harness.sdk.stub("threads.queuedMessages.list", async () => {
      entered.resolve();
      await release.promise;
      return [];
    });
    const post = as(["post", "Earlier action", "--kind", "result"]);
    await entered.promise;
    // Settlement in the same millisecond as the post must still miss its snapshot.
    send.resolve();
    try {
      expectCliOk(await late);
    } finally {
      release.resolve();
    }
    expectCliOk(await post);
    const runs = (id: string) => host.server.store.routineRuns(id)[0];
    expect(runs("r1")).toMatchObject({ outcomeState: "handled", outcomeAction: "post" });
    expect(runs("r2")).toMatchObject({ at: 2000, status: "sent", outcomeState: "pending" });
  });
  test("an exhausted queued wake stays pending and surfaces overdue", async () => {
    const { host, captainId, as } = await withQueuedWake();
    const row = host.queued.get(captainId)![0]!;
    row.state = "failed_exhausted";
    host.busy.delete(captainId);
    expectCliOk(await as(["post", "Unrelated", "--kind", "result"]));
    const run = host.server.store.routineRuns("r1")[0]!;
    expect(run.outcomeState).toBe("pending");
    host.setNow(run.at + OBLIGATION_OVERDUE_MS + 1);
    await host.server.check.pass();
    expect(host.server.store.surfacedObligations(captainId, host.now())).toMatchObject([
      { kind: "routine", id: run.wakeId },
    ]);
  });

  test("a report delivered during a queue read stays pending", async () => {
    const { host, as, run, dispatch, captainId, addRoutine, fire } = await routineCli();
    const key = "BBPLUGINS-1";
    host.addTask(key);
    const crew = await dispatch(key);
    const report = (body: string) => run(["report", key, "--body", "Final: " + body], crew);
    expectCliOk(await report("Before"));
    host.busy.add(captainId);
    await addRoutine("Quiet", "--cron", "0 9 * * *");
    await fire("r1", [...host.automations.rows.values()][0]!.id);
    const entered = deferred(),
      release = deferred();
    host.harness.sdk.stub("threads.queuedMessages.list", async () => {
      entered.resolve();
      await release.promise;
      return [];
    });
    const reports = () =>
      host.server.store
        .pendingObligations(captainId, host.now())
        .filter((row) => row.kind === "report");
    expect(reports()).toHaveLength(1);
    const post = as(["post", "Earlier action", "--kind", "result", "--task", key]);
    await entered.promise;
    const before = reports();
    host.setNow(host.now() + 1);
    try {
      expectCliOk(await report("During"));
    } finally {
      release.resolve();
    }
    expectCliOk(await post);
    expect(reports()).toMatchObject([{ since: host.now() }]);
    expect(before).toEqual([]);
  });

  test("a multi-task tell reads the routine queue only once", async () => {
    const { host, as, dispatch, addRoutine, fire, captainId } = await routineCli();
    const first = host.addTask("BBPLUGINS-1");
    const second = host.addTask("BBPLUGINS-2");
    const crew = await dispatch(first.key);
    host.attach(second.id, crew, "Implement");
    host.busy.add(captainId);
    await addRoutine("Quiet", "--cron", "0 9 * * *");
    await fire("r1", [...host.automations.rows.values()][0]!.id);
    const calls = () => host.sdkCalls("threads.queuedMessages.list").length;
    const before = calls();
    expectCliOk(await as(["tell", crew, "--message", "Continue"]));
    expect(host.server.store.issueThreadsOf([crew])).toHaveLength(2);
    expect(calls() - before).toBe(1);
  });

  test("only dequeued wakes are handled by the next durable action", async () => {
    const { host, captainId, addRoutine, fire, as } = await routineCli();
    host.busy.add(captainId);
    await addRoutine("Quiet", "--cron", "0 9 * * *");
    await fire("r1", [...host.automations.rows.values()][0]!.id);
    const run = () => host.server.store.routineRuns("r1")[0]!;
    expect(run()).toMatchObject({ status: "queued", outcomeState: "pending" });
    expectCliOk(await as(["post", "Prior turn", "--kind", "result"]));
    expect(run().outcomeState).toBe("pending");
    host.queued.delete(captainId);
    host.setNow(2000);
    expectCliOk(await as(["post", "Own turn", "--kind", "result"]));
    expect(run()).toMatchObject({
      status: "queued",
      outcomeState: "handled",
      outcomeAction: "post",
      outcomeAt: 2000,
    });
    const calls = host.sdkCalls("threads.queuedMessages.list").length;
    expectCliOk(await as(["post", "Later turn", "--kind", "result"]));
    expect(host.sdkCalls("threads.queuedMessages.list")).toHaveLength(calls);
    host.busy.delete(captainId);
    host.setNow(1e6);
    await host.server.check.pass();
    expect(host.server.store.surfacedObligations(captainId, host.now())).toEqual([]);
  });
  test("queue read failure leaves an uncertain wake pending", async () => {
    const { host, captainId, addRoutine, fire, as } = await routineCli();
    host.busy.add(captainId);
    await addRoutine("Quiet", "--cron", "0 9 * * *");
    await fire("r1", [...host.automations.rows.values()][0]!.id);
    host.harness.sdk.stub("threads.queuedMessages.list", async () => {
      throw new Error("offline");
    });
    expectCliOk(await as(["post", "Prior turn", "--kind", "result"]));
    expect(host.server.store.routineRuns("r1")[0]).toMatchObject({
      status: "queued",
      outcomeState: "pending",
    });
  });
  test.each(["sent", "queued"])(
    "%s test wake records an explicit result after an unrelated post",
    async (mode) => {
      const { host, r, addRoutine, fire, as, captainId } = await routineCli();
      if (mode === "queued") host.busy.add(captainId);
      await addRoutine("Sweep", "--cron", "0 9 * * *");
      // The stored script: the fired automation calls the hidden command, with no thread.
      host.automations.onRun = async (row, runId) => {
        await fire(row.execution.env?.["BB_CAPTAIN_ROUTINE_ID"] ?? "", row.id, ["--run", runId]);
      };
      await ok(r(["run", "r1"]), /^r1 {2}running {2}"Sweep" {2}test run arun_\d+ started/u);
      await expect
        .poll(() => host.sent.filter((m) => m.text.startsWith("[captain] routine r1")).length)
        .toBe(1);
      expect(host.server.store.routineRuns("r1")).toMatchObject([
        { trigger: "test", status: mode },
      ]);
      expectCliOk(await as(["post", "Prior turn", "--kind", "result"]));
      expect(host.server.store.routineRuns("r1")[0]?.outcomeState).toBe(
        mode === "queued" ? "pending" : "handled",
      );
      const id = host.server.store.routineRuns("r1")[0]!.wakeId!;
      host.setNow(3000);
      expectCliOk(await as(["ack", "routine", id, "--note", "Reviewed queue"]));
      const saved = host.server.store.routineRuns("r1")[0]!;
      expect(saved).toMatchObject({
        outcomeState: mode === "sent" ? "handled" : "acked",
        outcomeAction: mode === "sent" ? "post" : "ack",
        outcomeAt: mode === "sent" ? 1000 : 3000,
        outcomeDetail: "Reviewed queue",
      });
      host.setNow(host.now() + 1000);
      expectCliOk(await as(["ack", "routine", id, "--note", "Reviewed queue"]));
      expect(host.server.store.routineRuns("r1")[0]).toEqual(saved);
      expect((await r(["show", "r1", "--runs"])).stdout).toContain("Reviewed queue");
      expect((await r(["list", "--json"])).stdout).toContain("Reviewed queue");
    },
  );

  test.each([
    [
      "a one-shot that ran reads done",
      "done",
      /^r1 {2}done {2}"Once" {2}Once, .* {2}ran once  custom .*sent .*pending.*\n$/u,
    ],
    [
      "a one-shot whose only run was skipped reads missed, not done",
      "missed",
      /^r1 {2}missed {2}"Once" .* its one run was previous run still queued; give it a new time  custom .*skipped .*\n$/u,
    ],
    ["a re-armed, paused one-shot does not read done (finding 14)", "rearmed", /^r1 {2}paused /u],
  ] as const)("%s", async (_label, mode, pattern) => {
    const { host, captainId, r, addRoutine, fire } = await routineCli();
    await addRoutine("Once", "--in", "1m");
    const auto = [...host.automations.rows.values()][0];
    host.setNow(host.now() + 61_000);
    if (mode === "missed")
      host.queued.set(captainId, [
        queuedRow("qm_r1", '[captain] routine r1 "Once" · test', { kind: "turn" }),
      ]);
    await fire("r1", auto?.id ?? "");
    if (auto !== undefined) auto.enabled = false;
    if (mode === "rearmed") {
      await r(["update", "r1", "--in", "1h"]);
      await r(["pause", "r1"]);
    }
    expect((await r(["list"])).stdout).toMatch(pattern);
  });

  test("shell access, fire validation (finding 18), thread auth (finding 6), bad schedules, and hidden help", async () => {
    const { host, captainId, prompt, r, shell, addRoutine, fire } = await routineCli();
    const addArgs = [..."add --name Sweep --cron".split(" "), "0 9 * * *", "--prompt-file", prompt];
    await shell([...addArgs, "--captain", captainId]);
    const auto = [...host.automations.rows.values()][0]?.id ?? "";
    await ok(shell(["pause", "r1"]));
    await ok(shell(["list", "--captain", "Plugins"]), /^r1 {2}paused/u);
    await ok(shell(["resume", "r1", "--captain", captainId]));

    await fail(fire("r1", "auto_gone"), "automation auto_gone no longer schedules r1");
    await fail(fire("r1", auto, ["--captain", "Nope"]), "belongs to Plugins Captain");
    await ok(fire("r1", auto, ["--captain", "Plugins"]), /^r1 {2}sent/u);

    const other = await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
    host.addThread({ id: "thr_crew1", parentThreadId: captainId });
    host.addThread({ id: "thr_plain" });
    const crewErr = ["thr_crew1 is crew of the Plugins Captain", captainId];
    const otherCap = `${other} acts only for the Other Captain, not "${captainId}"`;
    for (const [thread, args, matches] of [
      ["thr_crew1", ["list"], crewErr],
      ["thr_crew1", ["list", "--captain", captainId], crewErr],
      ["thr_crew1", ["fire", "r1", "--automation", "auto_1"], ["crew cannot manage routines"]],
      [other, ["pause", "r1", "--captain", captainId], [otherCap]],
      [other, ["pause", "r1"], ["has no routine"]],
      ["thr_plain", ["list", "--captain", captainId], ["thr_plain is not a Captain"]],
      [other, ["fire", "r1", "--automation", "auto_1"], ["acts only for the Other Captain"]],
    ] as const)
      await fail(r([...args], thread), ...matches);
    // The user's terminal still works with --captain.
    await ok(shell(["pause", "r1", "--captain", captainId]));

    for (const [args, message] of [
      [["--cron", "*/5 * * * *"], "at most every 15 minutes"],
      [["--cron", "0 9 * * *", "--timezone", "Nowhere/Land"], "unknown time zone"],
      [["--in", "soon"], "cannot read --in soon"],
      [["--in", "1h", "--cron", "0 9 * * *"], "pass one of them"],
      [[], "a routine needs a schedule"],
    ] as const)
      expectCliFail(await addRoutine("Sweep2", ...args), message);

    const names = (captainCli({} as CommandDeps).commands ?? []).map((c) => c.name);
    expect(names).toContain("routine-run");
    expect(names.some((n) => n.includes("fire"))).toBe(false);
    const help = await shell(["--help"]);
    const out = `${help.stdout ?? ""}${help.stderr ?? ""}`;
    expect(out).toContain("routine run");
    expect(out).not.toContain("fire");
  });
});

test("parseDuration", () => {
  for (const [text, ms] of [
    ["1m", 60_000],
    ["90m", 5_400_000],
    ["1h30m", 5_400_000],
    ["2d", 172_800_000],
    ["", null],
    ["0m", null],
    ["2 hours", null],
  ] as const)
    expect(parseDuration(text), text).toBe(ms);
});
