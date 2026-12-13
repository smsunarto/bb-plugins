import { describe, expect, test } from "vitest";
import type { AdoptOptions, AdoptResult } from "../contract/rpc.ts";
import { captainSession, newCaptain, type CaptainHost } from "../../test/test-host.ts";

const NEW = { kind: "new", projectKey: "BBPLUGINS", title: "Fix the sidebar flicker" };
const EXISTING = { kind: "existing", key: "BBPLUGINS-1" };
const CREW_PLUGINS = "thr_side is already crew of the Plugins Captain";
const taskCalls = (host: CaptainHost, method: string) =>
  host.tasks.calls.filter((c) => c.method === method);
const creates = (host: CaptainHost) => taskCalls(host, "createTask");
const reasons = (result: AdoptResult) => (result.ok ? [] : result.blockers.map((b) => b.reason));
const sentTexts = (host: CaptainHost, threadId: string) =>
  host.sent.filter((m) => m.threadId === threadId).map((m) => m.text);
const addOther = (host: CaptainHost, name = "Other") =>
  newCaptain(host, ["--name", name, "--repo", "bb-plugins"]);

/** Make the next call of one Tasks method fail, as a timeout or refusal would, until disarmed. */
function failTasksMethod(host: CaptainHost, method: string): () => void {
  const { calls } = host.tasks;
  const push = calls.push.bind(calls);
  let armed = true;
  calls.push = (...entries) => {
    const count = push(...entries);
    if (armed && entries.some((entry) => entry.method === method)) {
      host.tasks.down = true;
      queueMicrotask(() => (host.tasks.down = false));
    }
    return count;
  };
  return () => (armed = false);
}

function failThreadRead(host: CaptainHost, shouldFail: (readCount: number) => boolean) {
  const get = host.threads.get.bind(host.threads);
  let reads = 0;
  let failing = true;
  host.threads.get = (id: string) =>
    id === "thr_side" && failing && shouldFail(++reads) ? undefined : get(id);
  return () => void (failing = false);
}

/** A Captain over bb-plugins with one open and one done task, and a thread to adopt. */
async function adoptHost() {
  const session = await captainSession({
    tasks: [
      { key: "BBPLUGINS-1", title: "Render PR images" },
      { key: "BBPLUGINS-2", title: "Old work", status: "done" },
    ],
  });
  const { host, captainId, rpc, run, as: cli } = session;
  host.addThread({ id: "thr_side", status: "idle", title: "Fix the sidebar flicker" });
  const adopt = (input: Record<string, unknown>) =>
    rpc<AdoptResult>("adopt", { captainId, threadId: "thr_side", role: "implement", ...input });
  const options = (threadId = "thr_side") =>
    rpc<AdoptOptions>("adoptOptions", { threadId, open: 1 });
  const tell = async (key: string, message: string) =>
    expect((await cli(["tell", key, "--message", message])).exitCode).toBe(0);
  const dispatchSide = (
    key = "BBPLUGINS-1",
    role = "Implement",
    threadId = captainId,
    extra: string[] = [],
  ) => run(["dispatch", key, "--role", role, "--thread", "thr_side", ...extra], threadId);
  return Object.assign(session, {
    cli,
    adopt,
    options,
    tell,
    dispatchSide,
    dispatchSideOk: async (key = "BBPLUGINS-1", role = "Implement", threadId = captainId) =>
      expect((await dispatchSide(key, role, threadId)).exitCode).toBe(0),
    status: () => cli(["status", "--all"]),
    sideRole: () => host.server.store.crewRole("thr_side"),
    detachSide: () => host.updateThread("thr_side", { parentThreadId: null }),
    blockers: async (threadId?: string) => (await options(threadId)).captains[0]?.blockers,
    async adoptOk(input: Record<string, unknown>, expected: Record<string, unknown> = {}) {
      const res = await adopt(input);
      expect(res).toMatchObject({ ok: true, ...expected });
      return res;
    },
    expectReasons: async (input: Record<string, unknown>, expected: unknown[]) =>
      expect(reasons(await adopt(input))).toEqual(expected),
    expectSideInStatus: async () =>
      expect((await cli(["status", "--all"])).stdout).toMatch(
        /BBPLUGINS-1\s+\S+\s+thr_side\s+Implement/u,
      ),
    attachSide: (key = "BBPLUGINS-1", preset = "Implement") =>
      host.attach(host.tasks.tasks.find((t) => t.key === key)!.id, "thr_side", preset),
    attachFirst() {
      host.addThread({ id: "thr_first", status: "idle", parentThreadId: captainId });
      host.attach(host.tasks.tasks[0]!.id, "thr_first", "Implement");
    },
    async failAttach(input: Record<string, unknown> = { task: EXISTING }) {
      const disarm = failTasksMethod(host, "taskThreadsAttach");
      const result = await adopt(input);
      expect(result.ok).toBe(false);
      disarm();
      return result;
    },
    async expectContractTell(key: string) {
      await tell(key, "Continue.");
      expect(host.sent.at(-1)?.text).toMatch(/Final:[\s\S]*Continue\./u);
    },
    expectPassClean: async () => expect((await host.server.check.pass()).skipped).toEqual([]),
  });
}

describe("adoptOptions", () => {
  test("lists the live Captains, their open tasks and the dispatchable roles", async () => {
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
    expect(read.roles.map((role) => role.label)).toEqual(["Implement", "Review"]);
    expect(read.tasksError).toBeNull();
  });

  test("marks the roles another live thread already holds on a task", async () => {
    const s = await adoptHost();
    s.attachFirst();
    expect((await s.options()).captains[0]?.tasks[0]?.held).toEqual(["implement"]);
  });

  test("a Captain's crew on a task is refused; a Captain's child on no task is not", async () => {
    const s = await adoptHost();
    s.host.updateThread("thr_side", { parentThreadId: s.captainId });
    expect(await s.blockers()).toEqual([]);

    await s.adoptOk({ task: EXISTING });
    expect(await s.blockers()).toMatchObject([{ reason: CREW_PLUGINS }]);
  });

  test.each(["Implement", "Hotfix"])(
    "a Captain's child live on a task with no role record is refused onto another task (%s preset)",
    async (preset) => {
      const s = await adoptHost();
      s.host.tasks.tasks[1]!.status = "todo";
      s.host.updateThread("thr_side", { parentThreadId: s.captainId });
      s.attachSide("BBPLUGINS-1", preset);
      expect(await s.rpc("crewOf", { keys: ["thr_side"] })).toEqual({ thr_side: s.captainId });
      expect(await s.blockers()).toMatchObject([{ reason: CREW_PLUGINS }]);
      await s.expectReasons({ role: "review", task: { kind: "existing", key: "BBPLUGINS-2" } }, [
        CREW_PLUGINS,
      ]);
      expect(s.host.tasks.taskThreads).toHaveLength(1);
      expect(s.sideRole()).toBeNull();
    },
  );

  test("a fork's refusal names no placeholder task or role", async () => {
    const s = await adoptHost();
    s.host.addThread({ id: "thr_fork", originKind: "fork" });
    const [blocker] = (await s.blockers("thr_fork")) ?? [];
    expect(blocker?.reason).toContain("thr_fork is a fork");
    expect(blocker?.fix).not.toMatch(/<task>|Implement/u);
  });
});

describe("crewOf", () => {
  test("names the Captain each thread is crew of on a task, null otherwise", async () => {
    const s = await adoptHost();
    await s.adopt({ task: EXISTING });
    expect(await s.rpc("crewOf", { keys: ["thr_side", "thr_other", s.captainId] })).toEqual({
      thr_side: s.captainId,
      thr_other: null,
      [s.captainId]: null,
    });
  });

  test("a read at the parent-change event of dispatch --thread already names the Captain", async () => {
    const s = await adoptHost();
    // bb's only event for this adopt is the parent change, made before Tasks'
    // attach: emit it there and read as the menu's refetch would.
    const { calls } = s.host.tasks;
    const push = calls.push.bind(calls);
    let read: Promise<unknown> = Promise.resolve();
    calls.push = (...entries) => {
      if (entries.some((entry) => entry.method === "taskThreadsAttach")) {
        read = s.host.harness.behavior
          .emitThreadEvent("experimental_thread.parentChanged", {
            thread: { ...(s.host.threads.get("thr_side") as object) },
          } as never)
          .then(() => s.rpc("crewOf", { keys: ["thr_side"] }));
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
    expect(creates(s.host)).toHaveLength(0);
    await s.expectSideInStatus();
  });

  test("an active thread gets its contract at once, sent as the Captain", async () => {
    const s = await adoptHost();
    s.host.updateThread("thr_side", { status: "active" });
    await s.adoptOk({ task: EXISTING }, { detail: "contract sent" });
    expect(s.host.sent.map((m) => [m.threadId, m.senderThreadId])).toEqual([
      ["thr_side", s.captainId],
    ]);
  });

  test("carries dispatch's warning for a thread outside full permission mode", async () => {
    const s = await adoptHost();
    s.host.permissionModes.set("thr_side", "auto");
    await s.adoptOk(
      { task: EXISTING },
      {
        warnings: [
          "warning: thr_side runs in auto permission mode; Captain tells cannot approve escalations for it",
        ],
      },
    );
  });

  test("creates a task from the thread's title, then adopts onto it", async () => {
    const s = await adoptHost();
    await s.adoptOk({ role: "implement", task: NEW }, { task: "BBPLUGINS-3", created: true });
    expect(creates(s.host)[0]?.input).toMatchObject({ title: NEW.title, status: "todo" });
    expect(s.sideRole()).toMatchObject({ role: "implement" });
  });

  test("a task another live thread holds in that role is refused with no CLI-only fix", async () => {
    const s = await adoptHost();
    s.attachFirst();
    const result = await s.adopt({ task: EXISTING });
    expect(result).toEqual({
      ok: false,
      blockers: [
        {
          reason: "BBPLUGINS-1 already has a live Implement thread, thr_first",
          fix: "pick another task or role",
        },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("--again");
    expect(s.host.threads.get("thr_side")?.parentThreadId ?? null).toBeNull();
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
    expect(creates(s.host)).toHaveLength(0);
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
    expect((await s.status()).stdout).not.toMatch(/thr_two|thr_three/u);
  });
});

describe("a refused or retried adopt with a new task makes no extra task", () => {
  test("a missing Tasks role preset still adopts from Captain role defaults", async () => {
    const s = await adoptHost();
    s.host.tasks.presets = s.host.tasks.presets.filter((p) => p.name !== "Review");
    await s.adoptOk({ role: "review", task: NEW }, { created: true });
    expect(creates(s.host)).toHaveLength(1);
    expect(s.host.tasks.taskThreads).toMatchObject([
      { threadId: "thr_side", presetName: "Review" },
    ]);
  });

  test("a Tasks failure in dispatch's own reads refuses before the task exists", async () => {
    const s = await adoptHost();
    s.host.addThread({ id: "thr_existing", parentThreadId: s.captainId, status: "idle" });
    const disarm = failTasksMethod(s.host, "crewSnapshot");
    expect((await s.adopt({ task: NEW })).ok).toBe(false);
    expect(creates(s.host)).toHaveLength(0);
    disarm();
    await s.adoptOk({ task: NEW }, { created: true });
    expect(creates(s.host)).toHaveLength(1);
  });

  test("a failure after the task exists: the retry adopts onto that task", async () => {
    const s = await adoptHost();
    // After the task exists, adopt reads the thread once, then `threads.update`
    // reads it again: fail that second read, so the update throws.
    let readsAfterCreate = 0;
    const stopFailing = failThreadRead(
      s.host,
      () => creates(s.host).length > 0 && ++readsAfterCreate === 2,
    );
    await expect(s.adopt({ task: NEW })).rejects.toThrow();
    expect(creates(s.host)).toHaveLength(1);
    stopFailing();
    await s.adoptOk({ task: NEW }, { task: "BBPLUGINS-3" });
    expect(creates(s.host)).toHaveLength(1);
  });

  test("two adopts of one thread at once run in turn: the second finds it crew", async () => {
    const s = await adoptHost();
    const [one, two] = await Promise.all([s.adopt({ task: NEW }), s.adopt({ task: NEW })]);
    expect(one).toMatchObject({ ok: true, task: "BBPLUGINS-3" });
    expect(reasons(two)).toEqual([CREW_PLUGINS]);
    expect(creates(s.host)).toHaveLength(1);
  });
});

describe("a new task reuses only the task its own failed attempt left", () => {
  test.each([
    ["another title", "Different work"],
    ["the same title", NEW.title],
  ])("after a finished adopt and a detach, %s gets its own task", async (_label, title) => {
    const s = await adoptHost();
    await s.adoptOk({ task: NEW }, { task: "BBPLUGINS-3", created: true });
    s.detachSide();
    await s.adoptOk(
      { role: "review", task: { ...NEW, title } },
      { task: "BBPLUGINS-4", created: true },
    );
    expect(creates(s.host)).toHaveLength(2);
  });

  test("a retry with an edited title gets a task with that title", async () => {
    const s = await adoptHost();
    await s.failAttach({ task: NEW });
    const second = await s.adoptOk(
      { task: { ...NEW, title: "Retitled before retry" } },
      { created: true },
    );
    expect(s.host.tasks.tasks.find((t) => t.key === (second.ok ? second.task : ""))?.title).toBe(
      "Retitled before retry",
    );
  });

  test("a failed attempt's task the Captain has since dispatched is not reused", async () => {
    const s = await adoptHost();
    await s.failAttach({ task: NEW });
    expect((await s.cli(["dispatch", "BBPLUGINS-3", "--role", "Implement"])).exitCode).toBe(0);
    await s.adoptOk({ task: NEW }, { task: "BBPLUGINS-4", created: true });
  });

  test.each([1, 2, 3, 4, 5, 6])(
    "a thread read that fails at read %i: a retry ends adopted on one task",
    async (position) => {
      const s = await adoptHost();
      const stopFailing = failThreadRead(s.host, (reads) => reads === position);
      const first = await s.adopt({ task: NEW }).catch(() => null);
      stopFailing();
      // A read late enough fails after the adopt finished; the retry then finds it crew.
      if (first?.ok !== true) expect((await s.adopt({ task: NEW })).ok).toBe(true);
      expect(s.sideRole()).toMatchObject({ captainId: s.captainId });
      expect(creates(s.host)).toHaveLength(1);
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
    expect(sentTexts(s.host, "thr_side").filter((text) => text.includes("Final:"))).toEqual([
      expect.stringContaining("After retry."),
    ]);
  });

  test("New task under a second Captain leaves the first Captain's completed adoption on its own task", async () => {
    const s = await adoptHost();
    const otherId = await addOther(s.host);
    await s.adoptOk({ task: NEW }, { task: "BBPLUGINS-3" });
    s.detachSide();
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
      s.detachSide();
      s.host.tasks.taskThreads.length = 0;
    }
    await s.failAttach({ task: NEW });
    if (spec.landed) s.attachSide("BBPLUGINS-3");
    if (spec.errored) {
      s.host.updateThread("thr_side", { status: "error" });
      s.host.tasks.taskThreads[0]!.liveStatus = "failed";
    }
    if (spec.checkListOnce) s.host.tasks.calls.length = 0;

    await s.adoptOk(
      { task: { ...NEW, title: spec.title ?? NEW.title } },
      { task: "BBPLUGINS-3", created: false },
    );
    if (spec.checkListOnce) expect(taskCalls(s.host, "listTaskThreads")).toHaveLength(1);
    expect(creates(s.host)).toHaveLength(spec.checkListOnce ? 0 : 1);
    expect(s.host.tasks.taskThreads.map((row) => row.threadId)).toEqual(["thr_side"]);
    if (spec.checkTell) await s.expectContractTell("BBPLUGINS-3");
  });

  test("a check during an incomplete attach ignores a historical attachment", async () => {
    const s = await adoptHost();
    s.attachSide("BBPLUGINS-2");
    s.host.tasks.taskThreads[0]!.liveStatus = "completed";
    await s.failAttach();
    await s.expectPassClean();
    s.attachSide("BBPLUGINS-1");
    await s.adoptOk({ task: EXISTING });
    await s.expectContractTell("BBPLUGINS-1");
  });

  test("a pending attachment stays retryable after its task moves to another managed project", async () => {
    const s = await adoptHost();
    await newCaptain(s.host, ["--name", "Plugins", "--repo", "rampage"]);
    await s.failAttach();
    const task = s.host.tasks.tasks[0]!;
    s.attachSide("BBPLUGINS-1");
    Object.assign(task, { formerKeys: [task.key], key: "RAMPAGE-99" });
    await s.expectPassClean();
    expect(await s.blockers()).toEqual([]);
    await s.adoptOk({ task: { kind: "existing", key: task.key } });
    await s.expectContractTell(task.key);
  });

  test.each(["dialog", "CLI"])(
    "a landed attach can be retried through the %s after a check pass",
    async (entry) => {
      const s = await adoptHost();
      await s.failAttach();
      s.attachSide();
      await s.expectPassClean();
      if (entry === "dialog") {
        expect(await s.rpc("crewOf", { keys: ["thr_side"] })).toEqual({ thr_side: null });
        expect(await s.blockers()).toEqual([]);
        await s.adoptOk({ task: EXISTING });
      } else {
        await s.dispatchSideOk();
      }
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
      expect(s.host.threads.get("thr_side")).toMatchObject({ parentThreadId: s.captainId });
      expect(s.sideRole()).toBeNull();
      // The menu still offers it, and the dialog shows no blocker.
      expect(await s.blockers()).toEqual([]);
    }
    const retry = await s.adoptOk(
      { task: EXISTING },
      { task: "BBPLUGINS-1", ...(landed ? { created: false } : {}) },
    );
    if (landed) expect(retry.ok && retry.detail).toContain("contract on first tell");
    expect(s.host.tasks.taskThreads.map((row) => row.threadId)).toEqual(["thr_side"]);
    expect(s.sideRole()).toMatchObject({
      captainId: s.captainId,
      role: "implement",
      contractSent: false,
    });
    await s.expectSideInStatus();
  });
});

describe("moving crew between Captains and the adoption goal", () => {
  /** thr_side as live crew of Plugins on BBPLUGINS-1, with a second Captain, Other. */
  async function crewOfPlugins() {
    const s = await adoptHost();
    const otherId = await addOther(s.host);
    await s.adoptOk({ task: EXISTING });
    expect(s.host.threads.get("thr_side")?.parentThreadId ?? null).toBe(s.captainId);
    return Object.assign(s, { otherId });
  }

  test("adoptOptions names the current Captain and lets only another one take the thread", async () => {
    const s = await crewOfPlugins();
    const read = await s.options();
    expect(read.current).toEqual({ id: s.captainId, name: "Plugins" });
    const byCaptain = Object.fromEntries(read.captains.map((each) => [each.id, each.blockers]));
    expect(byCaptain[s.captainId]).toMatchObject([{ reason: CREW_PLUGINS }]);
    expect(byCaptain[s.otherId]).toEqual([]);
  });

  test("without moveFrom a move is still refused, by the menu and by dispatch --thread", async () => {
    const s = await crewOfPlugins();
    await s.expectReasons({ captainId: s.otherId, task: NEW }, [CREW_PLUGINS]);
    expect(creates(s.host)).toHaveLength(0);
    const other = await s.dispatchSide("BBPLUGINS-1", "Review", s.otherId);
    expect(other.exitCode).not.toBe(0);
    expect(other.stdout + other.stderr).toContain(
      "Adopt into Captain from the thread's menu moves it",
    );
  });

  test("moveFrom moves the thread in one step and tells the Captain it left once", async () => {
    const s = await crewOfPlugins();
    await s.adoptOk(
      { captainId: s.otherId, task: NEW, moveFrom: s.captainId },
      { task: "BBPLUGINS-3", created: true },
    );
    expect(s.host.threads.get("thr_side")?.parentThreadId).toBe(s.otherId);
    expect(s.sideRole()?.captainId).toBe(s.otherId);
    // It leaves its old task: only the new one holds it in Tasks.
    expect(
      s.host.tasks.taskThreads
        .filter((row) => row.threadId === "thr_side")
        .map((row) => s.host.tasks.tasks.find((task) => task.id === row.taskId)?.key),
    ).toEqual(["BBPLUGINS-3"]);
    expect(sentTexts(s.host, s.captainId)).toEqual([
      "[captain] The user moved thr_side from your crew to the Other Captain, onto BBPLUGINS-3, and detached it from BBPLUGINS-1. It is no longer your crew. If BBPLUGINS-1 still needs work, dispatch a new thread for it.",
    ]);
  });

  test("a move whose new attach fails finishes as a plain adopt into the new Captain", async () => {
    const s = await crewOfPlugins();
    await s.failAttach({ captainId: s.otherId, task: EXISTING, moveFrom: s.captainId });
    const read = await s.options();
    // Nothing strands it: the dialog offers the Captain it was moving to, with no blocker.
    expect(read.current).toEqual({ id: s.otherId, name: "Other" });
    expect(read.captains.find((each) => each.id === s.otherId)?.blockers).toEqual([]);
    await s.adoptOk({ captainId: s.otherId, task: EXISTING });
    expect(s.sideRole()?.captainId).toBe(s.otherId);
  });

  test("a Captain's child that is not its crew can be moved too", async () => {
    const s = await adoptHost();
    const otherId = await addOther(s.host);
    s.host.updateThread("thr_side", { parentThreadId: s.captainId });
    const read = await s.options();
    expect(read.current).toEqual({ id: s.captainId, name: "Plugins" });
    expect(read.captains.find((each) => each.id === otherId)?.blockers).toEqual([]);
    await s.adoptOk({ captainId: otherId, task: NEW, moveFrom: s.captainId }, { warnings: [] });
    expect(sentTexts(s.host, s.captainId)).toEqual([
      expect.stringMatching(
        /^\[captain\] The user moved thr_side, a thread under you that was not your crew, to the Other Captain, onto BBPLUGINS-\d+\. It is no longer under you\.$/u,
      ),
    ]);
  });

  test("a stale moveFrom is refused and nothing moves", async () => {
    const s = await crewOfPlugins();
    await s.expectReasons({ captainId: s.otherId, task: NEW, moveFrom: s.otherId }, [
      "thr_side is no longer crew of the Captain the dialog showed",
    ]);
    expect(creates(s.host)).toHaveLength(0);
  });

  test.each([
    [
      "a goal reaches the Captain that now has the thread",
      false,
      "  Finish the flicker fix and open a PR ",
      { warnings: [] },
    ],
    [
      "a goal that cannot be sent comes back as a warning; the adoption stands",
      true,
      "Ship it today",
      {
        task: "BBPLUGINS-1",
        warnings: [expect.stringContaining("your goal did not reach the Captain")],
      },
    ],
  ])("%s", async (_label, failSend, goal, expected) => {
    const s = await adoptHost();
    if (failSend) s.host.sendFails.add(s.captainId);
    await s.adoptOk({ task: EXISTING, goal }, expected);
    if (!failSend) {
      expect(sentTexts(s.host, s.captainId)).toEqual([
        '[captain] The user adopted thr_side onto BBPLUGINS-1 as Implement and asked: "Finish the flicker fix and open a PR". Turn that into its next step, and send it with `bb captain tell BBPLUGINS-1 --role Implement --message-file <path>`.',
      ]);
    }
  });

  test("dispatch --thread with an out-of-range --rung reports both the --thread blocker and valid rung range", async () => {
    const s = await adoptHost();
    const result = await s.dispatchSide("BBPLUGINS-1", "Implement", s.captainId, [
      "--rung",
      "99",
      "--json",
    ]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      blockers: [
        {
          reason:
            "--rung picks a new thread's model; a thread brought in with --thread keeps its own",
          fix: "drop --rung",
        },
        {
          reason: "Implement's ladder has 2 rungs, not 99",
          fix: "pass --rung 1 to 2, or add a rung in Captain settings",
        },
      ],
    });
  });
});
