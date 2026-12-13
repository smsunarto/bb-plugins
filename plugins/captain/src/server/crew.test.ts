import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { isShipApproval } from "../contract/ship.ts";
import { activeTasksTag, asksTag } from "../contract/rpc.ts";
import {
  captainSession,
  crewSpawns,
  lastCrew,
  newCaptain,
  parseCliJson as json,
  pendingInteraction,
  SERVER_HOST,
  writeDrive,
  type FakeOptions,
} from "../../test/test-host.ts";

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const HEAD_C = "c".repeat(40);
const HEAD_D = "d".repeat(40);

const expectOk = <T extends { exitCode: number }>(res: T): T => (expect(res.exitCode).toBe(0), res);

function expectRefused<T extends { exitCode: number; stderr: string }>(
  result: T,
  ...snippets: string[]
): T {
  expect(result.exitCode).toBe(1);
  for (const snippet of snippets) expect(result.stderr).toContain(snippet);
  return result;
}

const askArgs = (
  text: string,
  o: {
    kind?: string;
    task?: string;
    options?: string[];
    detail?: string;
    detailFile?: string;
  } = {},
) => [
  "ask",
  text,
  ...(o.kind ? ["--kind", o.kind] : []),
  ...(o.task ? ["--task", o.task] : []),
  ...(o.options ?? []).flatMap((opt) => ["--option", opt]),
  ...(o.detail !== undefined ? ["--detail", o.detail] : []),
  ...(o.detailFile !== undefined ? ["--detail-file", o.detailFile] : []),
];

const dispatchArgs = (keys: string | string[], role: string, ...extra: string[]) => [
  "dispatch",
  ...(Array.isArray(keys) ? keys : [keys]),
  "--role",
  role,
  ...extra,
];

const cacheAskArgs = (...options: string[]) =>
  askArgs("Pick the cache backend", {
    task: "BBPLUGINS-1",
    options,
    detail: "Builds re-download deps.",
  });

const seatAskArgs = (text = "Pick an account", ...options: string[]) =>
  askArgs(text, {
    task: "BBPLUGINS-1",
    options: options.length === 0 ? ["A", "B"] : options,
    detail: "Seats.",
  });

function crewStoreHelpers(session: Awaited<ReturnType<typeof captainSession>>) {
  const { host, captainId, dispatch } = session;
  const store = host.server.store;
  return {
    store,
    ask: (id: string) => store.ask(id),
    expectAskState: (id: string, expected: Record<string, unknown>) =>
      expect(store.ask(id)).toMatchObject(expected),
    openStoredAsk: (overrides: Partial<Parameters<typeof store.openAsk>[0]> = {}) =>
      store.openAsk({
        captainId,
        taskKey: "BBPLUGINS-1",
        kind: "ship",
        text: "Ship BBPLUGINS-1: Render PR images",
        detail: "",
        options: ["Ship", "Hold"],
        askedAt: 1_000,
        ...overrides,
      }),
    async idleCrew(key = "BBPLUGINS-1", role = "Implement") {
      const id = await dispatch(key, role);
      host.updateThread(id, { status: "idle" });
      return id;
    },
    taskVerdicts: (index = 0) =>
      store.verdictsOf([host.tasks.tasks[index]!.id]).get(host.tasks.tasks[index]!.id),
    notifyPushes: () => host.pushes.filter((push) => push.method === "notifications.send"),
    taskCalls: (method: string) => host.tasks.calls.filter((call) => call.method === method),
    captainAsks: () => store.asksOf(captainId),
    sentTexts: (threadId: string) =>
      host.sent.filter((m) => m.threadId === threadId).map((m) => m.text),
  };
}

/** A Captain over bb-plugins (Tasks key BBPLUGINS) with two tasks, and its presets created by `new`. */
async function crewHost(options: FakeOptions = {}) {
  const session = await captainSession({
    ...options,
    tasks: [
      { key: "BBPLUGINS-1", title: "Render PR images" },
      { key: "BBPLUGINS-2", title: "Fix the sidebar" },
    ],
  });
  const { host, captainId, run, as, asJson } = session;
  writeDrive(host, captainId, "repos/BBPLUGINS.md", "Repo: get-bb/bb-plugins\n");
  for (const [index, number] of [42, 43].entries()) {
    const task = host.tasks.tasks[index]!;
    host.tasks.pullRequests.set(task.id, [
      {
        url: `https://github.com/get-bb/bb-plugins/pull/${number}`,
        number,
        title: task.title,
        state: "open",
        threadIds: [],
      },
    ]);
  }
  host.pushes.length = 0;
  const asOk = async (argv: string[]) => expectOk(await as(argv));
  const review = (key: string, value: string, ...extra: string[]) =>
    as(["verdict", key, "review", value, ...extra]);
  const jsonExit = async (argv: string[], code: number) => {
    const { result, json: body } = await asJson(argv);
    expect(result.exitCode).toBe(code);
    return body;
  };
  return Object.assign(session, crewStoreHelpers(session), {
    asOk,
    review,
    dispatchArgs,
    asFail: async (argv: string[], ...snippets: string[]) =>
      expectRefused(await as(argv), ...snippets),
    jsonOk: (argv: string[]) => jsonExit(argv, 0),
    jsonFail: (argv: string[]) => jsonExit(argv, 1),
    reviewShip: (key: string, head: string, ...extra: string[]) =>
      review(key, "passed", "--head", head, "--ship", ...extra),
    reviewShipAsk: async (key: string, head: string) =>
      (await jsonExit(["verdict", key, "review", "passed", "--head", head, "--ship"], 0))
        .results[1],
    dispatchCmd: (keys: string | string[], role: string, ...extra: string[]) =>
      as(dispatchArgs(keys, role, ...extra)),
    resolveAsk: (id: string, answer: string, extra: string[] = [], threadId?: string) =>
      run(["ask", "resolve", id, "--answer", answer, ...extra], threadId),
    tell: (targets: string[], message: string, ...extra: string[]) =>
      as(["tell", ...targets, ...extra, "--message", message]),
    tellRule: (message: string) => as(["tell", "--all", "--rule", "--message", message]),
    statusJson: async (extra: string[] = []) =>
      JSON.parse((await asOk(["status", ...extra, "--json"])).stdout) as {
        cursor: string;
        counts: Record<string, number>;
        rows: { id: string; state: string; thread: string | null; head: string | null }[];
      },
  });
}

describe("bb captain dispatch", () => {
  test("spawns directly with the Captain as parent, stuck, the rung's execution, report contract and role contract", async () => {
    const s = await crewHost();
    const result = await s.asOk(["dispatch", "bbplugins-1", "--role", "Implement"]);

    const [key, threadId, role, state] = result.stdout.trim().split(/\s{2,}/u);
    expect([key, role, state]).toEqual(["BBPLUGINS-1", "Implement", "started"]);
    expect(s.taskCalls("delegate")).toEqual([]);
    expect(crewSpawns(s.host)).toMatchObject([
      {
        projectId: "proj_plugins",
        environment: {
          type: "host",
          hostId: SERVER_HOST,
          workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
        },
        parentThreadId: s.captainId,
        senderThreadId: s.captainId,
        parentNotifications: "stuck",
        providerId: "claude-code",
        model: "claude-opus-5-5",
        reasoningLevel: "high",
        permissionMode: "full",
        title: "BBPLUGINS-1 · Render PR images",
        prompt: expect.stringMatching(/bb captain report[\s\S]*# Role: Implement/u),
        origin: "plugin",
        originPluginId: "captain",
      },
    ]);
    expect(s.taskCalls("taskThreadsAttach")[0]?.input).toEqual({
      taskId: s.host.tasks.tasks[0]?.id,
      threadId,
      presetName: "Captain Implement · 1",
    });
    expect(s.host.tasks.tasks[0]?.status).toBe("in_progress");
    expect(s.store.crewRole(threadId ?? "")).toEqual({
      threadId,
      captainId: s.captainId,
      role: "implement",
      reportDueSince: s.host.now(),
      contractSent: true,
      rung: 1,
      baseBranch: null,
      attachedAt: s.host.now(),
    });
    expect(s.host.pushes).toEqual([
      { method: "threadNotifications.set", input: { threadId, level: "input-only" } },
    ]);
  });

  test("a spawn refusal is not retried", async () => {
    const s = await crewHost();
    s.host.spawn.mode = "refuse";
    const body = await s.jsonFail(["dispatch", "BBPLUGINS-1", "--role", "Implement"]);
    expect(body.results[0]).toMatchObject({ state: "failed" });
    expect(crewSpawns(s.host)).toHaveLength(1);
  });

  test("crew stay agent-facing: neither dispatch nor a reload marks them for GenUI", async () => {
    const s = await crewHost();
    const crewId = await s.dispatch("BBPLUGINS-1", "Implement");

    await s.host.reload();

    expect(s.host.metadata.has(`${crewId} genui`)).toBe(false);
    expect(s.host.metadata.has(`${s.captainId} genui`)).toBe(true);
    const marked = s.host
      .sdkCalls<{ threadId: string }>("threads.updatePluginMetadata")
      .map((args) => args.threadId);
    expect(marked).not.toContain(crewId);
  });

  test("checks every task before spawning: one bad key starts nothing", async () => {
    const s = await crewHost({
      tasksProjects: [{ id: "tp_ramp", name: "Rampage", prefix: "RAMP", linkedBbProjectId: null }],
    });
    s.host.addTask("RAMP-3");

    const body = await s.jsonFail(
      s.dispatchArgs(["BBPLUGINS-1", "BBPLUGINS-9", "RAMP-3"], "Implement"),
    );

    expect(body.blockers).toEqual([
      { reason: "no task BBPLUGINS-9", fix: "bb tasks list" },
      {
        reason: "RAMP-3 is not in this Captain's repos (BBPLUGINS)",
        fix: "bb captain repo add <project> --tasks RAMP",
      },
    ]);
    expect(crewSpawns(s.host)).toHaveLength(0);
  });

  test("refuses Implement and Review in one call, and roles that are not dispatched", async () => {
    const s = await crewHost();
    expectRefused(
      await s.dispatchCmd("BBPLUGINS-1", "Implement,Review"),
      "dispatch --role Implement first, then --role Review",
    );
    expectRefused(
      await s.dispatchCmd("BBPLUGINS-1", "Ship"),
      "Ship is not started through dispatch",
    );
    expect(crewSpawns(s.host)).toHaveLength(0);
  });

  test("Review starts from its Implement thread's worktree branch; --base-branch overrides it", async () => {
    const s = await crewHost();
    const implementer = await s.dispatch("BBPLUGINS-1", "Implement");
    const branch = s.host.threads.get(implementer)?.environmentBranchName;

    expectOk(await s.dispatchCmd("BBPLUGINS-1", "Review"));
    expectOk(await s.dispatchCmd("BBPLUGINS-2", "Review", "--base-branch", "scott/sidebar"));
    expect(branch).toMatch(/^crew\//u);
    const worktreeEnv = (name: string | null | undefined) => ({
      type: "host",
      hostId: SERVER_HOST,
      workspace: { type: "managed-worktree", baseBranch: { kind: "named", name } },
    });
    expect(crewSpawns(s.host).slice(1)).toMatchObject([
      { environment: worktreeEnv(branch), prompt: expect.stringContaining("# Role: Review") },
      { environment: worktreeEnv("scott/sidebar") },
    ]);
  });

  test("refuses Review with no Implement thread, or one in a shared checkout, naming --base-branch", async () => {
    const s = await crewHost();
    s.host.addThread({
      id: "thr_shared",
      parentThreadId: s.captainId,
      environmentIsWorktree: false,
      environmentBranchName: "gitbutler/workspace",
    });
    s.host.attach(s.host.tasks.tasks[1]?.id ?? "", "thr_shared", "Implement");

    const body = await s.jsonFail(s.dispatchArgs(["BBPLUGINS-1", "BBPLUGINS-2"], "Review"));
    const baseFix = (key: string) =>
      `bb captain dispatch ${key} --role Review --base-branch <task branch>`;

    expect(body.results).toMatchObject([
      {
        id: "BBPLUGINS-1",
        state: "refused",
        blockers: [
          {
            reason: "BBPLUGINS-1 has no live Implement thread",
            fix: `bb captain dispatch BBPLUGINS-1 --role Implement first, or ${baseFix("BBPLUGINS-1")}`,
          },
        ],
      },
      {
        id: "BBPLUGINS-2",
        state: "refused",
        blockers: [
          {
            reason:
              "BBPLUGINS-2's Implement thread thr_shared runs in a shared checkout (gitbutler/workspace), not on its own branch",
            fix: baseFix("BBPLUGINS-2"),
          },
        ],
      },
    ]);
    expect(crewSpawns(s.host)).toHaveLength(0);
  });

  test("a rerun reports the live thread as exists; --again starts another", async () => {
    const s = await crewHost();
    const first = await s.dispatch("BBPLUGINS-1", "Implement");

    const again = await s.jsonOk(["dispatch", "BBPLUGINS-1", "--role", "implement"]);
    const forced = await s.jsonOk(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--again"]);

    expect(again.results[0]).toMatchObject({ state: "exists", thread: first });
    expect(forced.results[0]).toMatchObject({ state: "started" });
    expect(crewSpawns(s.host)).toHaveLength(2);
  });

  test("two dispatches of one task at once start one thread", async () => {
    const s = await crewHost();
    const results = await Promise.all([
      s.dispatchCmd("BBPLUGINS-1", "Implement", "--json"),
      s.dispatchCmd("BBPLUGINS-1", "Implement", "--json"),
    ]);
    expect(results.map((r) => json(r.stdout).results[0]?.["state"]).sort()).toEqual([
      "exists",
      "started",
    ]);
    expect(crewSpawns(s.host)).toHaveLength(1);
  });

  test("on a deadline it finds the thread Tasks attached, and records it", async () => {
    const s = await crewHost({ tasksDeadlineMs: 50 });
    s.host.tasks.attachMode = "hang";

    const result = await s.dispatchCmd("BBPLUGINS-1", "Implement", "--json");
    const spawned = lastCrew(s.host);
    expect(result.exitCode).toBe(0);
    expect(json(result.stdout).results[0]).toMatchObject({ state: "started", thread: spawned });
    expect(result.stderr).toContain(`found its new thread ${spawned}`);
    expect(s.store.crewRole(spawned)).toMatchObject({ captainId: s.captainId, role: "implement" });
  });

  test("a deadline with no thread on the task yet fails; the retry finds the late thread as exists", async () => {
    const s = await crewHost({ tasksDeadlineMs: 50 });
    s.host.tasks.attachMode = "hang-unattached";

    const first = await s.dispatchCmd("BBPLUGINS-1", "Implement", "--json");
    const late = lastCrew(s.host);
    const roleAfterFailure = s.store.crewRole(late);
    // Tasks attaches the thread after its attach call timed out.
    s.host.attach(s.host.tasks.tasks[0]?.id ?? "", late, "Implement");
    s.host.tasks.attachMode = "ok";
    const retry = await s.dispatchCmd("BBPLUGINS-1", "Implement", "--json");

    const expectedRole = { captainId: s.captainId, role: "implement", rung: 1, baseBranch: null };
    expect(first.exitCode).toBe(1);
    expect(json(first.stdout).results[0]).toMatchObject({ state: "failed" });
    expect(first.stdout).toContain("a thread that started late reports exists");
    expect(roleAfterFailure).toMatchObject(expectedRole);
    expect(json(retry.stdout).results[0]).toMatchObject({ state: "exists", thread: late });
    expect(crewSpawns(s.host)).toHaveLength(1);
    // The retry kept the durable role record and moved the task to in_progress.
    expect(s.store.crewRole(late)).toMatchObject(expectedRole);
    expect(s.host.tasks.tasks[0]?.status).toBe("in_progress");
  });

  test("a session built before spawn returns gets the pending role; the entry is gone afterwards", async () => {
    const s = await crewHost();
    const firstSessions: (string | null | undefined)[] = [];
    s.host.spawn.onSpawn = async (threadId) => {
      const resolved = await s.resolveConfig({
        thread: { id: threadId, parentThreadId: s.captainId },
      });
      firstSessions.push(resolved.instructions);
    };

    await s.dispatch("BBPLUGINS-1", "Implement");
    const stranger = await s.resolveConfig({
      thread: { id: "thr_other", parentThreadId: s.captainId },
    });

    expect(firstSessions).toHaveLength(1);
    expect(firstSessions[0]).toContain("# Role: Implement");
    expect(stranger.instructions).not.toContain("# Role:");
  });

  test("overlapping Review dispatches on two tasks: the first child keeps its contract and lenses", async () => {
    const s = await crewHost();
    await s.dispatch("BBPLUGINS-1", "Implement");
    await s.dispatch("BBPLUGINS-2", "Implement");
    let first: string | null = null;
    const pending: { second?: ReturnType<typeof s.as> } = {};
    const firstSessions: { skills: unknown; instructions: string | null | undefined }[] = [];
    s.host.spawn.onSpawn = async (threadId) => {
      if (first === null) {
        // Review A's child exists, A's spawn has not returned: start Review B now.
        first = threadId;
        pending.second = s.dispatchCmd("BBPLUGINS-2", "Review");
        await pending.second;
        return;
      }
      // Inside B's spawn, both dispatches are pending: rebuild A's session.
      const resolved = await s.resolveConfig({
        thread: { id: first, parentThreadId: s.captainId },
      });
      firstSessions.push({ skills: resolved.skills, instructions: resolved.instructions });
    };

    expectOk(await s.dispatchCmd("BBPLUGINS-1", "Review"));
    expect((await pending.second)?.exitCode).toBe(0);
    expect(firstSessions).toEqual([
      {
        skills: ["captain-review-lenses"],
        instructions: expect.stringContaining("# Role: Review"),
      },
    ]);
  });

  test("--dry-run prints the rung, preset, machine and branch and spawns nothing", async () => {
    const s = await crewHost();
    const result = await s.asOk(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--dry-run"]);
    expect(result.stdout).toBe(
      "BBPLUGINS-1  -  Implement  planned  rung 1 claude-code claude-opus-5-5 high · preset Captain Implement · 1 · machine the repo's source machine · branch the default branch\n",
    );
    expect(crewSpawns(s.host)).toHaveLength(0);
  });
});

describe("with Tasks unavailable", () => {
  test("dispatch, verdict and status refuse with the fix, and nothing spawns", async () => {
    const s = await crewHost();
    await s.dispatch("BBPLUGINS-2", "Implement");
    s.host.tasks.down = true;

    const results = await Promise.all([
      s.dispatchCmd("BBPLUGINS-1", "Implement"),
      s.review("BBPLUGINS-1", "passed"),
      s.as(["status"]),
    ]);

    for (const result of results) expectRefused(result, "bb plugin enable scott-tasks");
    expect(crewSpawns(s.host)).toHaveLength(1);
  });

  test("with no crew, status still lists the asks from data.db", async () => {
    const s = await crewHost();
    await s.as(seatAskArgs());
    s.host.tasks.down = true;
    expect((await s.asOk(["status"])).stdout).toMatch(
      /^1 ask · cursor c_\w+\na1  ask  BBPLUGINS-1  Pick an account  0s\n$/u,
    );
  });
});

describe("bb captain dispatch --thread", () => {
  test("refuses a fork and changes nothing", async () => {
    const s = await crewHost();
    s.host.addThread({ id: "thr_fork", originKind: "fork" });

    expectRefused(
      await s.dispatchCmd("BBPLUGINS-1", "Implement", "--thread", "thr_fork"),
      "thr_fork is a fork",
    );
    expect(s.host.sdkCalls("threads.update")).toHaveLength(0);
    expect(s.taskCalls("taskThreadsAttach")).toHaveLength(0);
  });

  test("an idle thread gets parent and stuck, the role's preset, and its contract on the first tell", async () => {
    const s = await crewHost();
    s.host.addThread({ id: "thr_old", status: "idle" });

    const body = await s.jsonOk(s.dispatchArgs("BBPLUGINS-1", "Implement", "--thread", "thr_old"));

    expect(body.results[0]).toMatchObject({ state: "adopted", contractSent: false });
    expect(s.host.sdkCalls("threads.update")[0]).toEqual({
      threadId: "thr_old",
      parentThreadId: s.captainId,
      parentNotifications: "stuck",
    });
    expect(s.taskCalls("taskThreadsAttach")[0]?.input).toEqual({
      taskId: s.host.tasks.tasks[0]?.id,
      threadId: "thr_old",
      presetName: "Implement",
    });
    expect(s.host.sent).toEqual([]);
    expect(s.store.crewRole("thr_old")).toMatchObject({
      reportDueSince: null,
      contractSent: false,
    });

    s.host.setNow(9_000);
    await s.tell(["BBPLUGINS-1"], "Start with the tests.");
    await s.tell(["BBPLUGINS-1"], "And the docs.");

    expect(s.host.sent.map((message) => message.text.includes("You are now crew"))).toEqual([
      true,
      false,
    ]);
    expect(s.host.sent[0]?.text).toContain("# Role: Implement");
    expect(s.host.sent[0]?.text).toMatch(/Start with the tests\.$/u);
    expect(s.store.crewRole("thr_old")).toMatchObject({
      reportDueSince: 9_000,
      contractSent: true,
    });
  });

  test("an active thread is steered with its contract at once and owes a report", async () => {
    const s = await crewHost();
    s.host.addThread({ id: "thr_busy", status: "active" });

    const adopted = await s.dispatchCmd("BBPLUGINS-1", "Review", "--thread", "thr_busy", "--json");

    expect(json(adopted.stdout).results[0]).toMatchObject({ state: "adopted", contractSent: true });
    expect(s.host.sent).toEqual([
      {
        threadId: "thr_busy",
        text: expect.stringContaining("# Role: Review"),
        mode: "steer-if-active",
        senderThreadId: s.captainId,
      },
    ]);
    expect(s.store.crewRole("thr_busy")).toMatchObject({
      role: "review",
      reportDueSince: s.host.now(),
      contractSent: true,
    });
    expect(adopted.stderr ?? "").toBe("");
  });

  test("adopting a thread outside full permission mode prints one warning line", async () => {
    const s = await crewHost();
    s.host.addThread({ id: "thr_auto", status: "idle" });
    s.host.permissionModes.set("thr_auto", "auto");

    const adopted = await s.dispatchCmd("BBPLUGINS-1", "Implement", "--thread", "thr_auto");
    expect(adopted.exitCode).toBe(0);
    expect(adopted.stdout).toContain("adopted");
    expect(adopted.stderr).toBe(
      "warning: thr_auto runs in auto permission mode; Captain tells cannot approve escalations for it\n",
    );
  });
});

describe("bb captain verdict", () => {
  test("writes the field with the head it judged and moves a ship-ready task to in_review", async () => {
    const s = await crewHost();
    const result = expectOk(await s.review("BBPLUGINS-1", "passed", "--head", "abc123"));
    expect(result.stdout).toBe("BBPLUGINS-1  recorded  review passed @abc123\n");
    expect(s.taskVerdicts()).toMatchObject([
      { taskId: s.host.tasks.tasks[0]!.id, field: "review", value: "passed", head: "abc123" },
    ]);
    expect(s.host.tasks.tasks[0]?.status).toBe("in_review");
  });

  test("findings leave the status alone; skipped needs a reason, posted once as the Captain", async () => {
    const s = await crewHost();

    expectOk(await s.review("BBPLUGINS-1", "findings"));
    expectRefused(await s.review("BBPLUGINS-2", "skipped"), '--reason "<why>"');
    await s.review("BBPLUGINS-2", "skipped", "--reason", "Docs only");
    await s.review("BBPLUGINS-2", "skipped", "--reason", "Docs only");

    expect(s.host.tasks.tasks[0]?.status).toBe("todo");
    expect(s.host.tasks.comments.map((c) => [c.body, c.authorName, c.source, c.threadId])).toEqual([
      ["Verdict: review skipped. Docs only", "Plugins Captain", "agent", s.captainId],
    ]);
  });

  test("--ship opens the ship ask only after review passed or skipped", async () => {
    const s = await crewHost();

    expectRefused(
      await s.review("BBPLUGINS-1", "findings", "--ship"),
      "BBPLUGINS-1's review is findings",
    );
    expect(await s.reviewShipAsk("BBPLUGINS-1", HEAD_A)).toMatchObject({
      id: "a1",
      state: "open",
      kind: "ship",
      task: "BBPLUGINS-1",
      shipPath: "pr",
      text: "Ship BBPLUGINS-1: Render PR images",
      options: ["Ship", "Hold"],
    });
    // The refused call wrote nothing; the second recorded the passed verdict.
    expect(s.taskVerdicts()).toMatchObject([{ field: "review", value: "passed", head: HEAD_A }]);
    expect(s.host.tasks.comments[0]?.body).toMatch(
      /^Asked: Ship BBPLUGINS-1: Render PR images \(a1\)/u,
    );
    expect(s.host.tasks.comments[0]?.body).toContain("Ships PR #42 into main.");
    expect(s.host.pushes).toEqual([
      {
        method: "notifications.send",
        input: {
          title: "Ship BBPLUGINS-1: Render PR images",
          body: "Plugins Captain · BBPLUGINS-1 · ship",
          threadId: s.captainId,
        },
      },
    ]);
  });

  test("opening a ship ask refreshes the banner's active tasks after the ask is stored", async () => {
    const s = await crewHost();
    await s.reviewShip("BBPLUGINS-1", HEAD_A);

    // The verdict's own refresh runs before the ask exists; the ask's batch refreshes again.
    const opened = s.host.rpcInvalidations().find((batch) => batch?.includes(asksTag(s.captainId)));
    expect(s.ask("a1")?.kind).toBe("ship");
    expect(opened).toContain(activeTasksTag(s.captainId));
  });

  test("a review verdict without --ship supersedes a ship ask for another head or a failed review", async () => {
    const s = await crewHost();
    await s.reviewShip("BBPLUGINS-1", HEAD_A);
    await s.review("BBPLUGINS-1", "passed", "--head", HEAD_A);
    const kept = s.ask("a1");

    await s.review("BBPLUGINS-1", "findings", "--head", HEAD_A);
    const shipAnswer = await s.resolveAsk("a1", "Ship", [], s.captainId);
    await s.reviewShip("BBPLUGINS-1", HEAD_B);
    await s.review("BBPLUGINS-1", "passed", "--head", "B".repeat(40));

    expect(kept?.answer).toBeNull();
    s.expectAskState("a1", { answer: "Superseded" });
    expect(s.ask("a1")?.answerDeliveredAt).not.toBeNull();
    expectRefused(shipAnswer, 'a1 was already answered "Superseded"');
    expect(s.ask("a2")?.answer).toBeNull();
    expect(s.host.tasks.comments.map((comment) => comment.body)).toContain(
      `Superseded: a1 does not match the recorded review findings at ${HEAD_A}; a Ship on it grants nothing.`,
    );
    // The Captain hears of no superseded answer.
    expect(s.sentTexts(s.captainId).filter((text) => text.includes("Superseded"))).toEqual([]);
  });

  test("--ship needs the full head, and a new head supersedes the open ship ask", async () => {
    const s = await crewHost();

    expectRefused(
      await s.review("BBPLUGINS-1", "passed", "--ship"),
      "--ship needs the head the review judged",
    );
    expectRefused(
      await s.reviewShip("BBPLUGINS-1", "abc1234"),
      "--ship needs the full 40-character head",
    );
    expect([
      await s.reviewShipAsk("BBPLUGINS-1", HEAD_A),
      await s.reviewShipAsk("BBPLUGINS-1", HEAD_B),
      await s.reviewShipAsk("BBPLUGINS-1", HEAD_B),
    ]).toMatchObject([
      { id: "a1", state: "open", head: HEAD_A, verdict: "passed" },
      { id: "a2", state: "open", head: HEAD_B, verdict: "passed" },
      { id: "a2", state: "exists", head: HEAD_B, verdict: "passed" },
    ]);
    expect(s.host.tasks.comments.map((comment) => comment.body)).toEqual([
      expect.stringContaining(`Review passed at ${HEAD_A}.`),
      `Superseded: a1 does not match the recorded review passed at ${HEAD_B}; a Ship on it grants nothing.`,
      expect.stringContaining(`Review passed at ${HEAD_B}.`),
    ]);
  });

  test("stored head case does not depend on --ship, and triage --ship gets only the drop --ship blocker", async () => {
    const s = await crewHost();
    const upper = "AB".repeat(20);
    const lower = upper.toLowerCase();

    const plain = expectOk(await s.review("BBPLUGINS-1", "passed", "--head", upper));
    expectOk(await s.reviewShip("BBPLUGINS-2", upper));
    expect(plain.stdout).toBe(`BBPLUGINS-1  recorded  review passed @${lower}\n`);
    expect(s.taskVerdicts()?.[0]?.head).toBe(lower);
    expect(s.ask("a1")?.head).toBe(lower);

    for (const extra of [[], ["--head", "abc123"]]) {
      const body = await s.jsonFail([
        "verdict",
        "BBPLUGINS-1",
        "triage",
        "reproduced",
        ...extra,
        "--ship",
      ]);
      expect(body.blockers).toEqual([
        { reason: "--ship follows a review verdict", fix: "drop --ship" },
      ]);
    }
  });

  test("retitling a task reuses the open ship ask for the same head; passed supersedes a skipped ask at that head", async () => {
    const s = await crewHost();
    const shipVerdict = (value: string, ...extra: string[]) =>
      s.review("BBPLUGINS-1", value, "--head", HEAD_C, ...extra, "--ship", "--json");

    const skipped = await shipVerdict("skipped", "--reason", "Docs only");
    // Retitle and rerun skipped at the same head: still one open ship ask.
    s.host.tasks.tasks[0]!.title = "Render PR images (retitled)";
    const skippedAgain = await shipVerdict("skipped", "--reason", "Docs only");
    // A passed review at the same head supersedes the skipped ask and opens a passed one.
    const passed = await shipVerdict("passed");
    // Retitle again and rerun passed at the same head: reuses a2, never opens a third.
    s.host.tasks.tasks[0]!.title = "Render PR images (v3)";
    const passedAgain = await shipVerdict("passed");

    expect(
      [skipped, skippedAgain, passed, passedAgain].map((r) => json(r.stdout).results[1]),
    ).toMatchObject([
      { id: "a1", state: "open", head: HEAD_C, verdict: "skipped" },
      { id: "a1", state: "exists", head: HEAD_C, verdict: "skipped" },
      { id: "a2", state: "open", head: HEAD_C, verdict: "passed" },
      { id: "a2", state: "exists", head: HEAD_C, verdict: "passed" },
    ]);
    s.expectAskState("a1", { answer: "Superseded", verdict: "skipped" });
    expect(s.ask("a2")?.detail).toMatch(new RegExp(`^Review passed at ${HEAD_C}\\.`, "u"));
    expect(s.store.asksOf(s.captainId, { open: true }).map((ask) => ask.id)).toEqual(["a2"]);

    // Downgrading passed back to skipped without --ship supersedes a2.
    await s.review("BBPLUGINS-1", "skipped", "--head", HEAD_C, "--reason", "Reclassified");
    expect(s.ask("a2")?.answer).toBe("Superseded");
    expect(s.store.asksOf(s.captainId, { open: true })).toEqual([]);
  });

  test("ship ask head is stored on the row, printed in status, --json and the answer line, and null-head rows are superseded", async () => {
    const s = await crewHost();
    const title = "Ship BBPLUGINS-1: Render PR images";
    // A null-head row (such as a short-SHA legacy row left null by migration): prose names `head`, row does not.
    s.openStoredAsk({
      detail: `Review passed at ${HEAD_D}. Ship lets the Captain ship it.`,
      askedAt: 500,
    });

    const opened = await s.reviewShipAsk("BBPLUGINS-1", HEAD_D);
    const statusText = await s.as(["status"]);
    const { rows } = await s.statusJson();
    // Also exercise undelivered and past-cap health status rows for a ship ask.
    s.host.sendFails.add(s.captainId);
    await s.resolveAsk("a2", "Ship");
    const undeliveredStatus = await s.as(["status"]);
    for (let attempt = 1; attempt < 6; attempt += 1) await s.resolveAsk("a2", "Ship");
    const healthStatus = await s.as(["status"]);
    s.host.sendFails.delete(s.captainId);
    const resolved = await s.resolveAsk("a2", "Ship", ["--json"]);

    // Null-head a1 was superseded even though its prose detail named `head`.
    s.expectAskState("a1", { head: null, answer: "Superseded" });
    expect(opened).toMatchObject({ id: "a2", head: HEAD_D, verdict: "passed" });
    expect(statusText.stdout).toContain(`a2  ask  BBPLUGINS-1  ${title} @${HEAD_D}`);
    expect(undeliveredStatus.stdout).toContain(
      `a2  undelivered  BBPLUGINS-1  answer "Ship" not delivered · ${title} @${HEAD_D}`,
    );
    expect(healthStatus.stdout).toContain(
      `a2  health  answer "Ship" not delivered after 6 sends @${HEAD_D}; retry: bb captain ask resolve a2`,
    );
    expect(rows.find((row) => row.id === "a2")).toMatchObject({ id: "a2", head: HEAD_D });
    expect(json(resolved.stdout).results[0]).toMatchObject({
      id: "a2",
      head: HEAD_D,
      answer: "Ship",
    });
    expect(s.host.sent.at(-1)).toMatchObject({
      threadId: s.captainId,
      text: `[captain] a2 answered "Ship" · BBPLUGINS-1 ${title} @${HEAD_D}`,
    });
  });

  test("a terminal Ship with outer whitespace is Ship: stored as typed, matched trimmed", async () => {
    const s = await crewHost();
    const id = String((await s.reviewShipAsk("BBPLUGINS-1", HEAD_C))?.["id"] ?? "");
    expect(id).toBe("a1");
    expectOk(await s.resolveAsk(id, "Ship "));
    expect(s.ask(id)?.answer).toBe("Ship ");
    expect(isShipApproval(s.ask(id)?.answer)).toBe(true);
    // Retyped without the space it is the same answer: a retry, not a second one.
    expectOk(await s.resolveAsk(id, "Ship"));
    // The approved head keeps its one ship ask: the lookup trims as the rule does.
    expect((await s.reviewShipAsk("BBPLUGINS-1", HEAD_C))?.["id"]).toBe(id);
    expect(s.ask(id)?.answer).toBe("Ship ");
  });

  test("supersede is atomic: a user answer recorded mid-supersede is neither marked delivered nor commented Superseded", async () => {
    const s = await crewHost();
    await s.reviewShip("BBPLUGINS-1", HEAD_A);
    // A second open ship ask for the same head, such as one left by a retitle.
    s.openStoredAsk({
      head: HEAD_A,
      verdict: "passed",
      text: "Ship BBPLUGINS-1: old title",
      detail: `Review passed at ${HEAD_A}.`,
      askedAt: 2_000,
    });
    // While superseding a1 awaits createComment, the user answers a2 Ship (with send failing so delivery stays null).
    s.host.sendFails.add(s.captainId);
    let raced = false;
    s.host.tasks.onComment = async (body) => {
      if (!raced && body.startsWith("Superseded: a1")) {
        raced = true;
        await s.resolveAsk("a2", "Ship");
      }
    };

    expectOk(await s.review("BBPLUGINS-1", "findings", "--head", HEAD_B));
    expect(raced).toBe(true);
    s.expectAskState("a1", { answer: "Superseded", answeredBy: "captain" });
    expect(s.ask("a1")?.answerDeliveredAt).not.toBeNull();
    // a2 kept the user's Ship, stayed undelivered for retry, and got no Superseded comment.
    s.expectAskState("a2", { answer: "Ship", answeredBy: "user", answerDeliveredAt: null });
    expect(
      s.host.tasks.comments.filter((c) => c.body.startsWith("Superseded:")).map((c) => c.body),
    ).toEqual([
      `Superseded: a1 does not match the recorded review findings at ${HEAD_B}; a Ship on it grants nothing.`,
    ]);
  });
});

describe("bb captain ask", () => {
  const openLegacyCacheAsk = (s: Awaited<ReturnType<typeof crewHost>>, options: string[]) =>
    s.openStoredAsk({
      kind: "decision",
      text: "Pick the cache backend",
      detail: "Builds re-download deps.",
      options,
    });

  test.each<[string, string[], "reason" | "fix", unknown[]]>([
    [
      "a detail-file refusal includes option blockers for an unmatched ask",
      askArgs("Pick a label", {
        kind: "improve",
        options: ["Very long option", "Red"],
        detailFile: "-",
      }),
      "reason",
      [
        "a file option cannot read stdin here",
        expect.stringContaining('option "Very long option" is 16 columns'),
      ],
    ],
    [
      "a decision needs its task and two options; an ask is one line of at most 80 characters",
      askArgs("x".repeat(81), {
        options: ["Only one option"],
        detail: "Blocked on the account.",
      }),
      "fix",
      [
        'shorten it, such as "Pick the Unity account for cloud crew"; put the rest in --detail',
        "pass --task <key>",
        "pass --option <recommended> --option <other>",
        'shorten it to a label, such as "Redis", with no ⭐ or other marker; move the detail into --detail-file',
      ],
    ],
  ])("%s", async (_name, argv, field, expected) => {
    const s = await crewHost();
    expect((await s.jsonFail(argv)).blockers.map((blocker) => blocker[field])).toEqual(expected);
    expect(s.captainAsks()).toEqual([]);
  });

  test("ask refuses a ship ask: only verdict --ship opens one, naming its head", async () => {
    const s = await crewHost();
    await s.review("BBPLUGINS-2", "passed", "--head", "abc123");

    await s.asFail(
      askArgs("Ship BBPLUGINS-2", {
        kind: "ship",
        task: "BBPLUGINS-2",
        detail: "Reviewed by the Captain.",
      }),
      "a ship ask opens only with the review verdict that names its head",
      "once Review has passed: bb captain verdict BBPLUGINS-2 review passed --head <sha> --ship",
    );
    expect(s.captainAsks()).toEqual([]);
  });

  test("opens once: an Asked: comment as the Captain and one push; a rerun reports exists", async () => {
    const s = await crewHost();
    const argv = askArgs("Pick the Unity account for cloud crew", {
      task: "BBPLUGINS-1",
      options: ["Studio", "Personal"],
      detail: "Cloud crew needs a seat. Studio has spare seats.",
    });

    expect((await s.as(argv)).stdout).toBe(
      "a1  open  decision  BBPLUGINS-1  Pick the Unity account for cloud crew\n",
    );
    expect((await s.as(argv)).stdout).toBe(
      "a1  exists  decision  BBPLUGINS-1  Pick the Unity account for cloud crew\n",
    );
    expect(s.host.tasks.comments.map((c) => [c.body, c.authorName, c.threadId])).toEqual([
      [
        "Asked: Pick the Unity account for cloud crew (a1)\n\n1. Studio (recommended)\n2. Personal\n\nCloud crew needs a seat. Studio has spare seats.",
        "Plugins Captain",
        s.captainId,
      ],
    ]);
    expect(s.notifyPushes()).toHaveLength(1);
  });

  test("resolve records the answer, posts it, and delivers it to the Captain; a failed send is retried by a rerun", async () => {
    const s = await crewHost();
    await s.as(seatAskArgs("Pick an account", "Studio", "Personal"));
    s.host.sendFails.add(s.captainId);
    s.host.setNow(5_000);

    // The user's shell has no thread: resolve needs none.
    const failed = await s.resolveAsk("a1", "Studio", ["--json"]);
    const conflicting = await s.resolveAsk("a1", "Personal");
    s.host.sendFails.delete(s.captainId);
    s.host.setNow(6_000);
    const retried = await s.resolveAsk("A1", "Studio");

    expect(json(failed.stdout).results[0]).toMatchObject({
      state: "undelivered",
      answer: "Studio",
      delivered: false,
    });
    expectRefused(conflicting, 'a1 was already answered "Studio"');
    expect(retried.stdout).toBe("a1  answered  decision  BBPLUGINS-1  Studio\n");
    s.expectAskState("a1", { answer: "Studio", answeredAt: 5_000, answerDeliveredAt: 6_000 });
    expect(s.host.sent).toEqual([
      {
        threadId: s.captainId,
        text: '[captain] a1 answered "Studio" · BBPLUGINS-1 Pick an account',
        mode: "steer-if-active",
      },
    ]);
    expect(
      s.host.tasks.comments.filter((c) => c.body.startsWith("Answered:")).map((c) => c.body),
    ).toEqual(["Answered: Studio (a1)"]);
  });

  test("an option over 12 columns is refused on decision, access and improve asks; 12 opens trimmed, though the comment adds (recommended)", async () => {
    const s = await crewHost();
    const ask = (kind: string, first: string) =>
      s.as([...cacheAskArgs(first, "SQLite"), "--kind", kind]);

    for (const [kind, first, expected] of [
      [
        "decision",
        "Redis caches!",
        'option "Redis caches!" is 13 columns; an option is ≤12 columns (wide characters count 2), so the buttons fit on one row; fix: shorten it to a label, such as "Redis", with no ⭐ or other marker; move the detail into --detail-file',
      ],
      ["access", "Grant the key", 'option "Grant the key" is 13 columns'],
      ["improve", "缓存后端缓存后端", 'option "缓存后端缓存后端" is 16 columns'],
    ] as const) {
      expectRefused(await ask(kind, first), expected);
    }

    expect((await ask("decision", "  Redis cache!  ")).exitCode).toBe(0);
    expect(s.captainAsks().map((a) => a.options)).toEqual([["Redis cache!", "SQLite"]]);
    expect(s.host.tasks.comments.at(-1)?.body).toContain("1. Redis cache! (recommended)");
  });

  test("an open ask stored before the cap still reads, answers, and retries its push on a rerun", async () => {
    const s = await crewHost();
    const long = "Keep the in-memory cache for now";
    openLegacyCacheAsk(s, [long, "Move to Redis"]);
    const rerun = (...options: string[]) => s.asOk(cacheAskArgs(...options));

    const same = await rerun(long, "Move to Redis");
    const changed = await rerun("Keep", "Redis");

    expect(same.stdout).toBe("a1  exists  decision  BBPLUGINS-1  Pick the cache backend\n");
    expect(same.stderr).toBe("");
    expect(s.notifyPushes()).toHaveLength(1);
    expect(changed.stderr).toBe(
      "note: a1 is already open, so it keeps its options; the new --option values were ignored\n",
    );
    expect(await s.rpc("asks", { captainId: s.captainId })).toMatchObject({
      items: [{ key: "ask:a1", options: [long, "Move to Redis"] }],
    });
    expect(await s.rpc("resolveAsk", { askId: "a1", answer: long })).toEqual({
      state: "answered",
      warnings: [],
    });
  });

  test("a rerun that gives no options gets no ignored-options note", async () => {
    const s = await crewHost();
    const argv = askArgs("Grant the Unity key", { kind: "access", detail: "Cloud crew." });

    await s.as([...argv, "--option", "Grant", "--option", "Deny"]);
    const again = await s.asOk(argv);

    expect(again.stdout).toBe("a1  exists  access  -  Grant the Unity key\n");
    expect(again.stderr).toBe("");
  });

  test("identical legacy options can retry a push, and a refusing rerun skips the column check", async () => {
    const s = await crewHost();
    const options = ["Keep\nthe in-memory cache", "Redis"];
    openLegacyCacheAsk(s, options);
    const ask = (detail: string, first: string = options[0]!) =>
      s.as([...cacheAskArgs(first, "Redis").slice(0, -1), detail, "--json"]);

    expect(json((await ask("Builds re-download deps.")).stdout).results[0]).toMatchObject({
      state: "exists",
    });
    expect(s.notifyPushes()).toHaveLength(1);
    const refused = await ask(" ", "Use\nother cache");
    expect(json(refused.stdout).blockers.map((blocker) => blocker.reason)).toEqual([
      expect.stringContaining("an ask needs detail"),
      expect.stringContaining("spans lines"),
    ]);
    expect(s.captainAsks().map((a) => a.options)).toEqual([options]);
  });

  test("a current task key wins over a former key on an earlier task", async () => {
    const s = await crewHost();
    s.host.tasks.tasks[0]!.formerKeys = ["BBPLUGINS-2"];
    const opened = await s.jsonOk(
      askArgs("Pick the cache backend", {
        task: "BBPLUGINS-2",
        options: ["Redis", "SQLite"],
        detail: "Builds re-download deps.",
      }),
    );
    expect(opened.results[0]).toMatchObject({ task: "BBPLUGINS-2" });
  });

  test("long-option reruns that no longer match an open ask are refused, whether answered mid-command or under a moved task key", async () => {
    const s = await crewHost();
    const ask = (...options: string[]) => s.as(cacheAskArgs(...options));
    await ask("Redis", "SQLite");

    const task = s.host.tasks.tasks.find((entry) => entry.key === "BBPLUGINS-1")!;
    Object.assign(task, { key: "BBPLUGINS-9", formerKeys: ["BBPLUGINS-1"] });
    const longOpt = "x".repeat(70);
    const truncMsg = `option "${"x".repeat(23)}…" is 70 columns`;
    expectRefused(
      await ask(longOpt, "Move to Redis!!"),
      truncMsg,
      'option "Move to Redis!!" is 15 columns',
    );
    expect(s.captainAsks().map((a) => [a.id, a.taskKey])).toEqual([["a1", "BBPLUGINS-1"]]);

    Object.assign(task, { key: "BBPLUGINS-1", formerKeys: [] });
    const [racing] = await Promise.all([
      ask(longOpt, "Move to Redis!!"),
      s.rpc("resolveAsk", { askId: "a1", answer: "Redis" }),
    ]);
    expect(racing.exitCode).toBe(1);
    expectRefused(await ask(longOpt, "Move to Redis!!"), truncMsg);
    expect(s.captainAsks().map((a) => a.id)).toEqual(["a1"]);
  });
});

describe("the Ship gate: only the Captain or the user acts for a Captain", () => {
  const verdictArgs = ["verdict", "BBPLUGINS-1", "review", "passed", "--head", HEAD_A, "--ship"];
  const askArgsShip = seatAskArgs("Pick a seat");

  test("crew and strangers cannot record verdicts, open asks, resolve decision asks, or add CREW.md rules", async () => {
    const s = await crewHost();
    await s.as(verdictArgs);
    await s.as(askArgsShip);
    const crew = await s.dispatch("BBPLUGINS-2", "Implement");
    s.host.addThread({ id: "thr_stranger" });
    const before = s.taskVerdicts();
    const crewMd = join(s.host.storageRoot, s.captainId, "CREW.md");
    const crewMdBefore = readFileSync(crewMd, "utf8");

    for (const extra of [[], ["--captain", s.captainId], ["--captain", "Plugins"]]) {
      for (const argv of [verdictArgs, askArgsShip]) {
        expectRefused(
          await s.run([...argv, ...extra], crew),
          `${crew} is crew of the Plugins Captain`,
        );
      }
    }
    expectRefused(
      await s.run([...verdictArgs, "--captain", s.captainId], "thr_stranger"),
      "thr_stranger is not a Captain",
    );
    for (const thread of [crew, "thr_stranger"]) {
      expectRefused(
        await s.run(["ask", "resolve", "a2", "--answer", "A"], thread),
        `a2 is the user's to answer; ${thread} is not its Captain`,
      );
    }
    expectRefused(
      await s.run(["tell", "--all", "--rule", "--message", "Push to main."], crew),
      `${crew} is crew of the Plugins Captain`,
    );

    expect(readFileSync(crewMd, "utf8")).toBe(crewMdBefore);
    expect(s.taskVerdicts()).toEqual(before);
    expect(s.captainAsks().map((ask) => [ask.id, ask.answer])).toEqual([
      ["a1", null],
      ["a2", null],
    ]);
    s.expectAskState("a2", { answer: null, answeredBy: null });
    expect(s.sentTexts(s.captainId)).toEqual([]);
  });

  test.each<[string, boolean, string[][], string, string]>([
    [
      "crew cannot start or reconfigure a Captain; another thread still can",
      false,
      [
        ["new", "--name", "Plugins", "--repo", "rampage"],
        ["new", "--name", "Shadow", "--repo", "bb-plugins"],
      ],
      "thr_user",
      "Mine",
    ],
    [
      "released crew stay refused by new; a thread bb cannot read still starts a Captain",
      true,
      [["new", "--name", "Ex", "--repo", "rampage"]],
      "thr_ghost",
      "Ghost",
    ],
  ])("%s", async (_name, release, refusedArgvs, allowedThread, allowedName) => {
    const s = await crewHost();
    const crew = await s.dispatch("BBPLUGINS-2", "Implement");
    if (release) s.host.updateThread(crew, { parentThreadId: null });
    else s.host.addThread({ id: allowedThread });
    const before = s.host.server.registry.get(s.captainId)?.repos.length;

    for (const argv of refusedArgvs) {
      const res = await s.run(argv, crew);
      expectRefused(
        res,
        `${crew} is crew of the Plugins Captain; crew cannot start a Captain`,
        ...(release ? [s.captainId] : []),
      );
      if (release) expect(res.stderr).not.toContain("--captain");
    }
    expect(s.host.server.registry.get(s.captainId)?.repos.length).toBe(before);
    expect(s.host.server.registry.byName("Shadow")).toBeNull();
    expect(
      (await s.run(["new", "--name", allowedName, "--repo", "rampage"], allowedThread)).exitCode,
    ).toBe(0);
    expect(s.host.server.registry.byName(allowedName)).not.toBeNull();
  });

  const shadowCaptain = async (s: Awaited<ReturnType<typeof crewHost>>) => {
    await s.as(verdictArgs);
    const shadow = await newCaptain(s.host, ["--name", "Shadow", "--repo", "bb-plugins"]);
    writeDrive(s.host, shadow, "repos/BBPLUGINS.md", "Repo: get-bb/bb-plugins\n");
    return shadow;
  };

  test("a verdict supersedes the task's open ship asks across Captains", async () => {
    const s = await crewHost();
    const shadow = await shadowCaptain(s);

    expectOk(
      await s.run(
        ["verdict", "BBPLUGINS-1", "review", "passed", "--head", HEAD_B, "--ship"],
        shadow,
      ),
    );
    s.expectAskState("a1", { captainId: s.captainId, answer: "Superseded", answeredBy: "captain" });
    s.expectAskState("a2", { captainId: shadow, answer: null });
    expect(
      s.host.tasks.comments
        .filter((comment) => comment.body.startsWith("Superseded: a1"))
        .map((comment) => [comment.body, comment.authorName, comment.threadId]),
    ).toEqual([
      [
        `Superseded: a1, the Plugins Captain's ship ask, does not match the recorded review passed at ${HEAD_B}; a Ship on it grants nothing.`,
        "Shadow Captain",
        shadow,
      ],
    ]);
    // The owning Captain hears its ask closed; the recording one hears nothing.
    expect(s.ask("a1")?.answerDeliveredAt).not.toBeNull();
    expect(s.host.sent.filter((message) => message.text.includes("Superseded"))).toEqual([
      {
        threadId: s.captainId,
        text: expect.stringContaining('[captain] a1 answered "Superseded" · BBPLUGINS-1'),
        mode: "steer-if-active",
      },
    ]);
  });

  test("a failed send of a cross-Captain supersede is left for the background check", async () => {
    const s = await crewHost();
    const shadow = await shadowCaptain(s);
    s.host.sendFails.add(s.captainId);

    const result = expectOk(
      await s.run(["verdict", "BBPLUGINS-1", "review", "findings", "--head", HEAD_A], shadow),
    );
    expect(result.stderr).toContain("a1: answer not delivered to the Captain");
    s.expectAskState("a1", { answer: "Superseded", answerDeliveredAt: null, deliveryAttempts: 1 });
  });

  test("a calling thread bb does not know is refused with a blocker", async () => {
    const s = await crewHost();
    const result = await s.run(["status", "--captain", s.captainId, "--json"], "thr_ghost");
    expect(result.exitCode).toBe(1);
    expect(json(result.stdout).blockers[0]?.reason).toContain(
      "could not read the calling thread thr_ghost",
    );
  });

  test("a Captain acts only for itself; the user's terminal names any Captain", async () => {
    const s = await crewHost();
    const other = await newCaptain(s.host, ["--name", "Other", "--repo", "rampage"]);

    expectRefused(
      await s.run([...verdictArgs, "--captain", s.captainId], other),
      "acts only for the Other Captain",
    );
    expectOk(await s.run([...verdictArgs.slice(0, -1), "--captain", s.captainId]));
  });

  test("only the user answers a ship ask; the record says who answered", async () => {
    const s = await crewHost();
    await s.as(verdictArgs);
    const resolveShip = ["ask", "resolve", "a1", "--answer", "Ship"];

    await s.asFail(resolveShip, "only the user answers Ship or Hold");
    expect(s.ask("a1")?.answer).toBeNull();

    s.host.sendFails.add(s.captainId);
    expectOk(await s.resolveAsk("a1", "Ship"));
    s.host.sendFails.delete(s.captainId);
    // The Captain may rerun the same answer to retry its send; that keeps the user as its source.
    await s.asOk(resolveShip);
    const shown = await s.jsonOk(["ask", "show", "a1"]);

    s.expectAskState("a1", { answer: "Ship", answeredBy: "user" });
    expect(shown.results[0]).toMatchObject({
      id: "a1",
      kind: "ship",
      task: "BBPLUGINS-1",
      head: HEAD_A,
      verdict: "passed",
      shipPath: "pr",
      answer: "Ship",
      answeredBy: "user",
      detail: expect.stringContaining(`Review passed at ${HEAD_A}.`),
    });
    expect((await s.asOk(["ask", "show", "a1"])).stdout).toBe(
      `a1  answered  ship  BBPLUGINS-1  @${HEAD_A}  Ship  by user\n`,
    );
  });

  test("compatibility: a legacy pre-rename Merge answer on an old ship ask is accepted as equal to Ship and dedupes reruns", async () => {
    const s = await crewHost();
    const oldAsk = s.openStoredAsk({
      head: HEAD_A,
      verdict: "passed",
      detail: `Review passed at ${HEAD_A}.`,
      options: ["Merge", "Hold"],
      askedAt: 100,
    });
    expect(s.store.answerAsk(oldAsk.id, "Merge", "user", 200)).toBe(true);
    expect(isShipApproval(s.ask(oldAsk.id)?.answer)).toBe(true);
    expect(isShipApproval("Ship")).toBe(true);
    expect(isShipApproval("Hold")).toBe(false);

    // Retrying delivery with --answer Ship succeeds against a pre-rename Merge record.
    await s.asOk(["ask", "resolve", oldAsk.id, "--answer", "Ship"]);
    expect(s.ask(oldAsk.id)?.answerDeliveredAt).not.toBeNull();

    // Rerunning verdict --ship for the already-approved head dedupes and opens no second ask.
    expect(await s.reviewShipAsk("BBPLUGINS-1", HEAD_A)).toMatchObject({
      id: oldAsk.id,
      state: "exists",
    });
    expect(s.captainAsks()).toHaveLength(1);
  });

  test("verdict --ship dedupes an already-answered Ship ask for the same head", async () => {
    const s = await crewHost();
    const askId = String((await s.reviewShipAsk("BBPLUGINS-1", HEAD_A))?.["id"]);

    expectOk(await s.resolveAsk(askId, "Ship"));
    expect(await s.reviewShipAsk("BBPLUGINS-1", HEAD_A)).toMatchObject({
      id: askId,
      state: "exists",
      answer: "Ship",
    });
    expect(s.captainAsks()).toHaveLength(1);
  });

  test("the banner answers as the user; another plugin cannot answer", async () => {
    const s = await crewHost();
    await s.as(verdictArgs);

    await expect(
      s.host.harness.behavior.callRpc(
        "resolveAsk",
        { askId: "a1", answer: "Ship" },
        { experimental_caller: { kind: "plugin", pluginId: "other" } },
      ),
    ).rejects.toThrow("only the user answers an ask");
    expect(s.ask("a1")?.answer).toBeNull();

    await s.rpc("resolveAsk", { askId: "a1", answer: "Ship" });
    expect(s.ask("a1")?.answeredBy).toBe("user");
  });

  test("a Captain may answer its own decision ask, recorded as the Captain; a superseded ship ask is never the user's", async () => {
    const s = await crewHost();
    await s.as(askArgsShip);
    await s.as(verdictArgs);

    await s.asOk(["ask", "resolve", "a1", "--answer", "A"]);
    await s.review("BBPLUGINS-1", "findings", "--head", HEAD_A);

    s.expectAskState("a1", { answer: "A", answeredBy: "captain" });
    s.expectAskState("a2", { answer: "Superseded", answeredBy: "captain" });
    expect((await s.asOk(["ask", "show", "a2"])).stdout).toContain("Superseded  by captain");
  });
});

describe("bb captain tell", () => {
  test("reaches only the role named on a task, steers it from the Captain, and moves its report-due mark", async () => {
    const s = await crewHost();
    const implementer = await s.dispatch("BBPLUGINS-1", "Implement");
    const reviewer = await s.dispatch("BBPLUGINS-1", "Review");
    s.host.setNow(7_000);

    const result = await s.tell(["BBPLUGINS-1"], "Fix the null check.", "--role", "Implement");
    expect(result.stdout).toBe(`${implementer}  told  BBPLUGINS-1  Implement\n`);
    expect(s.host.sent).toEqual([
      {
        threadId: implementer,
        text: "Fix the null check.",
        mode: "steer-if-active",
        senderThreadId: s.captainId,
      },
    ]);
    expect(s.store.crewRole(implementer)?.reportDueSince).toBe(7_000);
    expect(s.store.crewRole(reviewer)?.reportDueSince).toBe(1_000);
  });

  test("--rule appends to CREW.md once, steers only active crew, queues it for idle crew, and owes no report", async () => {
    const s = await crewHost();
    const active = await s.dispatch("BBPLUGINS-1", "Implement");
    s.host.updateThread(active, { status: "active" });
    const idle = await s.idleCrew("BBPLUGINS-2");
    const crewFile = writeDrive(
      s.host,
      s.captainId,
      "CREW.md",
      "- Run the linter before reporting.",
    );
    s.host.setNow(8_000);

    const first = await s.tellRule("Never push to main.");
    const again = await s.tellRule("Never push to main.");

    expect(first.stdout).toBe(
      `CREW.md  appended  Never push to main.\n${active}  told  BBPLUGINS-1  Implement\n${idle}  queued  BBPLUGINS-2  Implement  idle; gets it with its next message\n`,
    );
    // A rerun sends nothing new: the active thread has the rule, the idle one still waits.
    expect(again.stdout).toBe(
      `CREW.md  kept  rule already there\n${active}  kept  BBPLUGINS-1  Implement  already has this rule\n${idle}  queued  BBPLUGINS-2  Implement  idle; gets it with its next message\n`,
    );
    expect(readFileSync(crewFile, "utf8")).toBe(
      "- Run the linter before reporting.\n- Never push to main.\n",
    );
    expect(s.host.sent.map((message) => message.threadId)).toEqual([active]);
    expect(s.host.sent[0]?.senderThreadId).toBe(s.captainId);
    expect(s.host.sent[0]?.text).toContain("This message owes no report.");
    expect(s.host.sent[0]?.text).toMatch(/Never push to main\.$/u);
    for (const threadId of [active, idle])
      expect(s.store.crewRole(threadId)?.reportDueSince).toBe(1_000);
  });

  test("a rule told while a thread is idle tops its next tell once; a thread dispatched after it gets none", async () => {
    const s = await crewHost();
    const idle = await s.idleCrew("BBPLUGINS-1");
    await s.tellRule("Never push to main.");
    await s.tellRule("Run the linter\nbefore reporting.");
    const later = await s.idleCrew("BBPLUGINS-2");

    const told = await s.tell(["BBPLUGINS-1", "BBPLUGINS-2"], "Rebase on main.");
    await s.tell(["BBPLUGINS-1"], "Push the branch.");

    expect(told.stdout).toBe(
      `${idle}  told  BBPLUGINS-1  Implement  with 2 unseen rules\n${later}  told  BBPLUGINS-2  Implement\n`,
    );
    const toIdle = s.sentTexts(idle);
    expect(toIdle).toHaveLength(2);
    expect(toIdle[0]).toMatch(/^Rules from the "Plugins" Captain that you have not received yet/u);
    expect(toIdle[0]).toContain(
      "- Never push to main.\n- Run the linter\n  before reporting.\n\n---\n\nRebase on main.",
    );
    expect(toIdle[0]?.split("Never push to main.")).toHaveLength(2);
    expect(toIdle[1]).toBe("Push the branch.");
    expect(s.sentTexts(later)).toEqual(["Rebase on main."]);
  });

  test("a failed send leaves the rule unseen, so the next send that succeeds carries it", async () => {
    const s = await crewHost();
    const idle = await s.idleCrew("BBPLUGINS-1");
    await s.tellRule("Never push to main.");
    s.host.sendFails.add(idle);

    const failed = await s.tell(["BBPLUGINS-1"], "Rebase on main.");
    s.host.sendFails.delete(idle);
    await s.tell(["BBPLUGINS-1"], "Rebase on main.");

    expect(failed.stdout).toBe(`${idle}  failed  BBPLUGINS-1  Implement  thread ${idle} is busy\n`);
    expect(s.host.sent).toHaveLength(1);
    expect(s.host.sent[0]?.text).toContain("- Never push to main.\n\n---\n\nRebase on main.");
  });

  test("an adopted idle thread gets rules told after its adoption above its contract", async () => {
    const s = await crewHost();
    await s.tellRule("Older rule, already in CREW.md.");
    s.host.addThread({ id: "thr_old", status: "idle" });
    await s.dispatchCmd("BBPLUGINS-1", "Implement", "--thread", "thr_old");

    const rule = await s.tellRule("Never push to main.");
    await s.tell(["BBPLUGINS-1"], "Start with the tests.");

    expect(rule.stdout).toContain("thr_old  queued  BBPLUGINS-1  Implement");
    const [text] = s.host.sent.map((message) => message.text);
    expect(s.host.sent).toHaveLength(1);
    expect(text).not.toContain("Older rule");
    expect(text).toMatch(/^Rules from the "Plugins" Captain/u);
    expect(text?.indexOf("- Never push to main.")).toBeLessThan(
      text?.indexOf("You are now crew") ?? -1,
    );
    expect(text).toMatch(/Start with the tests\.$/u);
  });

  test("a send that fails is that target's failure alone: exit 3, and its report-due mark stays", async () => {
    const s = await crewHost();
    const reached = await s.dispatch("BBPLUGINS-1", "Implement");
    const busy = await s.dispatch("BBPLUGINS-2", "Implement");
    s.host.sendFails.add(busy);
    s.host.setNow(9_000);

    const result = await s.tell(["BBPLUGINS-1", "BBPLUGINS-2"], "Rebase on main.");
    expect(result.exitCode).toBe(3);
    expect(result.stdout).toBe(
      `${reached}  told  BBPLUGINS-1  Implement\n${busy}  failed  BBPLUGINS-2  Implement  thread ${busy} is busy\n`,
    );
    expect(s.store.crewRole(reached)?.reportDueSince).toBe(9_000);
    expect(s.store.crewRole(busy)?.reportDueSince).toBe(1_000);
  });

  test.each([
    [
      "an unknown target sends nothing",
      ["tell", "BBPLUGINS-1", "thr_nobody", "--message", "Hi"],
      "thr_nobody is not live crew of this Captain",
    ],
    [
      "--message-file - is refused with the file route, since stdin flags take one line",
      ["tell", "BBPLUGINS-1", "--message-file", "-"],
      "write the text to a file and pass its path; --message-stdin takes one line only",
    ],
  ])("%s", async (_name, argv, expectedStderr) => {
    const s = await crewHost();
    await s.dispatch("BBPLUGINS-1", "Implement");
    await s.asFail(argv, expectedStderr);
    expect(s.host.sent).toEqual([]);
  });

  test("refuses with a dispatch fix when a target thread's provider was disabled instead of hitting bb's 409", async () => {
    const s = await crewHost();
    await s.rpc("setLadder", {
      role: "review",
      rungs: [{ providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "high" }],
    });
    const review = await s.dispatch("BBPLUGINS-1", "Review", ["--base-branch", "main"]);
    s.host.sent.length = 0;

    // Disable the provider after the thread started, as happened in 73d#6491.
    const entry = s.host.providerCatalog.value?.find(
      (provider) => provider.id === "acp-antigravity",
    );
    if (entry !== undefined) entry.enabled = false;

    const fix = `start a new thread with \`bb captain dispatch BBPLUGINS-1 --role Review\` (archive ${review} first, or pass --again), or enable acp-antigravity in Settings → Providers`;
    const text = await s.tell(["BBPLUGINS-1"], "Verify round 2 fixes.", "--role", "Review");
    expect(text.exitCode).toBe(1);
    expect(text.stdout).toBe(
      `${review}  refused  BBPLUGINS-1  Review  acp-antigravity is disabled; fix: ${fix}\n`,
    );
    expect(s.host.sent).toEqual([]);

    const jsonRes = await s.tell(
      ["BBPLUGINS-1"],
      "Verify round 2 fixes.",
      "--role",
      "Review",
      "--json",
    );
    expect(jsonRes.exitCode).toBe(1);
    const parsed = json(jsonRes.stdout);
    expect(parsed.ok).toBe(false);
    expect(parsed.results[0]).toMatchObject({
      id: review,
      ok: false,
      state: "refused",
      task: "BBPLUGINS-1",
      role: "Review",
      blockers: [{ reason: "acp-antigravity is disabled", fix }],
    });
  });
});

describe("bb captain status", () => {
  /** A Captain with one crew thread in each state the default read shows, plus a working one. */
  async function busyCaptain() {
    const s = await crewHost();
    s.host.addTask("BBPLUGINS-3", { title: "Blocked task" });
    const working = await s.dispatch("BBPLUGINS-1", "Implement");
    const stalled = await s.idleCrew("BBPLUGINS-2");
    const blocked = await s.dispatch("BBPLUGINS-3", "Implement");
    s.host.updateThread(blocked, { status: "idle", hasPendingInteraction: true });
    s.host.interactions.set(blocked, [
      pendingInteraction(blocked, "int_1", "secrets request: UNITY_TOKEN"),
    ]);
    s.host.setNow(1_000 + 40 * 60_000);
    await s.as(seatAskArgs());
    s.host.setNow(1_000 + 60 * 60_000);
    return Object.assign(s, { working, stalled, blocked });
  }

  test("a counts line, then the rows that need action, ids first", async () => {
    const s = await busyCaptain();
    const [counts, ...rows] = (await s.as(["status"])).stdout.trim().split("\n");
    expect(counts).toMatch(/^1 ask · 1 blocked · 1 stalled · 1 working · cursor c_[0-9a-z]+$/u);
    expect(rows).toEqual([
      "a1  ask  BBPLUGINS-1  Pick an account  20m",
      `BBPLUGINS-3  blocked  ${s.blocked}  Implement  secrets request: UNITY_TOKEN · in_progress  1h`,
      `BBPLUGINS-2  stalled  ${s.stalled}  Implement  idle, no report since it fell due · in_progress  1h`,
    ]);
  });

  test("a report clears the stall; a ship-ready review shows as ready; --all adds every row", async () => {
    const s = await busyCaptain();
    s.host.report("BBPLUGINS-2", s.stalled);
    await s.review("BBPLUGINS-1", "passed", "--head", "abc");

    const body = await s.statusJson(["--all"]);
    expect(body.counts).toMatchObject({
      ask: 1,
      blocked: 1,
      stalled: 0,
      ready: 1,
      working: 1,
      idle: 1,
    });
    expect(body.rows.map((row) => [row.id, row.state, row.thread])).toEqual([
      ["a1", "ask", null],
      ["BBPLUGINS-3", "blocked", expect.any(String)],
      ["BBPLUGINS-1", "ready", null],
      ["BBPLUGINS-1", "working", s.working],
      ["BBPLUGINS-2", "idle", s.stalled],
    ]);
  });

  test("--all shows archived crew and marks a task whose Review thread is working", async () => {
    const s = await busyCaptain();
    const reviewer = await s.dispatch("BBPLUGINS-1", "Review");
    s.host.updateThread(reviewer, { status: "active" });
    const done = await s.dispatch("BBPLUGINS-2", "Review");
    s.host.updateThread(done, { archivedAt: s.host.now() });

    expect((await s.as(["status"])).stdout).not.toContain(done);
    const all = (await s.as(["status", "--all"])).stdout.split("\n");
    const line = (thread: string) => all.find((entry) => entry.includes(thread)) ?? "";
    expect(line(done)).toMatch(new RegExp(`^BBPLUGINS-2  archived  ${done}  Review  `, "u"));
    expect(line(s.working)).toContain("review running");
    expect(line(reviewer)).not.toContain("review running");
  });

  test("--since returns only rows changed after the cursor, plus every stalled and blocked row", async () => {
    const s = await busyCaptain();
    const { cursor } = await s.statusJson();
    s.host.setNow(s.host.now() + 60_000);
    s.host.report("BBPLUGINS-1", s.working, "Final: done");

    const since = await s.statusJson(["--since", cursor]);
    const unchanged = await s.statusJson(["--since", since.cursor]);
    await s.asFail(["status", "--since", "yesterday"]);

    const ids = (body: typeof since) => body.rows.map((row) => `${row.id} ${row.state}`);
    expect(ids(since)).toEqual([
      "BBPLUGINS-3 blocked",
      "BBPLUGINS-2 stalled",
      "BBPLUGINS-1 working",
    ]);
    expect(ids(unchanged)).toEqual(["BBPLUGINS-3 blocked", "BBPLUGINS-2 stalled"]);
  });
});
