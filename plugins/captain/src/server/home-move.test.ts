import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import {
  captainSession,
  expectCliOk,
  expectCliRefused,
  fireRoutine,
  giveOwnProject,
  newCaptain,
  parseCliJson,
  sentTexts,
  type CaptainHost,
  type FakeOptions,
} from "../../test/test-host.ts";

const SHARED = "proj_captains";
const MOVE = ["switch-model", "--shared-project", "--captain"];
const httpGone = () => Object.assign(new Error("HTTP 404: Thread not found"), { status: 404 });

/**
 * A Captain in a project of its own with everything a move has to carry: a
 * neighbour already in the shared project, crew the user stopped, an ask, a
 * note, an icon, a paused routine and files in its old folder.
 */
async function ownSession(options: FakeOptions = {}) {
  const s = await captainSession({
    ...options,
    captainArgs: ["--name", "Plugins", "--repo", "bb-plugins,rampage"],
    tasks: [{ key: "BBP-1", title: "work", description: "Target branch: main" }],
  });
  const { host, captainId: id } = s;
  const own = await giveOwnProject(host, id);
  const neighbour = await newCaptain(host, ["--name", "Neighbour", "--repo", "rampage"]);
  const crew = await s.dispatch("BBP-1");
  host.stopThread(crew);
  host.updateThread(id, { sectionId: "sec_1", pinnedAt: 7 });
  host.database().exec(`
    UPDATE captains SET hidden_at=1 WHERE thread_id='${id}';
    INSERT INTO captain_icons VALUES('${id}','icon','Star',1);
    INSERT INTO asks(id,captain_id,kind,text,detail,asked_at,message_seq) VALUES('ask','${id}','decision','what','',1,31);
    INSERT INTO notes(id,captain_id,kind,text,detail,posted_at) VALUES('note','${id}','blocker','why','',1);`);
  writeFileSync(join(host.storageRoot, id, "NOTES.md"), "handoff");
  const folder = join(host.captainsDir, "plugins");
  writeFileSync(join(folder, "watch.py"), "mine");
  const store = () => host.server.store;
  const auto = (routineId: string) =>
    host.automations.rows.get(store().routine(routineId)!.automationId!)!;
  const routines = store()
    .routinesOf(id)
    .map((r) => r.id);
  auto(routines[1]!).enabled = false;
  const oldFolders = structuredClone(host.projectFolders.get(own));
  const move = (...extra: string[]) => host.runCli([...MOVE, id, ...extra]);
  const owner = () => host.server.registry.byName("Plugins")!.threadId;

  /** The Captain is whole in exactly one place: `id` in its own project, or a successor in the shared one. */
  const expectWhole = async (texts: string[] = []) => {
    const now = owner();
    const moved = now !== id;
    const home = moved ? SHARED : own;
    expect(store().unfinishedHomeMoves()).toEqual([]);
    expect(store().isMoving(now)).toBe(false);
    expect(store().captain(now)).toMatchObject({ homeProjectId: home, ownProject: !moved });
    expect(host.server.registry.get(now)).toMatchObject({
      homeProjectId: home,
      ownProject: !moved,
    });
    const live = [...host.threads.values()].filter(
      (t) => t.archivedAt === null && t.parentThreadId === null && t.id !== neighbour,
    );
    expect(live.map((t) => [t.id, t.projectId])).toEqual([[now, home]]);
    const autos = [...host.automations.rows.values()].filter((r) =>
      routines.includes(r.execution.env?.["BB_CAPTAIN_ROUTINE_ID"] ?? ""),
    );
    expect(autos.map((r) => r.id).toSorted()).toEqual(
      routines.map((r) => store().routine(r)!.automationId).toSorted(),
    );
    expect(autos.every((r) => r.projectId === home)).toBe(true);
    expect(routines.map((r) => auto(r).enabled)).toEqual(routines.map((_, i) => i !== 1));
    expect(
      store()
        .routinesOf(now)
        .map((r) => r.id),
    ).toEqual(routines);
    expect(host.threads.get(crew)).toMatchObject({ parentThreadId: now, status: "idle" });
    expect(host.metadata.get(`${crew} captain`)).toMatchObject({ crew: { captainId: now } });
    // Neither the stopped crew nor the neighbour hears of it, and no Captain's folders are shared.
    expect(sentTexts(host, crew)).toEqual([]);
    expect(sentTexts(host, neighbour)).toEqual([]);
    expect(host.projectFolders.get(SHARED) ?? []).toEqual([]);
    expect(host.projectFolders.get(own)).toEqual(oldFolders);
    for (const table of ["asks", "notes", "captain_repos", "crew_roles"])
      expect(
        host.database().prepare(`SELECT 1 FROM ${table} WHERE captain_id=?`).get(now),
        table,
      ).toBeTruthy();
    expect(store().captainIcon(now)).toEqual({ kind: "icon", name: "Star" });
    expect(store().hiddenCaptainIds()).toEqual([now]);
    expect(readFileSync(join(host.storageRoot, now, "NOTES.md"), "utf8")).toBe("handoff");
    expect(readFileSync(join(folder, "watch.py"), "utf8")).toBe("mine");
    expectCliOk(
      await host.runCli(["drive", "write", "check", "--content", "ok", "--captain", now]),
    );
    expect(sentTexts(host, now)).toEqual(texts);
    expect(host.released.filter((r) => r.threadId === now && now !== id)).toHaveLength(
      moved ? 1 : 0,
    );
    return moved;
  };
  return { ...s, id, own, crew, folder, auto, routines, move, owner, expectWhole, store };
}

test("one command moves a Captain into the shared project on the same model, with all it has", async () => {
  const s = await ownSession();
  const { host, id, own, move, owner, folder } = s;
  const preview = expectCliOk(await move("--dry-run"));
  expect(preview.stdout).toContain(`Spawn in the shared Captains project ${SHARED}`);
  expect(host.sdkCalls("threads.spawn")).toHaveLength(3);
  expect(await s.expectWhole()).toBe(false);

  const result = expectCliOk(await move());
  expect(await s.expectWhole()).toBe(true);
  expect(result.stdout).toContain(`${id} → ${owner()} in the shared Captains project`);
  expect(result.stdout).toContain(`The old project ${own} is empty except for its archived chats`);
  expect(result.stdout).toContain(`Its files stay in ${folder}`);
  const spawn = host.sdkCalls("threads.spawn").at(-1)!;
  expect(spawn).toMatchObject({
    projectId: SHARED,
    providerId: "claude-code",
    model: "claude-opus-5-5",
    reasoningLevel: "high",
    environment: { type: "host", workspace: { type: "unmanaged", path: null } },
    pinned: true,
    sectionId: "sec_1",
    title: "Plugins",
  });
  for (const text of [id, folder, host.captainsDir, "bb captain status --all"])
    expect(spawn["prompt"]).toContain(text);
  expect(host.metadata.get(`${owner()} captain`)).toEqual({ captain: { name: "Plugins" } });
  // The new home behaves as any Captain's there: repos come and go without folders.
  expectCliOk(await host.runCli(["repo", "remove", "rampage"], { threadId: owner() }));
  expectCliOk(await host.runCli(["repo", "add", "rampage"], { threadId: owner() }));
  expect(host.projectFolders.get(SHARED) ?? []).toEqual([]);

  // Running it again finds nothing to do, and an ordinary switch works from here.
  const again = expectCliOk(await host.runCli([...MOVE, "Plugins"]));
  expect(again.stdout).toContain("already in the shared Captains project");
  expect(host.sdkCalls("threads.spawn")).toHaveLength(4);
});

test("it can change the model too, and refuses half a model or one for a Captain already there", async () => {
  const s = await ownSession();
  const model = ["--provider", "codex", "--model", "gpt-6.3-astra", "--reasoning", "medium"];
  expectCliRefused(await s.move("--model", "gpt-6.3-astra"), "Missing model settings");
  expectCliOk(await s.move(...model));
  expect(await s.expectWhole()).toBe(true);
  expect(s.host.sdkCalls("threads.spawn").at(-1)).toMatchObject({
    projectId: SHARED,
    providerId: "codex",
    model: "gpt-6.3-astra",
    reasoningLevel: "medium",
  });
  expectCliRefused(await s.host.runCli([...MOVE, "Plugins", ...model]), "drop --shared-project");
});

test("a busy Captain is refused before anything changes", async () => {
  const s = await ownSession();
  s.host.updateThread(s.id, { status: "active" });
  expectCliRefused(await s.move(), "status=active");
  s.host.updateThread(s.id, { status: "idle" });
  expect(await s.expectWhole()).toBe(false);
  expect(s.host.sdkCalls("threads.spawn")).toHaveLength(3);
});

test("the old project is not called empty while something else still lives there", async () => {
  const s = await ownSession();
  await s.host.bb.sdk.plugins.callRpc({
    pluginId: "automations",
    method: "automations_create",
    input: { projectId: s.own, name: "Wisp · Review", trigger: {}, execution: { mode: "script" } },
    outputSchema: { parse: (value: unknown) => value } as never,
  });
  const result = expectCliOk(await s.move());
  expect(result.stdout).toContain(`Keep the old project ${s.own}: it still holds automation`);
  expect(result.stdout).toContain("Wisp · Review");
  expect(result.stdout).not.toContain("can delete it");
});

describe("a move that fails", () => {
  const faults: Record<string, (host: CaptainHost, id: string) => void> = {
    spawn: (host) => {
      host.sdkGate.before = (path) => {
        if (path === "threads.spawn") throw new Error("spawn refused");
      };
    },
    "routine copies": (host) => void (host.automations.refuseCreate = "no"),
    reparenting: (host) => void host.sdkFailing.add("threads.update"),
    archiving: (host, id) => void host.archiveFails.add(id),
  };
  test.each(Object.keys(faults))(
    "at %s leaves it working in its old place at once, and a rerun moves it",
    async (step) => {
      const s = await ownSession();
      faults[step]!(s.host, s.id);
      const refused = await s.move();
      expect(refused.exitCode).toBe(1);
      expect(await s.expectWhole()).toBe(false);
      s.host.sdkGate.before = null;
      s.host.automations.refuseCreate = null;
      s.host.sdkFailing.clear();
      s.host.archiveFails.clear();
      expectCliOk(await s.move());
      expect(await s.expectWhole()).toBe(true);
    },
  );

  test("says so, and --abort works while the undo is still pending", async () => {
    const s = await ownSession();
    let gone = false;
    s.host.sdkGate.before = (path) => {
      gone ||= path === "threads.archive";
      if (gone) throw new Error("bb is gone");
    };
    const refused = await s.move();
    expect(refused.stderr).toContain("Captain repeats it every minute");
    expect(s.store().isMoving(s.owner())).toBe(true);
    s.host.sdkGate.before = null;
    expectCliOk(await s.host.runCli(["switch-model", "--captain", s.id, "--abort"]));
    expect(await s.expectWhole()).toBe(false);
  });
});

test("a pending switch of model is left for its own retry or --abort", async () => {
  const s = await ownSession();
  const { host, id, own, move, store } = s;
  const model = ["--provider", "codex", "--model", "gpt-6.3-astra", "--reasoning", "medium"];
  host.sdkFailing.add("projects.get");
  expect((await host.runCli(["switch-model", "--captain", id, ...model])).exitCode).toBe(1);
  host.sdkFailing.clear();
  const pending = store().modelMove(id);
  expect(pending).not.toBeNull();
  for (const extra of [["--dry-run"], [], [...model, "--dry-run"], model]) {
    expect((await move(...extra)).stderr).toContain("Finish the pending switch");
    expect(store().modelMove(id)).toEqual(pending);
  }
  expectCliOk(await host.runCli(["switch-model", "--captain", id, ...model]));
  expect(store().captain(s.owner())).toMatchObject({ homeProjectId: own, ownProject: true });
});

test("a dry run leaves an unfinished move between projects alone", async () => {
  const s = await ownSession();
  let gone = false;
  s.host.sdkGate.before = (path) => {
    gone ||= path === "threads.archive";
    if (gone) throw new Error("bb is gone");
  };
  await s.move();
  s.host.sdkGate.before = null;
  const pending = s.store().modelMove(s.id);
  await s.move("--dry-run");
  await s.move("--dry-run", "--provider", "codex", "--model", "x", "--reasoning", "medium");
  expect(s.store().modelMove(s.id)).toEqual(pending);
  await s.host.server.moves.settle();
  expect(await s.expectWhole()).toBe(false);
});

/** The calls to bb one whole move makes, in order. */
async function callsOfMove(): Promise<string[]> {
  const s = await ownSession();
  const calls: string[] = [];
  s.host.sdkGate.before = (path) => void calls.push(path);
  expectCliOk(await s.move());
  return calls;
}

// The server dies at every call of a move in turn, before it lands or after; or one call fails
// and bb carries on. The settler alone must then end in one of the two places. A read leaves
// nothing behind, so losing its answer is the same as dying before the next call.
const READ = /\.(?:get|list|config|timeline|defaultExecutionOptions|experimental_list\w+)$/u;
const LANES = 4;
vi.setConfig({ hookTimeout: 120_000 });
describe.each(["before", "after", "once"] as const)("bb gone %s a call", (kind) => {
  test.each(Array.from({ length: LANES }, (_, lane) => lane))(
    "leaves the Captain whole, lane %i",
    async (lane) => {
      const paths = await callsOfMove();
      const steps = paths.flatMap((path, i) =>
        kind === "before" || !READ.test(path) ? [i + 1] : [],
      );
      expect(steps.length).toBeGreaterThan(20);
      const ends = new Set<boolean>();
      for (const at of steps.filter((_, i) => i % LANES === lane)) {
        const s = await ownSession();
        const gate = s.host.sdkGate;
        let calls = 0;
        gate.before = (path) => {
          calls += 1;
          if (kind === "before" ? calls >= at : kind === "after" ? calls > at : calls === at)
            throw new Error(`bb is gone at ${path}`);
        };
        if (kind === "after")
          gate.after = (path) => {
            if (calls >= at) throw new Error(`bb is gone after ${path}`);
          };
        await s.move();
        gate.before = gate.after = null;
        if (kind !== "once") await s.host.reload();
        await s.host.server.moves.settle();
        await s.host.server.routines.settleCleanups();
        try {
          ends.add(await s.expectWhole());
        } catch (error) {
          throw new Error(`${kind} call ${at}, ${paths[at - 1]}: ${(error as Error).message}`, {
            cause: error,
          });
        }
        await s.host.currentHarness().lifecycle.dispose();
      }
      expect(ends.size).toBeGreaterThan(0);
    },
    120_000,
  );
});

describe("routines due during a move", () => {
  const DUE = 5_000;
  const wakes = (s: Awaited<ReturnType<typeof ownSession>>, routineId: string) =>
    [...new Set([s.owner(), s.id])]
      .flatMap((id) => sentTexts(s.host, id))
      .filter((text) => text.startsWith(`[captain] routine ${routineId} `));
  /** Run `during` once, at the move's first archive or its undo's. */
  const midway = (host: CaptainHost, during: () => Promise<unknown> | void) => {
    let done: Promise<unknown> | null = null;
    host.sdkGate.before = (path) => {
      if (path !== "threads.archive" || done) return;
      done = Promise.resolve(during());
    };
    return () => done;
  };

  test.each(["commit", "undo"] as const)(
    "a cron that came due while paused fires once after %s",
    async (outcome) => {
      const s = await ownSession();
      const { host } = s;
      const [cron, paused, later] = s.routines as [string, string, string];
      s.auto(cron).nextRunAt = DUE;
      s.auto(paused).nextRunAt = DUE;
      if (outcome === "undo") host.archiveFails.add(s.id);
      midway(host, () => host.setNow(DUE + 1));
      const result = await s.move();
      host.sdkGate.before = null;
      expect(result.exitCode).toBe(outcome === "commit" ? 0 : 1);
      expect(wakes(s, cron)).toHaveLength(1);
      expect(wakes(s, paused)).toHaveLength(0);
      expect(wakes(s, later)).toHaveLength(0);
      await host.server.moves.settle();
      await host.reload();
      await host.server.moves.settle();
      expect(wakes(s, cron)).toHaveLength(1);
      // Its next run is again an ordinary one.
      await fireRoutine(host, cron, s.store().routine(cron)!.automationId!);
      expect(wakes(s, cron)).toHaveLength(2);
    },
  );

  test("a run that starts during the move waits for its end instead of being refused", async () => {
    const s = await ownSession();
    const [cron] = s.routines as [string];
    const before = s.store().routine(cron)!.automationId!;
    const fired = midway(s.host, () => fireRoutine(s.host, cron, before));
    expectCliOk(await s.move());
    expect(await fired()).toMatchObject({ state: "skipped" });
    expect(wakes(s, cron)).toHaveLength(1);
    // The old automation is gone, and a late call from it does nothing.
    expect(s.host.automations.rows.has(before)).toBe(false);
    await expect(fireRoutine(s.host, cron, before)).rejects.toThrow("no longer schedules");
  });

  test.each(["commit", "undo"] as const)(
    "a one-shot due during the move fires once after %s",
    async (outcome) => {
      const s = await ownSession();
      const { host } = s;
      const { threadId, name, homeProjectId } = s.store().captain(s.id)!;
      const once = await host.server.routines.create(
        { threadId, name, homeProjectId },
        { name: "Once", instruction: "Check", schedule: { at: DUE } },
      );
      if (outcome === "undo") host.archiveFails.add(s.id);
      midway(host, () => host.setNow(DUE + 1));
      await s.move();
      host.sdkGate.before = null;
      await host.server.moves.settle();
      expect(wakes(s, once.id)).toHaveLength(1);
      const view = await host.server.routines.view(s.store().routine(once.id)!);
      expect(view).toMatchObject({ done: true, missed: false });
    },
  );

  test("a routine whose run has just started stops the move, which is undone", async () => {
    const s = await ownSession();
    s.auto(s.routines[0]!).running = true;
    expect((await s.move()).stderr).toContain("is running now");
    expect(await s.expectWhole()).toBe(false);
  });
});

test("a Captain whose thread is gone breaks no listing and no check, and has nothing to move", async () => {
  const s = await ownSession();
  const { host, id } = s;
  const get = host.bb.sdk.threads.get;
  host.harness.sdk.stub("threads.get", async (args: { threadId: string }) => {
    if (args.threadId === id) throw httpGone();
    return get(args) as never;
  });
  for (const extra of [[], ["--dry-run"]])
    expectCliRefused(await s.move(...extra), "there is nothing to move");
  expect(host.sdkCalls("threads.spawn")).toHaveLength(3);
  expect(s.store().modelMove(id)).toBeNull();

  expect(await s.rpc("captains")).toMatchObject({ ids: expect.arrayContaining([id]) });
  expectCliOk(await host.runCli(["status", "--captain", id]));
  expectCliOk(await host.runCli(["routine", "list", "--captain", id]));
  expect((await host.server.check.pass()).skipped).toEqual([]);
  await host.server.moves.settle();
  expectCliOk(await host.runCli(["archive", "--captain", id]));
  expect(host.server.registry.get(id)).toBeNull();
});

test("only a Captain in its own project has files in a folder that the successor hears about", async () => {
  const s = await ownSession();
  const args = ["--provider", "codex", "--model", "gpt-6.3-astra", "--reasoning", "medium"];
  expectCliOk(await s.host.runCli(["switch-model", "--captain", "Neighbour", ...args]));
  const spawn = s.host.sdkCalls("threads.spawn").at(-1)!;
  expect(spawn["prompt"]).not.toContain("Captains project");
  expect(spawn["pluginMetadata"]).toEqual({ captain: { name: "Neighbour" } });
  expect(spawn["environment"]).toMatchObject({ type: "reuse" });
  expect(existsSync(s.folder)).toBe(true);
  expect(parseCliJson((await s.move("--json")).stdout).results[0]).toMatchObject({
    id: s.id,
    state: "switched",
    successor: s.owner(),
  });
});
