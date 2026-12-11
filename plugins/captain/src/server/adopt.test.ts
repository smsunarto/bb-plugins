import { describe, expect, test } from "vitest";
import type { AdoptOptions, AdoptResult } from "../contract/rpc.ts";
import {
  captainSession,
  newCaptain,
  parseCliJson,
  type CaptainHost,
} from "../../test/test-host.ts";

/** A Captain over bb-plugins with one open and one done task, and a thread to adopt. */
async function adoptHost() {
  const session = await captainSession({
    tasks: [
      { key: "BBPLUGINS-1", title: "Render PR images" },
      { key: "BBPLUGINS-2", title: "Old work", status: "done" },
    ],
  });
  const { host, captainId, rpc, as: cli } = session;
  host.addThread({ id: "thr_side", status: "idle", title: "Fix the sidebar flicker" });
  const adopt = (input: Record<string, unknown>) =>
    rpc<AdoptResult>("adopt", { captainId, threadId: "thr_side", role: "implement", ...input });
  const options = (threadId = "thr_side") =>
    rpc<AdoptOptions>("adoptOptions", { threadId, open: 1 });
  const status = () => cli(["status", "--all"]);
  return { ...session, adopt, options, status, cli };
}

const NEW = { kind: "new", projectKey: "BBPLUGINS", title: "Fix the sidebar flicker" };
const EXISTING = { kind: "existing", key: "BBPLUGINS-1" };
const creates = (host: CaptainHost) =>
  host.tasks.calls.filter((call) => call.method === "createTask");
const attaches = (host: CaptainHost) =>
  host.tasks.calls.filter((call) => call.method === "taskThreadsAttach");
const reasons = (result: AdoptResult) => (result.ok ? [] : result.blockers.map((b) => b.reason));

/** Make the next call of one Tasks method fail, as a timeout or refusal would, until disarmed. */
function failTasksMethod(host: CaptainHost, method: string): () => void {
  const calls = host.tasks.calls;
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

describe("adoptOptions", () => {
  test("lists the live Captains, their open tasks and the dispatchable roles", async () => {
    const { options, captainId } = await adoptHost();
    const read = await options();
    expect(read.thread).toMatchObject({ id: "thr_side", title: "Fix the sidebar flicker" });
    expect(read.captains).toEqual([
      {
        id: captainId,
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
    const { host, captainId, options } = await adoptHost();
    host.addThread({ id: "thr_first", status: "idle", parentThreadId: captainId });
    host.attach(host.tasks.tasks[0]!.id, "thr_first", "Implement");
    expect((await options()).captains[0]?.tasks[0]?.held).toEqual(["implement"]);
  });

  test("a Captain's crew on a task is refused; a Captain's child on no task is not", async () => {
    const { host, captainId, adopt, options } = await adoptHost();
    host.updateThread("thr_side", { parentThreadId: captainId });
    expect((await options()).captains[0]?.blockers).toEqual([]);

    expect((await adopt({ task: EXISTING })).ok).toBe(true);
    expect((await options()).captains[0]?.blockers).toEqual([
      expect.objectContaining({ reason: "thr_side is already crew of the Plugins Captain" }),
    ]);
  });

  for (const preset of ["Implement", "Hotfix"]) {
    test(`a Captain's child live on a task with no role record is refused onto another task (${preset} preset)`, async () => {
      const { host, captainId, rpc, adopt, options } = await adoptHost();
      host.tasks.tasks[1]!.status = "todo";
      host.updateThread("thr_side", { parentThreadId: captainId });
      host.attach(host.tasks.tasks[0]!.id, "thr_side", preset);
      const crew = "thr_side is already crew of the Plugins Captain";
      expect(await rpc("crewOf", { keys: ["thr_side"] })).toEqual({ thr_side: captainId });
      expect((await options()).captains[0]?.blockers).toEqual([
        expect.objectContaining({ reason: crew }),
      ]);
      const result = await adopt({
        role: "review",
        task: { kind: "existing", key: "BBPLUGINS-2" },
      });
      expect(reasons(result)).toEqual([crew]);
      expect(host.tasks.taskThreads).toHaveLength(1);
      expect(host.server.store.crewRole("thr_side")).toBeNull();
    });
  }

  test("a fork's refusal names no placeholder task or role", async () => {
    const { host, options } = await adoptHost();
    host.addThread({ id: "thr_fork", originKind: "fork" });
    const [blocker] = (await options("thr_fork")).captains[0]?.blockers ?? [];
    expect(blocker?.reason).toContain("thr_fork is a fork");
    expect(blocker?.fix).not.toMatch(/<task>|Implement/u);
  });
});

describe("crewOf", () => {
  test("names the Captain each thread is crew of on a task, null otherwise", async () => {
    const { rpc, adopt, captainId } = await adoptHost();
    await adopt({ task: EXISTING });
    expect(await rpc("crewOf", { keys: ["thr_side", "thr_other", captainId] })).toEqual({
      thr_side: captainId,
      thr_other: null,
      [captainId]: null,
    });
  });
  test("a read at the parent-change event of dispatch --thread already names the Captain", async () => {
    const { host, captainId, rpc } = await adoptHost();
    // bb's only event for this adopt is the parent change, made before Tasks'
    // attach: emit it there and read as the menu's refetch would.
    const calls = host.tasks.calls;
    const push = calls.push.bind(calls);
    let read: Promise<unknown> = Promise.resolve();
    calls.push = (...entries) => {
      if (entries.some((entry) => entry.method === "taskThreadsAttach")) {
        read = host.harness.behavior
          .emitThreadEvent("experimental_thread.parentChanged", {
            thread: { ...(host.threads.get("thr_side") as object) },
          } as never)
          .then(() => rpc("crewOf", { keys: ["thr_side"] }));
      }
      return push(...entries);
    };
    const result = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--thread", "thr_side"],
      { threadId: captainId },
    );
    expect(result.exitCode).toBe(0);
    expect(await read).toEqual({ thr_side: captainId });
  });
});

describe("adopt", () => {
  test("adopts onto an existing task through the dispatch --thread path", async () => {
    const { host, captainId, adopt, status } = await adoptHost();

    const result = await adopt({ task: EXISTING });

    expect(result).toEqual({
      ok: true,
      task: "BBPLUGINS-1",
      created: false,
      detail: "contract on first tell",
      warnings: [],
    });
    // The same writes `bb captain dispatch --thread` makes.
    expect(host.harness.inspection.sdk.callsTo("threads.update")[0]?.[0]).toEqual({
      threadId: "thr_side",
      parentThreadId: captainId,
      parentNotifications: "stuck",
    });
    expect(attaches(host)[0]?.input).toEqual({
      taskId: host.tasks.tasks[0]?.id,
      threadId: "thr_side",
      presetName: "Implement",
    });
    expect(host.server.store.crewRole("thr_side")).toMatchObject({
      captainId,
      role: "implement",
      contractSent: false,
    });
    expect(creates(host)).toHaveLength(0);
    expect((await status()).stdout).toMatch(/BBPLUGINS-1\s+\S+\s+thr_side\s+Implement/u);
  });

  test("an active thread gets its contract at once, sent as the Captain", async () => {
    const { host, captainId, adopt } = await adoptHost();
    host.updateThread("thr_side", { status: "active" });
    expect(await adopt({ task: EXISTING })).toMatchObject({ ok: true, detail: "contract sent" });
    expect(host.sent.map((message) => [message.threadId, message.senderThreadId])).toEqual([
      ["thr_side", captainId],
    ]);
  });

  test("carries dispatch's warning for a thread outside full permission mode", async () => {
    const { host, adopt } = await adoptHost();
    host.permissionModes.set("thr_side", "auto");
    expect(await adopt({ task: EXISTING })).toMatchObject({
      ok: true,
      warnings: [
        "warning: thr_side runs in auto permission mode; Captain tells cannot approve escalations for it",
      ],
    });
  });

  test("creates a task from the thread's title, then adopts onto it", async () => {
    const { host, adopt } = await adoptHost();
    const result = await adopt({ role: "implement", task: NEW });
    expect(result).toMatchObject({ ok: true, task: "BBPLUGINS-3", created: true });
    expect(creates(host)[0]?.input).toMatchObject({
      title: "Fix the sidebar flicker",
      status: "todo",
    });
    expect(host.server.store.crewRole("thr_side")).toMatchObject({ role: "implement" });
  });

  test("a task another live thread holds in that role is refused with no CLI-only fix", async () => {
    const { host, captainId, adopt } = await adoptHost();
    host.addThread({ id: "thr_first", status: "idle", parentThreadId: captainId });
    host.attach(host.tasks.tasks[0]!.id, "thr_first", "Implement");
    const result = await adopt({ task: EXISTING });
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
    expect(host.threads.get("thr_side")?.parentThreadId ?? null).toBeNull();
  });

  test("refuses a Captain thread", async () => {
    const { captainId, adopt } = await adoptHost();
    expect(reasons(await adopt({ threadId: captainId, task: EXISTING }))).toEqual([
      `${captainId} is a Captain`,
    ]);
  });

  test("a task outside the Captain's repos is refused as dispatch refuses it", async () => {
    const { host, adopt } = await adoptHost();
    host.addTask("OTHER-1");
    expect(reasons(await adopt({ task: { kind: "existing", key: "OTHER-1" } }))).toEqual([
      expect.stringContaining("not in this Captain's repos"),
    ]);
  });
});

// Review findings 1 and 2 on 8f210e0, from its repro tests.
describe("adopts onto one task and role", () => {
  test("two threads at once: one is adopted, the other refused, as is a third later", async () => {
    const { host, adopt, status } = await adoptHost();
    host.addThread({ id: "thr_two", status: "idle", title: "Another" });
    host.addThread({ id: "thr_three", status: "idle", title: "A third" });
    const [one, two] = await Promise.all([
      adopt({ task: EXISTING }),
      adopt({ threadId: "thr_two", task: EXISTING }),
    ]);
    expect(one.ok).toBe(true);
    expect(reasons(two)).toEqual(["BBPLUGINS-1 already has a live Implement thread, thr_side"]);
    expect(reasons(await adopt({ threadId: "thr_three", task: EXISTING }))).toEqual([
      "BBPLUGINS-1 already has a live Implement thread, thr_side",
    ]);
    expect((await status()).stdout).not.toMatch(/thr_two|thr_three/u);
  });
});

describe("a refused or retried adopt with a new task makes no extra task", () => {
  test("a refused thread creates no task and changes nothing", async () => {
    const { host, adopt } = await adoptHost();
    host.addThread({ id: "thr_fork", originKind: "fork" });
    const result = await adopt({ threadId: "thr_fork", task: NEW });
    expect(reasons(result)).toEqual([expect.stringContaining("thr_fork is a fork")]);
    expect(creates(host)).toHaveLength(0);
    expect(host.harness.inspection.sdk.callsTo("threads.update")).toHaveLength(0);
  });

  test("a missing Tasks role preset still adopts from Captain role defaults", async () => {
    const { host, adopt } = await adoptHost();
    const review = host.tasks.presets.findIndex((preset) => preset.name === "Review");
    host.tasks.presets.splice(review, 1);
    expect(await adopt({ role: "review", task: NEW })).toMatchObject({ ok: true, created: true });
    expect(creates(host)).toHaveLength(1);
    expect(host.tasks.taskThreads).toContainEqual(
      expect.objectContaining({ threadId: "thr_side", presetName: "Review" }),
    );
  });

  test("a Tasks failure in dispatch's own reads refuses before the task exists", async () => {
    const { host, captainId, adopt } = await adoptHost();
    host.addThread({ id: "thr_existing", parentThreadId: captainId, status: "idle" });
    const disarm = failTasksMethod(host, "crewSnapshot");
    const first = await adopt({ task: NEW });
    expect(first.ok).toBe(false);
    expect(creates(host)).toHaveLength(0);
    disarm();
    expect(await adopt({ task: NEW })).toMatchObject({ ok: true, created: true });
    expect(creates(host)).toHaveLength(1);
  });

  test("a failure after the task exists: the retry adopts onto that task", async () => {
    const { host, adopt } = await adoptHost();
    // After the task exists, adopt reads the thread once, then `threads.update`
    // reads it again: fail that second read, so the update throws.
    const get = host.threads.get.bind(host.threads);
    let reads = 0;
    let failing = true;
    host.threads.get = (id: string) => {
      if (id === "thr_side" && failing && creates(host).length > 0 && ++reads === 2)
        return undefined;
      return get(id);
    };
    await expect(adopt({ task: NEW })).rejects.toThrow();
    expect(creates(host)).toHaveLength(1);
    failing = false;
    expect(await adopt({ task: NEW })).toMatchObject({ ok: true, task: "BBPLUGINS-3" });
    expect(creates(host)).toHaveLength(1);
  });

  test("two adopts of one thread at once run in turn: the second finds it crew", async () => {
    const { host, adopt } = await adoptHost();
    const [one, two] = await Promise.all([adopt({ task: NEW }), adopt({ task: NEW })]);
    expect(one).toMatchObject({ ok: true, task: "BBPLUGINS-3" });
    expect(reasons(two)).toEqual(["thr_side is already crew of the Plugins Captain"]);
    expect(creates(host)).toHaveLength(1);
  });
});

describe("a new task reuses only the task its own failed attempt left", () => {
  test("after a finished adopt and a detach, another title gets its own task", async () => {
    const { host, adopt } = await adoptHost();
    expect(await adopt({ task: NEW })).toMatchObject({ ok: true, created: true });
    host.updateThread("thr_side", { parentThreadId: null });
    const second = await adopt({ role: "review", task: { ...NEW, title: "Different work" } });
    expect(second).toMatchObject({ ok: true, task: "BBPLUGINS-4", created: true });
    expect(creates(host)).toHaveLength(2);
  });

  test("after a finished adopt and a detach, the same title gets its own task", async () => {
    const { host, adopt } = await adoptHost();
    expect(await adopt({ task: NEW })).toMatchObject({ ok: true, task: "BBPLUGINS-3" });
    host.updateThread("thr_side", { parentThreadId: null });
    expect(await adopt({ role: "review", task: NEW })).toMatchObject({
      ok: true,
      task: "BBPLUGINS-4",
      created: true,
    });
  });

  test("a retry with an edited title gets a task with that title", async () => {
    const { host, adopt } = await adoptHost();
    const disarm = failTasksMethod(host, "taskThreadsAttach");
    expect((await adopt({ task: NEW })).ok).toBe(false);
    disarm();
    const second = await adopt({ task: { ...NEW, title: "Retitled before retry" } });
    expect(second).toMatchObject({ ok: true, created: true });
    const made = host.tasks.tasks.find((task) => task.key === (second.ok ? second.task : ""));
    expect(made?.title).toBe("Retitled before retry");
  });

  test("a failed attempt's task the Captain has since dispatched is not reused", async () => {
    const { host, adopt, cli } = await adoptHost();
    const disarm = failTasksMethod(host, "taskThreadsAttach");
    expect((await adopt({ task: NEW })).ok).toBe(false);
    disarm();
    expect((await cli(["dispatch", "BBPLUGINS-3", "--role", "Implement"])).exitCode).toBe(0);
    expect(await adopt({ task: NEW })).toMatchObject({
      ok: true,
      task: "BBPLUGINS-4",
      created: true,
    });
  });

  for (const position of [1, 2, 3, 4, 5, 6]) {
    test(`a thread read that fails at read ${position}: a retry ends adopted on one task`, async () => {
      const { host, captainId, adopt } = await adoptHost();
      const get = host.threads.get.bind(host.threads);
      let reads = 0;
      let failing = true;
      host.threads.get = (id: string) => {
        if (id === "thr_side" && failing && ++reads === position) return undefined;
        return get(id);
      };
      const first = await adopt({ task: NEW }).catch(() => null);
      failing = false;
      // A read late enough fails after the adopt finished; the retry then finds it crew.
      if (first?.ok !== true) expect((await adopt({ task: NEW })).ok).toBe(true);
      expect(host.server.store.crewRole("thr_side")).toMatchObject({ captainId });
      expect(creates(host)).toHaveLength(1);
      expect(host.tasks.taskThreads).toHaveLength(1);
    });
  }
});

describe("a half-finished adopt can be finished from the dialog", () => {
  test("tell and dispatch cannot backfill a role while adoption is pending", async () => {
    for (const command of [
      ["tell", "BBPLUGINS-1", "--message", "Before retry."],
      ["dispatch", "BBPLUGINS-1", "--role", "Implement"],
    ]) {
      const { host, adopt, cli } = await adoptHost();
      const disarm = failTasksMethod(host, "taskThreadsAttach");
      expect((await adopt({ task: EXISTING })).ok).toBe(false);
      disarm();
      host.attach(host.tasks.tasks[0]!.id, "thr_side", "Implement");

      expect((await cli(command)).exitCode).toBe(0);
      expect(
        (await cli(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--thread", "thr_side"]))
          .exitCode,
      ).toBe(0);
      expect((await cli(["tell", "BBPLUGINS-1", "--message", "After retry."])).exitCode).toBe(0);
      expect(
        host.sent
          .filter(({ threadId, text }) => threadId === "thr_side" && text.includes("Final:"))
          .map(({ text }) => text),
      ).toEqual([expect.stringContaining("After retry.")]);
    }
  });

  test("New task under a second Captain leaves the first Captain's completed adoption on its own task", async () => {
    const { host, adopt } = await adoptHost();
    const otherId = await newCaptain(host, ["--name", "Other", "--repo", "bb-plugins"]);
    expect(await adopt({ task: NEW })).toMatchObject({ ok: true, task: "BBPLUGINS-3" });
    host.updateThread("thr_side", { parentThreadId: null });

    expect(await adopt({ captainId: otherId, task: NEW })).toMatchObject({
      ok: true,
      task: "BBPLUGINS-4",
      created: true,
    });
    expect(host.tasks.taskThreads.map(({ taskId }) => taskId)).toEqual(
      host.tasks.tasks.slice(2).map(({ id }) => id),
    );
  });

  test("retry after an errored landed attachment and edited title uses the first task", async () => {
    const { host, adopt } = await adoptHost();
    const disarm = failTasksMethod(host, "taskThreadsAttach");
    expect((await adopt({ task: NEW })).ok).toBe(false);
    disarm();
    host.attach(host.tasks.tasks[2]!.id, "thr_side", "Implement");
    host.updateThread("thr_side", { status: "error" });
    host.tasks.taskThreads[0]!.liveStatus = "failed";

    expect(await adopt({ task: { ...NEW, title: "Edited after the attach" } })).toMatchObject({
      ok: true,
      task: "BBPLUGINS-3",
      created: false,
    });
    expect(creates(host)).toHaveLength(1);
    expect(host.tasks.taskThreads).toHaveLength(1);
  });

  test("a check during an incomplete attach ignores a historical attachment", async () => {
    const { host, adopt, cli } = await adoptHost();
    host.attach(host.tasks.tasks[1]!.id, "thr_side", "Implement");
    host.tasks.taskThreads[0]!.liveStatus = "completed";
    const disarm = failTasksMethod(host, "taskThreadsAttach");
    expect((await adopt({ task: EXISTING })).ok).toBe(false);
    disarm();

    expect((await host.server.check.pass()).skipped).toEqual([]);
    host.attach(host.tasks.tasks[0]!.id, "thr_side", "Implement");
    expect(await adopt({ task: EXISTING })).toMatchObject({ ok: true });
    expect((await cli(["tell", "BBPLUGINS-1", "--message", "Continue."])).exitCode).toBe(0);
    expect(host.sent.at(-1)?.text).toMatch(/Final:[\s\S]*Continue\./u);
  });

  test("a pending attachment stays retryable after its task moves to another managed project", async () => {
    const { host, adopt, options, cli } = await adoptHost();
    await newCaptain(host, ["--name", "Plugins", "--repo", "rampage"]);
    const disarm = failTasksMethod(host, "taskThreadsAttach");
    expect((await adopt({ task: EXISTING })).ok).toBe(false);
    disarm();
    const task = host.tasks.tasks[0]!;
    host.attach(task.id, "thr_side", "Implement");
    task.formerKeys = [task.key];
    task.key = "RAMPAGE-99";

    expect((await host.server.check.pass()).skipped).toEqual([]);
    expect((await options()).captains[0]?.blockers).toEqual([]);
    expect(await adopt({ task: { kind: "existing", key: task.key } })).toMatchObject({ ok: true });
    expect((await cli(["tell", task.key, "--message", "Continue."])).exitCode).toBe(0);
    expect(host.sent.at(-1)?.text).toMatch(/Final:[\s\S]*Continue\./u);
  });

  test("retry before an attachment lands reads the candidate task's threads once", async () => {
    const { host, adopt } = await adoptHost();
    const disarm = failTasksMethod(host, "taskThreadsAttach");
    expect((await adopt({ task: NEW })).ok).toBe(false);
    disarm();
    host.tasks.calls.length = 0;

    expect(await adopt({ task: NEW })).toMatchObject({
      ok: true,
      task: "BBPLUGINS-3",
      created: false,
    });
    expect(host.tasks.calls.filter(({ method }) => method === "listTaskThreads")).toHaveLength(1);
  });

  test.each(["dialog", "CLI"])(
    "a landed attach can be retried through the %s after a check pass",
    async (entry) => {
      const { host, captainId, adopt, cli, options, rpc } = await adoptHost();
      const disarm = failTasksMethod(host, "taskThreadsAttach");
      expect((await adopt({ task: EXISTING })).ok).toBe(false);
      disarm();
      host.attach(host.tasks.tasks[0]!.id, "thr_side", "Implement");

      expect((await host.server.check.pass()).skipped).toEqual([]);

      if (entry === "dialog") {
        expect(await rpc("crewOf", { keys: ["thr_side"] })).toEqual({ thr_side: null });
        expect((await options()).captains[0]?.blockers).toEqual([]);
        expect(await adopt({ task: EXISTING })).toMatchObject({ ok: true });
      } else {
        expect(
          (await cli(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--thread", "thr_side"]))
            .exitCode,
        ).toBe(0);
      }
      expect(host.tasks.taskThreads).toHaveLength(1);
      expect((await cli(["tell", "BBPLUGINS-1", "--message", "Continue."])).exitCode).toBe(0);
      expect((await cli(["tell", "BBPLUGINS-1", "--message", "Send an update."])).exitCode).toBe(0);
      expect(host.sent.filter((message) => message.threadId === "thr_side")).toEqual([
        expect.objectContaining({
          text: expect.stringMatching(/Final:[\s\S]*Continue\./u),
          senderThreadId: captainId,
        }),
        expect.objectContaining({ text: "Send an update.", senderThreadId: captainId }),
      ]);
    },
  );

  test.each(["edited title", "old Captain role"])(
    "a landed new-task attach can be retried with an %s",
    async (scenario) => {
      const { host, adopt, cli } = await adoptHost();
      if (scenario === "old Captain role") {
        const oldCaptainId = await newCaptain(host, ["--name", "Previous", "--repo", "bb-plugins"]);
        const oldAdoption = await host.harness.behavior.runCli(
          ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--thread", "thr_side"],
          { threadId: oldCaptainId },
        );
        expect(oldAdoption.exitCode).toBe(0);
        host.updateThread("thr_side", { parentThreadId: null });
        host.tasks.taskThreads.length = 0;
      }
      const disarm = failTasksMethod(host, "taskThreadsAttach");
      expect((await adopt({ task: NEW })).ok).toBe(false);
      disarm();
      host.attach(
        host.tasks.tasks.find((task) => task.key === "BBPLUGINS-3")!.id,
        "thr_side",
        "Implement",
      );

      const title = scenario === "edited title" ? "Another title" : NEW.title;
      expect(await adopt({ task: { ...NEW, title } })).toMatchObject({
        ok: true,
        task: "BBPLUGINS-3",
        created: false,
      });
      expect(creates(host)).toHaveLength(1);
      expect(host.tasks.taskThreads).toHaveLength(1);
      expect((await cli(["tell", "BBPLUGINS-3", "--message", "Continue."])).exitCode).toBe(0);
      expect(host.sent.at(-1)?.text).toMatch(/Final:[\s\S]*Continue\./u);
    },
  );

  test("attach fails after the parent is set; Adopt again converges", async () => {
    const { host, captainId, adopt, options, status } = await adoptHost();
    const disarm = failTasksMethod(host, "taskThreadsAttach");
    const first = await adopt({ task: EXISTING });
    expect(first).toMatchObject({
      ok: false,
      blockers: [{ fix: "press Adopt again; it continues where this one stopped" }],
    });
    expect(host.threads.get("thr_side")).toMatchObject({ parentThreadId: captainId });
    expect(host.server.store.crewRole("thr_side")).toBeNull();
    // The menu still offers it, and the dialog shows no blocker.
    expect((await options()).captains[0]?.blockers).toEqual([]);

    disarm();
    expect(await adopt({ task: EXISTING })).toMatchObject({ ok: true, task: "BBPLUGINS-1" });
    expect(host.tasks.taskThreads.map((row) => row.threadId)).toEqual(["thr_side"]);
    expect(host.server.store.crewRole("thr_side")).toMatchObject({ captainId, role: "implement" });
    expect((await status()).stdout).toMatch(/BBPLUGINS-1\s+\S+\s+thr_side\s+Implement/u);
  });

  test("with a new task: the retry attaches to the task the first attempt made", async () => {
    const { host, adopt } = await adoptHost();
    const disarm = failTasksMethod(host, "taskThreadsAttach");
    expect((await adopt({ task: NEW })).ok).toBe(false);
    disarm();
    expect(await adopt({ task: NEW })).toMatchObject({ ok: true, task: "BBPLUGINS-3" });
    expect(creates(host)).toHaveLength(1);
    expect(host.tasks.taskThreads.map((row) => row.threadId)).toEqual(["thr_side"]);
  });

  test("an attach that landed but reported failure: Adopt again records the role", async () => {
    const { host, captainId, adopt, cli } = await adoptHost();
    const disarm = failTasksMethod(host, "taskThreadsAttach");
    expect((await adopt({ task: EXISTING })).ok).toBe(false);
    disarm();
    // Tasks did attach it: a timeout after the work was done.
    host.attach(host.tasks.tasks[0]!.id, "thr_side", "Implement");
    const retry = await adopt({ task: EXISTING });
    expect(retry).toMatchObject({ ok: true, task: "BBPLUGINS-1", created: false });
    expect(retry.ok && retry.detail).toContain("contract on first tell");
    expect(host.server.store.crewRole("thr_side")).toMatchObject({
      captainId,
      role: "implement",
      contractSent: false,
    });
    expect(host.tasks.taskThreads).toHaveLength(1);
    expect((await cli(["status", "--all"])).stdout).toMatch(
      /BBPLUGINS-1\s+\S+\s+thr_side\s+Implement/u,
    );
  });

  test("an attach to a new task that landed but reported failure: Adopt again resumes that task", async () => {
    const { host, adopt } = await adoptHost();
    const disarm = failTasksMethod(host, "taskThreadsAttach");
    expect((await adopt({ task: NEW })).ok).toBe(false);
    disarm();
    host.attach(
      host.tasks.tasks.find((task) => task.key === "BBPLUGINS-3")!.id,
      "thr_side",
      "Implement",
    );
    expect(await adopt({ task: NEW })).toMatchObject({
      ok: true,
      task: "BBPLUGINS-3",
      created: false,
    });
    expect(creates(host)).toHaveLength(1);
    expect(host.tasks.taskThreads).toHaveLength(1);
  });
});

describe("moving crew between Captains and the adoption goal", () => {
  /** thr_side as live crew of Plugins on BBPLUGINS-1, with a second Captain, Other. */
  async function crewOfPlugins() {
    const setup = await adoptHost();
    const { host, captainId, adopt } = setup;
    const otherId = await newCaptain(host, ["--name", "Other", "--repo", "bb-plugins"]);
    expect(await adopt({ task: EXISTING })).toMatchObject({ ok: true });
    expect(host.threads.get("thr_side")?.parentThreadId ?? null).toBe(captainId);
    return { ...setup, otherId };
  }

  test("adoptOptions names the current Captain and lets only another one take the thread", async () => {
    const { options, captainId, otherId } = await crewOfPlugins();
    const read = await options();
    expect(read.current).toEqual({ id: captainId, name: "Plugins" });
    const blockers = Object.fromEntries(read.captains.map((each) => [each.id, each.blockers]));
    expect(blockers[captainId]).toEqual([
      expect.objectContaining({ reason: "thr_side is already crew of the Plugins Captain" }),
    ]);
    expect(blockers[otherId]).toEqual([]);
  });

  test("without moveFrom a move is still refused, by the menu and by dispatch --thread", async () => {
    const { adopt, otherId, host } = await crewOfPlugins();
    expect(reasons(await adopt({ captainId: otherId, task: NEW }))).toEqual([
      "thr_side is already crew of the Plugins Captain",
    ]);
    expect(creates(host)).toHaveLength(0);
    const other = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Review", "--thread", "thr_side"],
      { threadId: otherId },
    );
    expect(other.exitCode).not.toBe(0);
    expect(other.stdout + other.stderr).toContain(
      "Adopt into Captain from the thread's menu moves it",
    );
  });

  test("moveFrom moves the thread in one step and tells the Captain it left once", async () => {
    const { host, adopt, captainId, otherId } = await crewOfPlugins();
    const result = await adopt({ captainId: otherId, task: NEW, moveFrom: captainId });
    expect(result).toMatchObject({ ok: true, task: "BBPLUGINS-3", created: true });
    expect(host.threads.get("thr_side")?.parentThreadId).toBe(otherId);
    expect(host.server.store.crewRole("thr_side")?.captainId).toBe(otherId);
    // It leaves its old task: only the new one holds it in Tasks.
    expect(
      host.tasks.taskThreads
        .filter((row) => row.threadId === "thr_side")
        .map((row) => host.tasks.tasks.find((task) => task.id === row.taskId)?.key),
    ).toEqual(["BBPLUGINS-3"]);
    const told = host.sent.filter(({ threadId }) => threadId === captainId);
    expect(told.map(({ text }) => text)).toEqual([
      "[captain] The user moved thr_side from your crew to the Other Captain, onto BBPLUGINS-3, and detached it from BBPLUGINS-1. It is no longer your crew. If BBPLUGINS-1 still needs work, dispatch a new thread for it.",
    ]);
  });

  test("a move whose new attach fails finishes as a plain adopt into the new Captain", async () => {
    const { host, adopt, options, captainId, otherId } = await crewOfPlugins();
    const disarm = failTasksMethod(host, "taskThreadsAttach");
    expect((await adopt({ captainId: otherId, task: EXISTING, moveFrom: captainId })).ok).toBe(
      false,
    );
    disarm();
    const read = await options();
    // Nothing strands it: the dialog offers the Captain it was moving to, with no blocker.
    expect(read.current).toEqual({ id: otherId, name: "Other" });
    expect(read.captains.find((each) => each.id === otherId)?.blockers).toEqual([]);
    expect(await adopt({ captainId: otherId, task: EXISTING })).toMatchObject({ ok: true });
    expect(host.server.store.crewRole("thr_side")?.captainId).toBe(otherId);
  });

  test("a Captain's child that is not its crew can be moved too", async () => {
    const { host, captainId, adopt, options } = await adoptHost();
    const otherId = await newCaptain(host, ["--name", "Other", "--repo", "bb-plugins"]);
    host.updateThread("thr_side", { parentThreadId: captainId });
    const read = await options();
    expect(read.current).toEqual({ id: captainId, name: "Plugins" });
    expect(read.captains.find((each) => each.id === otherId)?.blockers).toEqual([]);
    expect(await adopt({ captainId: otherId, task: NEW, moveFrom: captainId })).toMatchObject({
      ok: true,
      warnings: [],
    });
    expect(
      host.sent.filter(({ threadId }) => threadId === captainId).map(({ text }) => text),
    ).toEqual([
      expect.stringMatching(
        /^\[captain\] The user moved thr_side, a thread under you that was not your crew, to the Other Captain, onto BBPLUGINS-\d+\. It is no longer under you\.$/u,
      ),
    ]);
  });

  test("a stale moveFrom is refused and nothing moves", async () => {
    const { host, adopt, otherId } = await crewOfPlugins();
    const result = await adopt({ captainId: otherId, task: NEW, moveFrom: otherId });
    expect(reasons(result)).toEqual([
      "thr_side is no longer crew of the Captain the dialog showed",
    ]);
    expect(creates(host)).toHaveLength(0);
  });

  test("a goal reaches the Captain that now has the thread", async () => {
    const { host, adopt, captainId } = await adoptHost();
    const result = await adopt({ task: EXISTING, goal: "  Finish the flicker fix and open a PR " });
    expect(result).toMatchObject({ ok: true, warnings: [] });
    expect(
      host.sent.filter(({ threadId }) => threadId === captainId).map(({ text }) => text),
    ).toEqual([
      '[captain] The user adopted thr_side onto BBPLUGINS-1 as Implement and asked: "Finish the flicker fix and open a PR". Turn that into its next step, and send it with `bb captain tell BBPLUGINS-1 --role Implement --message-file <path>`.',
    ]);
  });

  test("a goal that cannot be sent comes back as a warning; the adoption stands", async () => {
    const { host, adopt, captainId } = await adoptHost();
    host.sendFails.add(captainId);
    const result = await adopt({ task: EXISTING, goal: "Ship it today" });
    expect(result).toMatchObject({ ok: true, task: "BBPLUGINS-1" });
    expect(result.ok ? result.warnings : []).toEqual([
      expect.stringContaining("your goal did not reach the Captain"),
    ]);
  });

  test("dispatch --thread with an out-of-range --rung reports both the --thread blocker and valid rung range", async () => {
    const { cli } = await adoptHost();
    const res = await cli([
      "dispatch",
      "BBPLUGINS-1",
      "--role",
      "Implement",
      "--thread",
      "thr_side",
      "--rung",
      "99",
      "--json",
    ]);
    expect(res.exitCode).toBe(1);
    const body = parseCliJson(res.stdout);
    expect(body.ok).toBe(false);
    expect(body.blockers).toEqual([
      {
        reason:
          "--rung picks a new thread's model; a thread brought in with --thread keeps its own",
        fix: "drop --rung",
      },
      {
        reason: "Implement's ladder has 2 rungs, not 99",
        fix: "pass --rung 1 to 2, or add a rung in Captain settings",
      },
    ]);
  });
});
