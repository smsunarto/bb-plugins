import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { captainCli } from "./cli.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { parseDuration } from "./commands/routine.ts";
import { DEFAULT_ROUTINES } from "./default-routines.ts";
import {
  captainHost,
  captainSession,
  MAC_HOST,
  newCaptain,
  parseCliJson as json,
  queuedRow,
  SERVER_HOST,
  writeDrive,
  type CaptainHost,
  type FakeOptions,
} from "../../test/test-host.ts";

const NEW_PLUGINS = ["new", "--name", "Plugins", "--repo", "bb-plugins"];
const run = (host: CaptainHost, argv: string[], threadId?: string, cwd?: string) =>
  host.runCli(argv, { ...(threadId ? { threadId } : {}), ...(cwd ? { cwd } : {}) });

describe("bb captain new", () => {
  test("spawns a pinned Claude Code Captain on the server's machine and sets up its Drive", async () => {
    const host = await captainHost({ presets: [{ id: "pr_impl", name: "implement" }] });
    const result = await run(host, NEW_PLUGINS);

    expect(result.exitCode).toBe(0);
    const [threadId, state, name] = result.stdout.trim().split(/\s{2,}/u);
    expect(threadId).toMatch(/^thr_/u);
    expect([state, name]).toEqual(["started", "Plugins"]);
    expect(host.sdkCalls("threads.spawn")).toEqual([
      expect.objectContaining({
        projectId: "proj_cap_plugins",
        providerId: "claude-code",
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
    expect(existsSync(join(host.captainsDir, "plugins"))).toBe(true);
    expect(host.projectFolders.get("proj_cap_plugins")?.map((folder) => folder.path)).toEqual([
      join(host.storageRoot, threadId ?? ""),
      join(host.root, "git", "bb-plugins"),
    ]);
    for (const file of ["CAPTAIN.md", "CREW.md", "NOTES.md"]) {
      expect(readFileSync(join(host.storageRoot, threadId ?? "", file), "utf8")).toBe("");
    }
    expect(host.pushes).toEqual([
      { method: "threadNotifications.set", input: { threadId, level: "input-only" } },
    ]);
    // An existing preset is matched case-insensitively and left alone.
    const created = host.tasks.calls.filter((call) => call.method === "createPreset");
    expect(created.map((call) => (call.input as { name: string }).name)).toEqual(["Review"]);
    // Crew run unattended like their Captain, so their presets skip auto mode's classifier.
    for (const call of created) expect(call.input).toMatchObject({ permissionMode: "full" });
    expect(host.tasks.projects).toContainEqual(
      expect.objectContaining({ prefix: "BBPLUGINS", linkedBbProjectId: "proj_plugins" }),
    );
  });

  test("a rerun with a live name converges: no second Captain, Drive kept, repos added, mark restored, held messages untouched", async () => {
    const { host, captainId, run: runAs } = await captainSession();
    const file = writeDrive(host, captainId, "CAPTAIN.md", "Ship on Fridays.");
    host.metadata.delete(`${captainId} genui`);
    host.queued.set(captainId, [queuedRow("qm_later", "later", { kind: "time" })]);

    const result = await runAs(["new", "--name", "plugins", "--repo", "rampage", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(json(result.stdout).results[0]).toMatchObject({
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
    expect(readFileSync(file, "utf8")).toBe("Ship on Fridays.");
    expect(host.metadata.get(`${captainId} genui`)).toEqual({ audience: "person" });
    expect(host.released).toHaveLength(1);
    expect(host.queued.get(captainId)).toHaveLength(1);
  });

  test("sends the first message only after the GenUI mark and the registry entry are written", async () => {
    const { host, captainId } = await captainSession({ metadataDelayMs: 20 });
    expect(host.sdkCalls("threads.spawn")[0]).toMatchObject({ sendAt: host.now() + 60_000 });
    expect(host.metadata.get(`${captainId} genui`)).toEqual({ audience: "person" });
    expect(host.released).toEqual([{ threadId: captainId, marked: true, registered: true }]);
    expect(host.queued.get(captainId)).toEqual([]);
  });

  test("a message another plugin holds keeps its wait", async () => {
    const host = await captainHost({ pluginHold: true });
    const result = await run(host, NEW_PLUGINS);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain("warning");
    expect(host.sdkCalls("threads.queuedMessages.send")).toHaveLength(0);
    expect(host.queued.get(result.stdout.trim().split(/\s{2,}/u)[0] ?? "")).toHaveLength(1);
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
    const result = await run(host, NEW_PLUGINS);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toMatch(warning);
    if (queueSends !== undefined) {
      expect(host.sdkCalls("threads.queuedMessages.send")).toHaveLength(queueSends);
    }
  });

  test("refuses with every blocker at once and changes nothing", async () => {
    const host = await captainHost();
    host.tasks.down = true;
    const result = await run(host, ["new", "--name", "Plugins", "--repo", "nope", "--json"]);
    expect(result.exitCode).toBe(1);
    const body = json(result.stdout);
    expect(body.ok).toBe(false);
    expect(body.blockers.map((blocker) => blocker.fix)).toEqual([
      "bb plugin list; enable it with bb plugin enable scott-tasks",
      "bb project list",
    ]);
    expect(host.sdkCalls("threads.spawn")).toHaveLength(0);
    expect(host.sdkCalls("projects.create")).toHaveLength(0);
  });

  test("--prompt-file is read on the invoking machine and becomes the first message", async () => {
    const host = await captainHost();
    host.addThread({ id: "thr_user", environmentId: "env_mac" });
    writeFileSync(join(host.root, "purpose.md"), "Direct the plugins repo.");

    const result = await run(
      host,
      [...NEW_PLUGINS, "--prompt-file", "purpose.md"],
      "thr_user",
      host.root,
    );
    expect(result.exitCode).toBe(0);
    expect(host.sdkCalls("files.read")[0]).toMatchObject({
      hostId: MAC_HOST,
      path: join(host.root, "purpose.md"),
    });
    expect(host.sdkCalls("threads.spawn")[0]).toMatchObject({ prompt: "Direct the plugins repo." });
  });

  test("seeds all four daily default routines on a new Captain with staggered crons", async () => {
    const {
      host,
      captainId,
      as,
      asJson,
      run: runAs,
    } = await captainSession({
      defaultTimezone: "America/Los_Angeles",
    });
    const { result: listed, json: listJson } = await asJson(["routine", "list"]);
    expect(listed.exitCode).toBe(0);
    expect(listJson.results).toMatchObject(
      [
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
      })),
    );
    for (const spec of DEFAULT_ROUTINES) {
      expect(host.server.store.findRoutine(captainId, spec.name)?.instruction).toBe(
        host.server.files.read(spec.instructionFile),
      );
    }

    // Removing a default and rerunning `new` keeps the removed default absent.
    expect((await as(["routine", "remove", "Drive sweep"])).exitCode).toBe(0);
    expect((await runAs(NEW_PLUGINS)).exitCode).toBe(0);
    expect((await asJson(["routine", "list"])).json.results.map((r) => r["name"])).toEqual([
      "Backlog grooming",
      "Rebase crew work",
      "Stuck crew cleanup",
    ]);
  });

  test("Automations being down during new warns instead of failing and leaves seeding pending", async () => {
    const host = await captainHost({ defaultTimezone: "UTC" });
    host.automations.down = true;
    const result = await run(host, NEW_PLUGINS);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("warning: default routine");
    const captainId = result.stdout.trim().split(/\s{2,}/u)[0] ?? "";
    expect(host.released).toEqual([{ threadId: captainId, marked: true, registered: true }]);
    expect(
      DEFAULT_ROUTINES.map((s) => host.server.store.defaultRoutineSeeded(captainId, s.key)),
    ).toEqual(DEFAULT_ROUTINES.map(() => false));
    expect(host.server.store.routinesOf(captainId)).toEqual([]);

    host.automations.down = false;
    await host.server.routines.maintain();
    expect(
      DEFAULT_ROUTINES.map((s) => host.server.store.defaultRoutineSeeded(captainId, s.key)),
    ).toEqual(DEFAULT_ROUTINES.map(() => true));
    expect(host.server.store.routinesOf(captainId).map((r) => r.name)).toEqual(
      DEFAULT_ROUTINES.map((spec) => spec.name),
    );
  });
});

describe("bb captain repo", () => {
  test("add links an unlinked Tasks project by key, creates one when absent, and reports existing on rerun", async () => {
    const { host, captainId, as } = await captainSession({
      tasksProjects: [{ id: "tp_ramp", name: "Rampage", prefix: "RAMP", linkedBbProjectId: null }],
    });
    expect(await as(["repo", "add", "rampage", "--tasks", "ramp"])).toMatchObject({
      exitCode: 0,
      stdout: "RAMP  added  proj_rampage  rampage\n",
    });
    expect(host.tasks.projects.find((p) => p.prefix === "RAMP")?.linkedBbProjectId).toBe(
      "proj_rampage",
    );
    expect((await as(["repo", "add", "rampage"])).stdout).toBe(
      "RAMP  exists  proj_rampage  rampage\n",
    );
    expect(host.server.store.captain(captainId)?.repos.map((r) => r.tasksProjectKey)).toEqual([
      "BBPLUGINS",
      "RAMP",
    ]);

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
    expect((await as(["repo", "remove", "rampage"])).stdout).toBe(
      "RAMPAGE  removed  proj_rampage\n",
    );
    expect(await as(["repo", "remove", "RAMPAGE"])).toMatchObject({
      exitCode: 0,
      stdout: "RAMPAGE  absent  not one of this Captain's repos\n",
    });
    const last = await as(["repo", "remove", "bb-plugins"]);
    expect(last.exitCode).toBe(1);
    expect(last.stderr).toContain("BBPLUGINS is this Captain's only repo");
    expect(host.server.store.captain(captainId)?.repos.map((r) => r.tasksProjectKey)).toEqual([
      "BBPLUGINS",
    ]);
  });

  test.each([
    [
      "add refuses a key linked to another bb project and names the fix",
      {
        tasksProjects: [
          { id: "tp_ramp", name: "Rampage", prefix: "RAMP", linkedBbProjectId: "proj_elsewhere" },
        ],
      },
      ["repo", "add", "rampage", "--tasks", "RAMP"],
      false,
      {
        fix: expect.stringContaining("bb tasks project update RAMP --link-bb-project proj_rampage"),
      },
    ],
    [
      "refuses a caller that is not a Captain",
      {},
      ["repo", "add", "rampage"],
      true,
      {
        reason: "thr_other is not a Captain",
        fix: "run it in the Captain thread, or from your terminal with --captain <thread-id>",
      },
    ],
  ] as const)("%s", async (_name, options, argv, asOther, blocker) => {
    const { host, captainId, asJson } = await captainSession(options as FakeOptions);
    if (asOther) host.addThread({ id: "thr_other" });
    const { result, json: body } = await asJson([...argv], asOther ? "thr_other" : captainId);
    expect(result.exitCode).toBe(1);
    expect(body).toMatchObject({ ok: false, blockers: [blocker] });
    expect(host.server.store.captain(captainId)?.repos).toHaveLength(1);
  });
});

describe("bb captain archive", () => {
  async function withTwoCrew() {
    const session = await captainSession();
    session.host.addThread({ id: "thr_a", parentThreadId: session.captainId });
    session.host.addThread({ id: "thr_b", parentThreadId: session.captainId });
    return session;
  }

  test("releases every live crew thread with notifications off, then archives the Captain", async () => {
    const { host, captainId, as, run: runAs } = await withTwoCrew();
    expect(await as(["archive"])).toMatchObject({
      exitCode: 0,
      stdout: `thr_a  released\nthr_b  released\n${captainId}  archived  Plugins\n`,
    });
    expect(
      host.harness.inspection.sdk.calls
        .map((call) => call.path)
        .filter((path) => path === "threads.update" || path === "threads.archive"),
    ).toEqual(["threads.update", "threads.update", "threads.archive"]);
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
    expect(await runAs(["archive", "--captain", captainId])).toMatchObject({
      exitCode: 0,
      stdout: `${captainId}  archived  Plugins\n`,
    });
    expect(host.sdkCalls("threads.archive")).toHaveLength(1);
  });

  test("keeps the Captain when a crew thread cannot be released", async () => {
    const { host, captainId, as } = await withTwoCrew();
    host.harness.sdk.stub("threads.update", async (args: { threadId: string }) => {
      if (args.threadId === "thr_b") throw new Error("thread is busy");
      return {};
    });
    const result = await as(["archive"]);
    expect(result.exitCode).toBe(3);
    expect(result.stdout).toContain("thr_b  failed  thread is busy");
    expect(host.sdkCalls("threads.archive")).toHaveLength(0);
    expect(host.server.registry.get(captainId)).not.toBeNull();
  });
});

describe("bb captain drive", () => {
  async function withCrew() {
    const session = await captainSession();
    const { host, captainId, run: runAs } = session;
    host.addThread({ id: "thr_crew", parentThreadId: captainId, environmentId: "env_mac" });
    const drive = join(host.storageRoot, captainId);
    const crew = (argv: string[], cwd?: string) => runAs(argv, "thr_crew", cwd);
    return { ...session, drive, crew };
  }

  test("crew writes/reads Drive files inline or from disk, and Captain reads what the plugin wrote", async () => {
    const { host, drive, as, crew } = await withCrew();
    writeFileSync(join(host.root, "report.md"), "# Report\nAll green.\n");

    expect(await as(["drive", "read", "CREW.md"])).toMatchObject({ exitCode: 0, stdout: "" });
    expect(await crew(["drive", "write", "crew/plan.md", "--content", "step one"])).toMatchObject({
      exitCode: 0,
      stdout: "crew/plan.md  written  8 bytes\n",
    });
    expect(
      (await crew(["drive", "write", "crew/reports/r1.md", "--file", "report.md"], host.root))
        .exitCode,
    ).toBe(0);
    expect(readFileSync(join(drive, "crew/plan.md"), "utf8")).toBe("step one");
    expect(await crew(["drive", "read", "crew/plan.md"])).toMatchObject({
      exitCode: 0,
      stdout: "step one",
    });
    expect(
      json((await crew(["drive", "read", "crew/reports/r1.md", "--json"])).stdout).results[0],
    ).toMatchObject({ id: "crew/reports/r1.md", content: "# Report\nAll green.\n" });
  });

  test("drive read returns the whole file after a session build read only its head", async () => {
    const { host, captainId, crew } = await withCrew();
    const big = `${"crew rule\n".repeat(20_000)}last line\n`;
    writeDrive(host, captainId, "CREW.md", big);
    await host.resolveConfig({ thread: { id: "thr_crew", parentThreadId: captainId } });
    expect((await crew(["drive", "read", "CREW.md"])).stdout).toBe(big);
  });

  test("refuses every path that leaves the Drive or escapes via symlink, and writes nothing outside it", async () => {
    const { host, drive, crew } = await withCrew();
    const outside = join(host.root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(drive, "escape"));
    symlinkSync(drive, join(drive, "crew"));

    for (const path of "../NOTES.md /etc/passwd a/../../x.md escape/x.md a\\b.md crew/CREW.md".split(
      " ",
    )) {
      expect((await crew(["drive", "write", path, "--content", "x"])).exitCode, path).toBe(1);
    }
    expect(existsSync(join(outside, "x.md"))).toBe(false);
    expect(readFileSync(join(drive, "CREW.md"), "utf8")).toBe("");
    expect((await crew(["drive", "read", "../../etc/hostname"])).exitCode).toBe(1);
  });

  test("crew write only under crew/: the Captain's rules and files are refused, with or without --captain", async () => {
    const { host, captainId, drive, as, crew, run: runAs } = await withCrew();
    writeDrive(host, captainId, "CREW.md", "rules");
    mkdirSync(join(drive, "crew"));
    symlinkSync(join(drive, "CREW.md"), join(drive, "crew", "rules.md"));
    const paths =
      "CAPTAIN.md CREW.md NOTES.md crew.md Crew.md skills/ship.md repos/BBP.md briefs/x.md crew/rules.md ./CREW.md".split(
        " ",
      );
    for (const extra of [[], ["--captain", captainId]]) {
      for (const path of paths) {
        const result = await crew(["drive", "write", path, "--content", "x", ...extra]);
        expect(result.exitCode, path).toBe(1);
        expect(result.stderr, path).toContain("crew write only under crew/");
      }
    }
    expect(readFileSync(join(drive, "CREW.md"), "utf8")).toBe("rules");
    for (const path of ["CAPTAIN.md", "NOTES.md"]) {
      expect(readFileSync(join(drive, path), "utf8"), path).toBe("");
    }
    for (const path of ["crew.md", "Crew.md", "skills", "repos", "briefs"]) {
      expect(existsSync(join(drive, path)), path).toBe(false);
    }
    // The Captain and the user's terminal still write anywhere in the Drive.
    expect((await as(["drive", "write", "CREW.md", "--content", "new"])).exitCode).toBe(0);
    expect(
      (await runAs(["drive", "write", "NOTES.md", "--content", "n", "--captain", captainId]))
        .exitCode,
    ).toBe(0);
    expect(readFileSync(join(drive, "CREW.md"), "utf8")).toBe("new");
  });

  test("a re-parented crew thread follows its bb parent, not a stale crew row, and unauthorized callers are refused", async () => {
    const { host, captainId, crew, run: runAs } = await withCrew();
    const other = await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
    host.server.store.putCrewRole({
      threadId: "thr_moved",
      captainId,
      role: "implement",
      reportDueSince: null,
      contractSent: true,
    });
    host.addThread({ id: "thr_moved", parentThreadId: other });
    host.addThread({ id: "thr_stranger" });
    writeDrive(host, other, "CREW.md", "other rules");

    expect(await runAs(["drive", "read", "CREW.md"], "thr_moved")).toMatchObject({
      exitCode: 0,
      stdout: "other rules",
    });
    expect(
      (await runAs(["drive", "write", "crew/n.md", "--content", "x"], "thr_moved")).exitCode,
    ).toBe(0);
    expect(existsSync(join(host.storageRoot, other, "crew", "n.md"))).toBe(true);
    expect(existsSync(join(host.storageRoot, captainId, "crew", "n.md"))).toBe(false);

    for (const [result, error] of [
      [
        await crew(["drive", "read", "CREW.md", "--captain", other]),
        "acts only for the Plugins Captain",
      ],
      [
        await runAs(["drive", "read", "CREW.md"], "thr_stranger"),
        "thr_stranger is not a Captain or one of its crew",
      ],
    ] as const) {
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(error);
    }
  });
});

describe("bb captain routine", () => {
  async function routineCli() {
    const session = await captainSession({ clearRoutines: true });
    const { host, captainId, run: runAs } = session;
    const prompt = join(host.root, "sweep.md");
    writeFileSync(prompt, "Run bb captain status --all and nudge stalled crew.");
    const r = (args: string[], threadId: string | undefined = captainId) =>
      runAs(["routine", ...args], threadId);
    const shell = (args: string[]) => runAs(["routine", ...args]);
    const addRoutine = (name: string, ...schedule: string[]) =>
      r(["add", "--name", name, ...schedule, "--prompt-file", prompt]);
    const addSweep = () => addRoutine("Sweep", "--cron", "0 9 * * *");
    return { ...session, prompt, r, shell, addRoutine, addSweep };
  }

  test("add prints the schedule in words and the next run, and --in/update/pause/resume/show/remove act by id or name", async () => {
    const { host, asJson, r, addRoutine } = await routineCli();
    const added = await addRoutine("Sweep", "--cron", "0 9 * * 1-5", "--timezone", "UTC");
    expect(added.exitCode).toBe(0);
    expect(added.stdout).toMatch(
      /^r1 {2}added {2}"Sweep" {2}Every weekday at 9:00 AM \(UTC\) {2}next \w{3}, \w{3} \d+, \d+:\d\d (AM|PM) UTC\n$/u,
    );
    expect((await asJson(["routine", "list"])).json.results).toMatchObject([
      { id: "r1", state: "active", name: "Sweep", when: "Every weekday at 9:00 AM", enabled: true },
    ]);

    await addRoutine("Check deploy", "--in", "2h");
    const automation = [...host.automations.rows.values()][1];
    expect(automation?.trigger).toEqual({ triggerType: "once", runAt: host.now() + 2 * 3_600_000 });
    expect(
      (await r(["update", "check deploy", "--cron", "0 10 * * 1", "--timezone", "Europe/Berlin"]))
        .stdout,
    ).toContain('r2  updated  "Check deploy"  Every Monday at 10:00 AM (Europe/Berlin)');
    expect((await r(["pause", "r2"])).stdout).toMatch(/^r2 {2}paused/u);
    expect(automation?.enabled).toBe(false);
    expect((await r(["resume", "r2"])).stdout).toMatch(/^r2 {2}active/u);

    const shown = await r(["show", "r2", "--runs"]);
    expect(shown.stdout).toContain("When to run: Every Monday at 10:00 AM (Europe/Berlin)");
    expect(shown.stdout).toContain("Run bb captain status --all");
    expect(shown.stdout).toContain("Runs:\nnone yet");

    expect((await r(["remove", "Check deploy"])).stdout).toMatch(/^r2 {2}removed/u);
    expect(host.automations.rows.size).toBe(1);
  });

  test("run wakes the Captain at once and records a test run", async () => {
    const { host, r, shell, addSweep } = await routineCli();
    await addSweep();
    // The stored script: the fired automation calls the hidden command, with no thread.
    host.automations.onRun = async (row, runId) => {
      await shell([
        "fire",
        row.execution.env?.["BB_CAPTAIN_ROUTINE_ID"] ?? "",
        "--automation",
        row.id,
        "--run",
        runId,
      ]);
    };
    expect((await r(["run", "r1"])).stdout).toMatch(
      /^r1 {2}running {2}"Sweep" {2}test run arun_\d+ started/u,
    );
    await expect
      .poll(() => host.sent.filter((s) => s.text.startsWith("[captain] routine r1")).length)
      .toBe(1);
    expect(host.server.store.routineRuns("r1")).toMatchObject([
      { trigger: "test", status: "sent" },
    ]);
  });

  test.each([
    ["a one-shot that ran reads done", "done", /^r1 {2}done {2}"Once" {2}Once, .* {2}ran once\n$/u],
    [
      "a one-shot whose only run was skipped reads missed, not done",
      "missed",
      /^r1 {2}missed {2}"Once" .* its one run was previous run still queued; give it a new time\n$/u,
    ],
    ["a re-armed, paused one-shot does not read done (finding 14)", "rearmed", /^r1 {2}paused /u],
  ] as const)("%s", async (_label, mode, pattern) => {
    const { host, captainId, r, shell, addRoutine } = await routineCli();
    await addRoutine("Once", "--in", "1m");
    const automation = [...host.automations.rows.values()][0];
    host.setNow(host.now() + 61_000);
    if (mode === "missed") {
      host.queued.set(captainId, [
        queuedRow("qm_r1", '[captain] routine r1 "Once" · test', { kind: "turn" }),
      ]);
    }
    await shell(["fire", "r1", "--automation", automation?.id ?? ""]);
    if (automation !== undefined) automation.enabled = false;
    if (mode === "rearmed") {
      await r(["update", "r1", "--in", "1h"]);
      await r(["pause", "r1"]);
    }
    expect((await r(["list"])).stdout).toMatch(pattern);
  });

  test("shell access, fire validation (finding 18), thread auth (finding 6), and bad schedule refusals", async () => {
    const { host, captainId, prompt, r, shell, addRoutine } = await routineCli();
    const sweepArgs = ["add", "--name", "Sweep", "--cron", "0 9 * * *", "--prompt-file", prompt];
    await shell([...sweepArgs, "--captain", captainId]);
    const automation = [...host.automations.rows.values()][0]?.id ?? "";
    expect((await shell(["pause", "r1"])).exitCode).toBe(0);
    expect((await shell(["list", "--captain", "Plugins"])).stdout).toMatch(/^r1 {2}paused/u);
    expect((await shell(["resume", "r1", "--captain", captainId])).exitCode).toBe(0);

    const stale = await shell(["fire", "r1", "--automation", "auto_gone"]);
    expect(stale.exitCode).toBe(1);
    expect(stale.stderr).toContain("automation auto_gone no longer schedules r1");
    expect(
      (await shell(["fire", "r1", "--automation", automation, "--captain", "Nope"])).stderr,
    ).toContain("belongs to Plugins Captain");
    expect(
      (await shell(["fire", "r1", "--automation", automation, "--captain", "Plugins"])).stdout,
    ).toMatch(/^r1 {2}sent/u);

    const other = await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
    host.addThread({ id: "thr_crew1", parentThreadId: captainId });
    host.addThread({ id: "thr_plain" });
    for (const [thread, args, matches] of [
      ["thr_crew1", ["list"], ["thr_crew1 is crew of the Plugins Captain", captainId]],
      [
        "thr_crew1",
        ["list", "--captain", captainId],
        ["thr_crew1 is crew of the Plugins Captain", captainId],
      ],
      ["thr_crew1", ["fire", "r1", "--automation", "auto_1"], ["crew cannot manage routines"]],
      [
        other,
        ["pause", "r1", "--captain", captainId],
        [`${other} acts only for the Other Captain, not "${captainId}"`],
      ],
      [other, ["pause", "r1"], ["has no routine"]],
      ["thr_plain", ["list", "--captain", captainId], ["thr_plain is not a Captain"]],
      [other, ["fire", "r1", "--automation", "auto_1"], ["acts only for the Other Captain"]],
    ] as const) {
      const result = await r([...args], thread);
      expect(result.exitCode).toBe(1);
      for (const expected of matches) expect(result.stderr).toContain(expected);
    }
    // The user's terminal still works with --captain.
    expect((await shell(["pause", "r1", "--captain", captainId])).exitCode).toBe(0);

    for (const [args, message] of [
      [["--cron", "*/5 * * * *"], "at most every 15 minutes"],
      [["--cron", "0 9 * * *", "--timezone", "Nowhere/Land"], "unknown time zone"],
      [["--in", "soon"], "cannot read --in soon"],
      [["--in", "1h", "--cron", "0 9 * * *"], "pass one of them"],
      [[], "a routine needs a schedule"],
    ] as const) {
      expect((await addRoutine("Sweep2", ...args)).stderr).toContain(message);
    }
  });

  test("fire is hidden from help", async () => {
    const names = (captainCli({} as CommandDeps).commands ?? []).map((command) => command.name);
    expect(names).toContain("routine-run");
    expect(names.some((name) => name.includes("fire"))).toBe(false);
    const help = await run(await captainHost(), ["routine", "--help"]);
    const out = `${help.stdout ?? ""}${help.stderr ?? ""}`;
    expect(out).toContain("routine run");
    expect(out).not.toContain("fire");
  });
});

describe("parseDuration", () => {
  test.each([
    ["1m", 60_000],
    ["90m", 5_400_000],
    ["1h30m", 5_400_000],
    ["2d", 172_800_000],
    ["", null],
    ["0m", null],
    ["2 hours", null],
  ])("%s", (text, ms) => {
    expect(parseDuration(text)).toBe(ms);
  });
});
