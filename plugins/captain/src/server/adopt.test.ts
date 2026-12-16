import { uuid, v2Session } from "../../test/tasks-v2-fake.ts";
import { describe, expect, test } from "vitest";
import type { AdoptOptions, AdoptResult } from "../contract/rpc.ts";
import { captainSession, newCaptain, type CaptainHost } from "../../test/test-host.ts";

const NEW = { kind: "new", projectKey: "BBPLUGINS", title: "Fix the sidebar flicker" };
const EXISTING = { kind: "existing", key: "BBPLUGINS-1" };
const CREW_PLUGINS = "thr_side is already crew of the Plugins Captain";
const taskCalls = (h: CaptainHost, m: string) => h.tasks.calls.filter((c) => c.method === m);
const reasons = (r: AdoptResult) => (r.ok ? [] : r.blockers.map((b) => b.reason));
const addOther = (h: CaptainHost, name = "Other") =>
  newCaptain(h, ["--name", name, "--repo", "bb-plugins"]);

/** Make the next call of one Tasks method fail, as a timeout or refusal would, until disarmed. */
function failTasksMethod(host: CaptainHost, method: string): () => void {
  const { calls } = host.tasks;
  const push = calls.push.bind(calls);
  let armed = true;
  calls.push = (...entries) => {
    const count = push(...entries);
    if (armed && entries.some((e) => e.method === method)) {
      host.tasks.down = true;
      queueMicrotask(() => (host.tasks.down = false));
    }
    return count;
  };
  return () => (armed = false);
}

function failThreadRead(host: CaptainHost, shouldFail: (reads: number) => boolean) {
  const get = host.threads.get.bind(host.threads);
  let [reads, failing] = [0, true];
  host.threads.get = (id: string) =>
    id === "thr_side" && failing && shouldFail(++reads) ? undefined : get(id);
  return () => void (failing = false);
}

/** A Captain over bb-plugins with one open and one done task, and a thread to adopt. */
async function adoptHost() {
  const s = await captainSession({
    tasks: [
      { key: "BBPLUGINS-1", title: "Render PR images" },
      { key: "BBPLUGINS-2", title: "Old work", status: "done" },
    ],
  });
  const { host, captainId, rpc, run, as: cli } = s;
  host.addThread({ id: "thr_side", status: "idle", title: "Fix the sidebar flicker" });
  const adopt = (input: Record<string, unknown>) =>
    rpc<AdoptResult>("adopt", { captainId, threadId: "thr_side", role: "implement", ...input });
  const options = (threadId = "thr_side") =>
    rpc<AdoptOptions>("adoptOptions", { threadId, open: 1 });
  const tell = async (key: string, msg: string) =>
    expect((await cli(["tell", key, "--message", msg])).exitCode).toBe(0);
  const dispatchSide = (
    key = "BBPLUGINS-1",
    role = "Implement",
    tid = captainId,
    extra: string[] = [],
  ) => run(["dispatch", key, "--role", role, "--thread", "thr_side", ...extra], tid);
  return Object.assign(s, {
    cli,
    adopt,
    options,
    tell,
    dispatchSide,
    dispatchSideOk: async (k = "BBPLUGINS-1", r = "Implement", t = captainId) =>
      expect((await dispatchSide(k, r, t)).exitCode).toBe(0),
    crewOf: (...keys: string[]) => rpc("crewOf", { keys }),
    creates: () => taskCalls(host, "createTask"),
    sentTo: (id = captainId) => host.sent.filter((m) => m.threadId === id).map((m) => m.text),
    side: () => host.threads.get("thr_side"),
    setSide: (p: Parameters<typeof host.updateThread>[1]) => host.updateThread("thr_side", p),
    sideRole: () => host.server.store.crewRole("thr_side"),
    blockers: async (id?: string) => (await options(id)).captains[0]?.blockers,
    adoptOk: async (input: Record<string, unknown>, exp: Record<string, unknown> = {}) => {
      const res = await adopt(input);
      expect(res).toMatchObject({ ok: true, ...exp });
      return res;
    },
    expectReasons: async (input: Record<string, unknown>, exp: unknown[]) =>
      expect(reasons(await adopt(input))).toEqual(exp),
    attachSide: (key = "BBPLUGINS-1", preset = "Implement") =>
      host.attach(host.tasks.tasks.find((t) => t.key === key)!.id, "thr_side", preset),
    attachFirst: () => (
      host.addThread({ id: "thr_first", status: "idle", parentThreadId: captainId }),
      host.attach(host.tasks.tasks[0]!.id, "thr_first", "Implement")
    ),
    failAttach: async (input: Record<string, unknown> = { task: EXISTING }) => {
      const disarm = failTasksMethod(host, "taskThreadsAttach");
      const res = await adopt(input);
      expect(res.ok).toBe(false);
      disarm();
      return res;
    },
  });
}

type Adopt = Awaited<ReturnType<typeof adoptHost>>;
const expectSideInStatus = async (s: Adopt) =>
  expect((await s.cli(["status", "--all"])).stdout).toMatch(
    /BBPLUGINS-1\s+\S+\s+thr_side\s+Implement/u,
  );
const expectContractTell = async (s: Adopt, key: string) => (
  await s.tell(key, "Continue."),
  expect(s.host.sent.at(-1)?.text).toMatch(/Final:[\s\S]*Continue\./u)
);

describe("adoptOptions & crewOf", () => {
  test("lists live Captains, open tasks, dispatchable roles, fork blockers, and held roles", async () => {
    const s = await adoptHost();
    const read = await s.options();
    expect(read.thread).toMatchObject({ id: "thr_side", title: "Fix the sidebar flicker" });
    expect(read.captains).toEqual([
      {
        id: s.captainId,
        name: "Plugins",
        repos: [expect.objectContaining({ key: "BBPLUGINS" })],
        tasks: [{ key: "BBPLUGINS-1", title: "Render PR images", status: "todo", held: [] }],
        blockers: [],
      },
    ]);
    expect(read.roles.map((r) => r.label)).toEqual(["Implement", "Review"]);
    expect(read.tasksError).toBeNull();

    s.host.addThread({ id: "thr_fork", originKind: "fork" });
    const [blocker] = (await s.blockers("thr_fork")) ?? [];
    expect(blocker?.reason).toContain("thr_fork is a fork");
    expect(blocker?.fix).not.toMatch(/<task>|Implement/u);

    s.attachFirst();
    expect((await s.options()).captains[0]?.tasks[0]?.held).toEqual(["implement"]);
  });

  test("a Captain's crew on a task is refused, crewOf names its Captain, and a child on no task is allowed", async () => {
    const s = await adoptHost();
    s.setSide({ parentThreadId: s.captainId });
    expect(await s.blockers()).toEqual([]);
    await s.adoptOk({ task: EXISTING });
    expect(await s.blockers()).toMatchObject([{ reason: CREW_PLUGINS }]);
    expect(await s.crewOf("thr_side", "thr_other", s.captainId)).toEqual({
      thr_side: s.captainId,
      thr_other: null,
      [s.captainId]: null,
    });
  });

  test.each(["Implement", "Hotfix"])(
    "a Captain's child live on a task with no role record is refused onto another task (%s preset)",
    async (preset) => {
      const s = await adoptHost();
      s.host.tasks.tasks[1]!.status = "todo";
      s.setSide({ parentThreadId: s.captainId });
      s.attachSide("BBPLUGINS-1", preset);
      expect(await s.crewOf("thr_side")).toEqual({ thr_side: s.captainId });
      expect(await s.blockers()).toMatchObject([{ reason: CREW_PLUGINS }]);
      await s.expectReasons({ role: "review", task: { kind: "existing", key: "BBPLUGINS-2" } }, [
        CREW_PLUGINS,
      ]);
      expect(s.host.tasks.taskThreads).toHaveLength(1);
      expect(s.sideRole()).toBeNull();
    },
  );

  test("a read at the parent-change event of dispatch --thread already names the Captain", async () => {
    const s = await adoptHost();
    // bb's only event for this adopt is the parent change, made before Tasks'
    // attach: emit it there and read as the menu's refetch would.
    const { calls } = s.host.tasks;
    const push = calls.push.bind(calls);
    let read: Promise<unknown> = Promise.resolve();
    calls.push = (...entries) => {
      if (entries.some((e) => e.method === "taskThreadsAttach")) {
        read = s.host.harness.behavior
          .emitThreadEvent("experimental_thread.parentChanged", {
            thread: { ...(s.side() as object) },
          } as never)
          .then(() => s.crewOf("thr_side"));
      }
      return push(...entries);
    };
    await s.dispatchSideOk();
    expect(await read).toEqual({ thr_side: s.captainId });
  });
});

describe("adopt", () => {
  test("adopts onto an existing task through the dispatch --thread path", async () => {
    const s = await adoptHost();
    expect(await s.adopt({ task: EXISTING })).toEqual({
      ok: true,
      task: "BBPLUGINS-1",
      created: false,
      detail: "contract on first tell",
      warnings: [],
    });
    // The same writes `bb captain dispatch --thread` makes.
    expect(s.host.sdkCalls("threads.update")[0]).toEqual({
      threadId: "thr_side",
      parentThreadId: s.captainId,
      parentNotifications: "stuck",
    });
    expect(taskCalls(s.host, "taskThreadsAttach")[0]?.input).toEqual({
      taskId: s.host.tasks.tasks[0]?.id,
      threadId: "thr_side",
      presetName: "Implement",
    });
    expect(s.sideRole()).toMatchObject({
      captainId: s.captainId,
      role: "implement",
      contractSent: false,
    });
    expect(s.creates()).toHaveLength(0);
    await expectSideInStatus(s);
  });

  test("active thread gets contract + permission warnings, new task creates from title, held role refused", async () => {
    const s1 = await adoptHost();
    s1.setSide({ status: "active" });
    s1.host.permissionModes.set("thr_side", "auto");
    const warn =
      "warning: thr_side runs in auto permission mode; Captain tells cannot approve escalations for it";
    await s1.adoptOk({ task: EXISTING }, { detail: "contract sent", warnings: [warn] });
    expect(s1.host.sent.map((m) => [m.threadId, m.senderThreadId])).toEqual([
      ["thr_side", s1.captainId],
    ]);

    const s2 = await adoptHost();
    await s2.adoptOk({ role: "implement", task: NEW }, { task: "BBPLUGINS-3", created: true });
    expect(s2.creates()[0]?.input).toMatchObject({ title: NEW.title, status: "todo" });
    expect(s2.sideRole()).toMatchObject({ role: "implement" });

    const s3 = await adoptHost();
    s3.attachFirst();
    const res = await s3.adopt({ task: EXISTING });
    expect(res).toEqual({
      ok: false,
      blockers: [
        {
          reason: "BBPLUGINS-1 already has a live Implement thread, thr_first",
          fix: "pick another task or role",
        },
      ],
    });
    expect(JSON.stringify(res)).not.toContain("--again");
    expect(s3.side()?.parentThreadId ?? null).toBeNull();
  });

  test.each([
    ["a Captain thread", "captain"],
    ["a task outside the Captain's repos", "foreign"],
    ["a fork thread with a new task", "fork"],
  ] as const)("refuses %s without creating a task or updating the thread", async (_label, kind) => {
    const s = await adoptHost();
    if (kind === "foreign") s.host.addTask("OTHER-1");
    if (kind === "fork") s.host.addThread({ id: "thr_fork", originKind: "fork" });
    const [input, expected] =
      kind === "captain"
        ? [{ threadId: s.captainId, task: EXISTING }, `${s.captainId} is a Captain`]
        : kind === "foreign"
          ? [
              { task: { kind: "existing", key: "OTHER-1" } },
              expect.stringContaining("not in this Captain's repos"),
            ]
          : [{ threadId: "thr_fork", task: NEW }, expect.stringContaining("thr_fork is a fork")];
    await s.expectReasons(input, [expected]);
    expect(s.creates()).toHaveLength(0);
    expect(s.host.sdkCalls("threads.update")).toHaveLength(0);
  });
});

// Review findings 1 and 2 on 8f210e0, from its repro tests.
describe("adopts onto one task and role", () => {
  test("two threads at once: one is adopted, the other refused, as is a third later", async () => {
    const s = await adoptHost();
    s.host.addThread({ id: "thr_two", status: "idle", title: "Another" });
    s.host.addThread({ id: "thr_three", status: "idle", title: "A third" });
    const [one, two] = await Promise.all([
      s.adopt({ task: EXISTING }),
      s.adopt({ threadId: "thr_two", task: EXISTING }),
    ]);
    const held = ["BBPLUGINS-1 already has a live Implement thread, thr_side"];
    expect(one.ok).toBe(true);
    expect(reasons(two)).toEqual(held);
    await s.expectReasons({ threadId: "thr_three", task: EXISTING }, held);
    expect((await s.cli(["status", "--all"])).stdout).not.toMatch(/thr_two|thr_three/u);
  });
});

describe("a refused or retried adopt with a new task makes no extra task", () => {
  test("missing Tasks preset, Tasks failure before create, failure after create, and concurrent adopts", async () => {
    const s1 = await adoptHost();
    s1.host.tasks.presets = s1.host.tasks.presets.filter((p) => p.name !== "Review");
    await s1.adoptOk({ role: "review", task: NEW }, { created: true });
    expect(s1.creates()).toHaveLength(1);
    expect(s1.host.tasks.taskThreads).toMatchObject([
      { threadId: "thr_side", presetName: "Review" },
    ]);

    const s2 = await adoptHost();
    s2.host.addThread({ id: "thr_existing", parentThreadId: s2.captainId, status: "idle" });
    const disarm = failTasksMethod(s2.host, "crewSnapshot");
    expect((await s2.adopt({ task: NEW })).ok).toBe(false);
    expect(s2.creates()).toHaveLength(0);
    disarm();
    await s2.adoptOk({ task: NEW }, { created: true });
    expect(s2.creates()).toHaveLength(1);

    const s3 = await adoptHost();
    // After the task exists, adopt reads the thread once, then `threads.update`
    // reads it again: fail that second read, so the update throws.
    let readsAfterCreate = 0;
    const stop = failThreadRead(s3.host, () => s3.creates().length > 0 && ++readsAfterCreate === 2);
    await expect(s3.adopt({ task: NEW })).rejects.toThrow();
    expect(s3.creates()).toHaveLength(1);
    stop();
    await s3.adoptOk({ task: NEW }, { task: "BBPLUGINS-3" });
    expect(s3.creates()).toHaveLength(1);

    const s4 = await adoptHost();
    const [one, two] = await Promise.all([s4.adopt({ task: NEW }), s4.adopt({ task: NEW })]);
    expect(one).toMatchObject({ ok: true, task: "BBPLUGINS-3" });
    expect(reasons(two)).toEqual([CREW_PLUGINS]);
    expect(s4.creates()).toHaveLength(1);
  });
});

describe("a new task reuses only the task its own failed attempt left", () => {
  test.each([
    ["another title", "Different work"],
    ["the same title", NEW.title],
  ])("after a finished adopt and a detach, %s gets its own task", async (_label, title) => {
    const s = await adoptHost();
    await s.adoptOk({ task: NEW }, { task: "BBPLUGINS-3", created: true });
    s.setSide({ parentThreadId: null });
    await s.adoptOk(
      { role: "review", task: { ...NEW, title } },
      { task: "BBPLUGINS-4", created: true },
    );
    expect(s.creates()).toHaveLength(2);
  });

  test("a retry with an edited title gets that title; a dispatched failed-attempt task is not reused", async () => {
    const s1 = await adoptHost();
    await s1.failAttach({ task: NEW });
    const second = await s1.adoptOk(
      { task: { ...NEW, title: "Retitled before retry" } },
      { created: true },
    );
    expect(s1.host.tasks.tasks.find((t) => t.key === (second.ok ? second.task : ""))?.title).toBe(
      "Retitled before retry",
    );

    const s2 = await adoptHost();
    await s2.failAttach({ task: NEW });
    expect((await s2.cli(["dispatch", "BBPLUGINS-3", "--role", "Implement"])).exitCode).toBe(0);
    await s2.adoptOk({ task: NEW }, { task: "BBPLUGINS-4", created: true });
  });

  test.each([1, 2, 3, 4, 5, 6])(
    "a thread read that fails at read %i: a retry ends adopted on one task",
    async (position) => {
      const s = await adoptHost();
      const stop = failThreadRead(s.host, (reads) => reads === position);
      const first = await s.adopt({ task: NEW }).catch(() => null);
      stop();
      // A read late enough fails after the adopt finished; the retry then finds it crew.
      if (first?.ok !== true) expect((await s.adopt({ task: NEW })).ok).toBe(true);
      expect(s.sideRole()).toMatchObject({ captainId: s.captainId });
      expect(s.creates()).toHaveLength(1);
      expect(s.host.tasks.taskThreads).toHaveLength(1);
    },
  );
});

describe("a half-finished adopt can be finished from the dialog", () => {
  test.each([
    ["tell", ["tell", "BBPLUGINS-1", "--message", "Before retry."]],
    ["dispatch", ["dispatch", "BBPLUGINS-1", "--role", "Implement"]],
  ])("%s cannot backfill a role while adoption is pending", async (_label, command) => {
    const s = await adoptHost();
    await s.failAttach();
    s.attachSide();
    expect((await s.cli(command)).exitCode).toBe(0);
    await s.dispatchSideOk();
    await s.tell("BBPLUGINS-1", "After retry.");
    expect(s.sentTo("thr_side").filter((t) => t.includes("Final:"))).toEqual([
      expect.stringContaining("After retry."),
    ]);
  });

  test("New task under a second Captain leaves the first Captain's completed adoption on its own task", async () => {
    const s = await adoptHost();
    const otherId = await addOther(s.host);
    await s.adoptOk({ task: NEW }, { task: "BBPLUGINS-3" });
    s.setSide({ parentThreadId: null });
    await s.adoptOk({ captainId: otherId, task: NEW }, { task: "BBPLUGINS-4", created: true });
    expect(s.host.tasks.taskThreads.map(({ taskId }) => taskId)).toEqual(
      s.host.tasks.tasks.slice(2).map(({ id }) => id),
    );
  });

  type RetrySpec = {
    landed?: boolean;
    title?: string;
    errored?: boolean;
    oldCaptain?: boolean;
    checkListOnce?: boolean;
    checkTell?: boolean;
  };
  test.each<[string, RetrySpec]>([
    ["before attach lands (reads candidate threads once)", { checkListOnce: true }],
    ["when the attach landed", { landed: true }],
    [
      "after an errored landed attachment and edited title",
      { landed: true, title: "Edited after the attach", errored: true },
    ],
    [
      "after a landed attach with an edited title",
      { landed: true, title: "Another title", checkTell: true },
    ],
    [
      "after a landed attach with an old Captain role",
      { landed: true, oldCaptain: true, checkTell: true },
    ],
  ])("new-task retry %s reuses BBPLUGINS-3", async (_label, spec) => {
    const s = await adoptHost();
    if (spec.oldCaptain) {
      await s.dispatchSideOk("BBPLUGINS-1", "Implement", await addOther(s.host, "Previous"));
      s.setSide({ parentThreadId: null });
      s.host.tasks.taskThreads.length = 0;
    }
    await s.failAttach({ task: NEW });
    if (spec.landed) s.attachSide("BBPLUGINS-3");
    if (spec.errored) {
      s.setSide({ status: "error" });
      s.host.tasks.taskThreads[0]!.liveStatus = "failed";
    }
    if (spec.checkListOnce) s.host.tasks.calls.length = 0;
    await s.adoptOk(
      { task: { ...NEW, title: spec.title ?? NEW.title } },
      { task: "BBPLUGINS-3", created: false },
    );
    if (spec.checkListOnce) expect(taskCalls(s.host, "listTaskThreads")).toHaveLength(1);
    expect(s.creates()).toHaveLength(spec.checkListOnce ? 0 : 1);
    expect(s.host.tasks.taskThreads.map((r) => r.threadId)).toEqual(["thr_side"]);
    if (spec.checkTell) await expectContractTell(s, "BBPLUGINS-3");
  });

  test("incomplete attach survives historical attachment and project move across check pass", async () => {
    const s1 = await adoptHost();
    s1.attachSide("BBPLUGINS-2");
    s1.host.tasks.taskThreads[0]!.liveStatus = "completed";
    await s1.failAttach();
    expect((await s1.host.server.check.pass()).skipped).toEqual([]);
    s1.attachSide("BBPLUGINS-1");
    await s1.adoptOk({ task: EXISTING });
    await expectContractTell(s1, "BBPLUGINS-1");

    const s2 = await adoptHost();
    await newCaptain(s2.host, ["--name", "Plugins", "--repo", "rampage"]);
    await s2.failAttach();
    const task = s2.host.tasks.tasks[0]!;
    s2.attachSide("BBPLUGINS-1");
    Object.assign(task, { formerKeys: [task.key], key: "RAMPAGE-99" });
    expect((await s2.host.server.check.pass()).skipped).toEqual([]);
    expect(await s2.blockers()).toEqual([]);
    await s2.adoptOk({ task: { kind: "existing", key: task.key } });
    await expectContractTell(s2, task.key);
  });

  test.each(["dialog", "CLI"])(
    "a landed attach can be retried through the %s after a check pass",
    async (entry) => {
      const s = await adoptHost();
      await s.failAttach();
      s.attachSide();
      expect((await s.host.server.check.pass()).skipped).toEqual([]);
      if (entry === "dialog") {
        expect(await s.crewOf("thr_side")).toEqual({ thr_side: null });
        expect(await s.blockers()).toEqual([]);
        await s.adoptOk({ task: EXISTING });
      } else await s.dispatchSideOk();
      expect(s.host.tasks.taskThreads).toHaveLength(1);
      await s.tell("BBPLUGINS-1", "Continue.");
      await s.tell("BBPLUGINS-1", "Send an update.");
      expect(s.host.sent.filter((m) => m.threadId === "thr_side")).toMatchObject([
        { text: expect.stringMatching(/Final:[\s\S]*Continue\./u), senderThreadId: s.captainId },
        { text: "Send an update.", senderThreadId: s.captainId },
      ]);
    },
  );

  test.each([
    ["attach fails after the parent is set; Adopt again converges", false],
    ["an attach that landed but reported failure: Adopt again records the role", true],
  ] as const)("%s", async (_label, landed) => {
    const s = await adoptHost();
    const failed = await s.failAttach();
    if (landed) {
      // Tasks did attach it: a timeout after the work was done.
      s.attachSide();
    } else {
      expect(failed).toMatchObject({
        ok: false,
        blockers: [{ fix: "press Adopt again; it continues where this one stopped" }],
      });
      expect(s.side()).toMatchObject({ parentThreadId: s.captainId });
      expect(s.sideRole()).toBeNull();
      // The menu still offers it, and the dialog shows no blocker.
      expect(await s.blockers()).toEqual([]);
    }
    const retry = await s.adoptOk(
      { task: EXISTING },
      { task: "BBPLUGINS-1", ...(landed ? { created: false } : {}) },
    );
    if (landed) expect(retry.ok && retry.detail).toContain("contract on first tell");
    expect(s.host.tasks.taskThreads.map((r) => r.threadId)).toEqual(["thr_side"]);
    expect(s.sideRole()).toMatchObject({
      captainId: s.captainId,
      role: "implement",
      contractSent: false,
    });
    await expectSideInStatus(s);
  });
});

describe("moving crew between Captains and the adoption goal", () => {
  /** thr_side as live crew of Plugins on BBPLUGINS-1, with a second Captain, Other. */
  async function crewOfPlugins() {
    const s = await adoptHost();
    const otherId = await addOther(s.host);
    await s.adoptOk({ task: EXISTING });
    expect(s.side()?.parentThreadId ?? null).toBe(s.captainId);
    return Object.assign(s, { otherId });
  }

  test("adoptOptions names current Captain, refuses unconfirmed/stale moves, and moveFrom transfers once", async () => {
    const s = await crewOfPlugins();
    const read = await s.options();
    expect(read.current).toEqual({ id: s.captainId, name: "Plugins" });
    const byCaptain = Object.fromEntries(read.captains.map((c) => [c.id, c.blockers]));
    expect(byCaptain[s.captainId]).toMatchObject([{ reason: CREW_PLUGINS }]);
    expect(byCaptain[s.otherId]).toEqual([]);

    await s.expectReasons({ captainId: s.otherId, task: NEW }, [CREW_PLUGINS]);
    await s.expectReasons({ captainId: s.otherId, task: NEW, moveFrom: s.otherId }, [
      "thr_side is no longer crew of the Captain the dialog showed",
    ]);
    expect(s.creates()).toHaveLength(0);
    const other = await s.dispatchSide("BBPLUGINS-1", "Review", s.otherId);
    expect(other.exitCode).not.toBe(0);
    expect(other.stdout + other.stderr).toContain(
      "Adopt into Captain from the thread's menu moves it",
    );

    await s.adoptOk(
      { captainId: s.otherId, task: NEW, moveFrom: s.captainId },
      { task: "BBPLUGINS-3", created: true },
    );
    expect(s.side()?.parentThreadId).toBe(s.otherId);
    expect(s.sideRole()?.captainId).toBe(s.otherId);
    // It leaves its old task: only the new one holds it in Tasks.
    expect(
      s.host.tasks.taskThreads
        .filter((r) => r.threadId === "thr_side")
        .map((r) => s.host.tasks.tasks.find((t) => t.id === r.taskId)?.key),
    ).toEqual(["BBPLUGINS-3"]);
    expect(s.sentTo()).toEqual([
      "[captain] The user moved thr_side from your crew to the Other Captain, onto BBPLUGINS-3, and detached it from BBPLUGINS-1. It is no longer your crew. If BBPLUGINS-1 still needs work, dispatch a new thread for it.",
    ]);
  });

  test("failed move finishes as plain adopt; non-crew child can be moved too", async () => {
    const s1 = await crewOfPlugins();
    await s1.failAttach({ captainId: s1.otherId, task: EXISTING, moveFrom: s1.captainId });
    const read1 = await s1.options();
    // Nothing strands it: the dialog offers the Captain it was moving to, with no blocker.
    expect(read1.current).toEqual({ id: s1.otherId, name: "Other" });
    expect(read1.captains.find((c) => c.id === s1.otherId)?.blockers).toEqual([]);
    await s1.adoptOk({ captainId: s1.otherId, task: EXISTING });
    expect(s1.sideRole()?.captainId).toBe(s1.otherId);

    const s2 = await adoptHost();
    const otherId = await addOther(s2.host);
    s2.setSide({ parentThreadId: s2.captainId });
    const read2 = await s2.options();
    expect(read2.current).toEqual({ id: s2.captainId, name: "Plugins" });
    expect(read2.captains.find((c) => c.id === otherId)?.blockers).toEqual([]);
    await s2.adoptOk({ captainId: otherId, task: NEW, moveFrom: s2.captainId }, { warnings: [] });
    expect(s2.sentTo()).toEqual([
      expect.stringMatching(
        /^\[captain\] The user moved thr_side, a thread under you that was not your crew, to the Other Captain, onto BBPLUGINS-\d+\. It is no longer under you\.$/u,
      ),
    ]);
  });

  test.each([
    [
      "a goal reaches the Captain that now has the thread",
      false,
      "  Finish the flicker fix and open a PR ",
    ],
    [
      "a goal that cannot be sent comes back as a warning; the adoption stands",
      true,
      "Ship it today",
    ],
  ])("%s", async (_label, failSend, goal) => {
    const s = await adoptHost();
    if (failSend) s.host.sendFails.add(s.captainId);
    const expected = failSend
      ? {
          task: "BBPLUGINS-1",
          warnings: [expect.stringContaining("your goal did not reach the Captain")],
        }
      : { warnings: [] };
    await s.adoptOk({ task: EXISTING, goal }, expected);
    if (!failSend) {
      expect(s.sentTo()).toEqual([
        '[captain] The user adopted thr_side onto BBPLUGINS-1 as Implement and asked: "Finish the flicker fix and open a PR". Turn that into its next step, and send it with `bb captain tell BBPLUGINS-1 --role Implement --message-file <path>`.',
      ]);
    }
  });

  test("dispatch --thread with an out-of-range --rung reports both the --thread blocker and valid rung range", async () => {
    const s = await adoptHost();
    const extra = ["--rung", "99", "--json"];
    const res = await s.dispatchSide("BBPLUGINS-1", "Implement", s.captainId, extra);
    expect(res.exitCode).toBe(1);
    const rungReason =
      "--rung picks a new thread's model; a thread brought in with --thread keeps its own";
    expect(JSON.parse(res.stdout)).toMatchObject({
      ok: false,
      blockers: [
        { reason: rungReason, fix: "drop --rung" },
        {
          reason: "Implement's ladder has 2 rungs, not 99",
          fix: "pass --rung 1 to 2, or add a rung in Captain settings",
        },
      ],
    });
  });
});

test.each(["same thread", "other thread", "comments"])(
  "Review adoption refuses %s history before CLI or menu writes",
  async (history) => {
    const s = await adoptHost();
    const key = EXISTING.key;
    if (history === "comments") {
      s.host.tasks.comments.push({
        id: "01JCMT00000000000000000001",
        taskId: s.host.tasks.tasks[0]!.id,
        body: "Final: claims",
        authorName: "Worker",
        source: "agent",
        threadId: "thr_old",
        notifyParent: false,
        delivery: { state: "delivered" },
        createdAt: "2026-07-15T17:01:00.000Z",
      });
    } else if (history === "same thread") await s.dispatchSideOk();
    else expect((await s.cli(["dispatch", key, "--role", "Implement"])).exitCode).toBe(0);
    const writes = () => [
      s.host.sdkCalls("threads.update").length,
      s.host.sdkCalls("threads.updatePluginMetadata").length,
      taskCalls(s.host, "taskThreadsAttach").length,
      taskCalls(s.host, "taskThreadsDetach").length,
      s.sideRole(),
      s.host.server.store.pendingAdoption("thr_side", s.captainId),
    ];
    const before = writes();
    const cli = await s.dispatchSide(key, "Review", s.captainId, ["--again"]);
    expect(cli.exitCode).toBe(1);
    expect(cli.stdout + cli.stderr).toContain("bb captain dispatch BBPLUGINS-1 --role Review");
    expect((await s.adopt({ role: "review", task: EXISTING })).ok).toBe(false);
    expect(writes()).toEqual(before);
  },
);

test.each(["implement", "review"])("native new task %s", async (role) => {
  const { host, adopt, v2 } = await v2Session({ clearCalls: true });
  host.addThread({ id: "thr_side", status: "idle", title: "Side" });
  const result = await adopt(
    "thr_side",
    { kind: "new", projectKey: "BBP", title: "Side" },
    { role },
  );
  expect(result).toMatchObject({ ok: true });
  if (role === "review") {
    expect(v2.calls).toContain("v2ListComments");
    expect(v2.calls).not.toContain("v2ListAttachments");
  }
});
test.each(["implement", "review"])("retry after failed attach %s", async (role) => {
  const s = await adoptHost();
  await s.failAttach({ task: EXISTING, role });
  await s.adoptOk({ task: EXISTING, role });
});
test.each(["implement", "review"])("move back as %s", async (role) => {
  const { dispatch, v2, host, captainId, adopt, store } = await v2Session();
  v2.comments = [];
  v2.attachments.clear();
  const id = await dispatch("BBP-3");
  const next = await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
  expect(
    await adopt(id, { kind: "existing", key: "BBP-4" }, { captainId: next, moveFrom: captainId }),
  ).toMatchObject({ ok: true });
  expect(store.threadsOnIssue(uuid(3))).toEqual([]);
  expect(store.threadsOnIssue(uuid(3), { includeDetached: true })).toMatchObject([
    { threadId: id, role: "implement", liveStatus: "detached" },
  ]);
  const res = await adopt(id, { kind: "existing", key: "BBP-3" }, { role, moveFrom: next });
  expect(res).toMatchObject({ ok: role === "implement" });
  if (role === "implement") {
    expect(store.threadsOnIssue(uuid(3))).toMatchObject([{ threadId: id, role, liveStatus: null }]);
    expect(store.threadsOnIssue(uuid(4))).toEqual([]);
  } else {
    expect(res).toMatchObject({ blockers: [{ fix: "bb captain dispatch BBP-3 --role Review" }] });
    expect(store.threadsOnIssue(uuid(4))).toMatchObject([{ threadId: id, captainId: next }]);
  }
});
test.each(["Implementation audit", "Captain Implement · 2"])(
  "Review adoption checks the exact role of preset %s",
  async (preset) => {
    const s = await adoptHost();
    s.host.addThread({ id: "thr_extra", status: "idle" });
    s.host.attach(s.host.tasks.tasks[0]!.id, "thr_extra", preset);
    const r = await s.adopt({ task: EXISTING, role: "review" });
    expect(r).toMatchObject({ ok: preset === "Implementation audit" });
  },
);
