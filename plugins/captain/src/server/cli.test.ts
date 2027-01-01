import * as fs from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { captainCli } from "./cli.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { parseDuration } from "./commands/routine.ts";
import {
  captainHost,
  captainSession,
  expectCliFail,
  expectCliOk,
  expectCliRefused,
  firstResult,
  MAC_HOST,
  newCaptain,
  parseCliJson as json,
  queuedRow,
  seedIssueThread,
  seedCrewRole,
  writeDrive,
  type CaptainHost,
  runPass,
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
        { bbProjectId: "proj_plugins", linearTeamKey: "BBP" },
        { bbProjectId: "proj_rampage", linearTeamKey: "RAMPAGE" },
      ],
    });
    expect(host.sdkCalls("threads.spawn")).toHaveLength(1);
    expect(fs.readFileSync(file, "utf8")).toBe("Ship on Fridays.");
    expect(host.metadata.get(`${captainId} genui`)).toEqual({ audience: "person" });
    expect(host.released).toHaveLength(1);
    expect(host.queued.get(captainId)).toHaveLength(1);
  });

  test("refuses all blockers at once with no side effects, and reads --prompt-file on invoking host", async () => {
    const h1 = await captainHost();
    h1.tasks.down = true;
    const body = json(
      (await fail(run(h1, ["new", "--name", "Plugins", "--repo", "nope,bb-plugins", "--json"])))
        .stdout,
    );
    expect(body.ok).toBe(false);
    expect(body.blockers.map((b) => b.fix)).toEqual([
      "bb project list",
      expect.stringContaining("retry shortly"),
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
    await runPass(host);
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
    await runPass(host);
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

  test("a multi-task tell reads the routine queue only once", async () => {
    const { host, as, dispatch, addRoutine, fire, captainId } = await routineCli();
    const first = host.addTask("BBP-1");
    const second = host.addTask("BBP-2");
    const crew = await dispatch(first.key);
    seedIssueThread(host.server.store, captainId, {
      threadId: crew,
      taskId: second.id,
      taskKey: second.key,
    });
    host.busy.add(captainId);
    await addRoutine("Quiet", "--cron", "0 9 * * *");
    await fire("r1", [...host.automations.rows.values()][0]!.id);
    const calls = () => host.sdkCalls("threads.queuedMessages.list").length;
    const before = calls();
    expectCliOk(await as(["tell", crew, "--message", "Continue"]));
    expect(host.server.store.issueThreadsOf([crew])).toHaveLength(2);
    expect(calls() - before).toBe(1);
  });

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
