// These downstream tests start after Review verification. rounds.test.ts exercises the CLI gate.
vi.mock(import("./rounds.ts"), async (original) => ({
  ...(await original()),
  verifyRound: async () => ({ classified: undefined, commit: async () => {} }),
}));
import { listChildren, tasksBlocker, TASKS_FIX } from "./crew.ts";
import { TasksError } from "./tasks-client.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { isShipApproval } from "../contract/ship.ts";
import { activeTasksTag, asksTag } from "../contract/rpc.ts";
import {
  attachPr,
  captainSession,
  crewSpawns,
  expectCliOk,
  expectCliRefused,
  firstResult,
  lastCrew,
  newCaptain,
  openStoredAsk,
  parseCliJson as json,
  pendingInteraction,
  queuedRow,
  PLUGIN_CALLER,
  sentTexts,
  SERVER_HOST,
  taskCalls,
  writeDrive,
  type FakeOptions,
} from "../../test/test-host.ts";

test.each([
  ["warming", 2000, "retry after 2000 ms"],
  ["warming", null, "retry shortly"],
  ["rate_limited", 3000, "retry after 3000 ms"],
  ["offline", null, "retry shortly"],
  ["timeout", null, "retry shortly"],
  ["unauthorized", null, "Linear team grant and rebind with bb captain repo bind"],
  ["scope_mismatch", null, "Linear team grant and rebind with bb captain repo bind"],
  ["wrong_team", null, "bb captain repo bind"],
  ["invalid_state_map", null, "Linear team workflow states"],
  ["incompatible", null, "bb plugin reload scott-tasks and bb plugin reload captain"],
  ["unavailable", null, TASKS_FIX],
] as const)("Tasks blocker for %s with delay %s", (code, retryAfterMs, hint) => {
  const error = new TasksError("refused", { cause: { code, retryAfterMs }, timedOut: false });
  expect(tasksBlocker(error)).toEqual({
    reason: error.message,
    fix: expect.stringContaining(hint),
  });
});
test("transport timeout requires checking the outcome before retry", () => {
  expect(
    tasksBlocker(new TasksError("timeout", { cause: undefined, timedOut: true })).fix,
  ).toContain("check whether the operation completed");
});

const T1 = "BBPLUGINS-1";
const T2 = "BBPLUGINS-2";
const IMPL = "Implement";
const REV = "Review";
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const HEAD_C = "c".repeat(40);
const HEAD_D = "d".repeat(40);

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
  askArgs("Pick the cache backend", { task: T1, options, detail: "Builds re-download deps." });
const seatAskArgs = (text = "Pick an account", ...options: string[]) =>
  askArgs(text, { task: T1, options: options.length ? options : ["A", "B"], detail: "Seats." });
const supersededComment = (id: string, verdict: string, head: string, owner = "") =>
  `Superseded: ${id}${owner} does not match the recorded review ${verdict} at ${head}; a Ship on it grants nothing.`;

type Session = Awaited<ReturnType<typeof captainSession>>;
const crewStore = ({ host, captainId, dispatch }: Session) => {
  const { store } = host.server;
  return {
    store,
    task: (i = 0) => host.tasks.tasks[i]!,
    spawns: () => crewSpawns(host),
    comments: () => host.tasks.comments,
    commentBodies: () => host.tasks.comments.map((c) => c.body),
    ask: (id: string) => store.ask(id),
    due: (id: string) => store.crewRole(id)?.reportDueSince,
    expectAskState: (id: string, want: Record<string, unknown>) =>
      expect(store.ask(id)).toMatchObject(want),
    openStoredAsk: (o: Partial<Parameters<typeof store.openAsk>[0]> = {}) =>
      openStoredAsk(store, captainId, o),
    async idleCrew(key = T1, role = IMPL) {
      const id = await dispatch(key, role);
      host.updateThread(id, { status: "idle" });
      return id;
    },
    taskVerdicts: (i = 0) =>
      store.verdictsOf([host.tasks.tasks[i]!.id]).get(host.tasks.tasks[i]!.id),
    notifyPushes: () => host.pushes.filter((p) => p.method === "notifications.send"),
    taskCalls: (m: string) => taskCalls(host, m),
    captainAsks: (open?: boolean) => store.asksOf(captainId, open ? { open: true } : undefined),
    sentTexts: (id: string) => sentTexts(host, id),
  };
};

/** A Captain over bb-plugins (Tasks key BBPLUGINS) with two tasks, and its presets created by `new`. */
async function crewHost(options: FakeOptions = {}) {
  const session = await captainSession({
    ...options,
    tasks: [
      { key: T1, title: "Render PR images" },
      { key: T2, title: "Fix the sidebar" },
    ],
  });
  const { host, captainId, run, as, asJson } = session;
  writeDrive(host, captainId, "repos/BBPLUGINS.md", "Repo: get-bb/bb-plugins\n");
  for (const [i, number] of [42, 43].entries()) {
    const t = host.tasks.tasks[i]!;
    attachPr(host, t.id, {
      url: `https://github.com/get-bb/bb-plugins/pull/${number}`,
      number,
      title: t.title,
    });
  }
  host.pushes.length = 0;
  const asOk = async (argv: string[]) => expectCliOk(await as(argv));
  const review = (key: string, val: string, ...extra: string[]) =>
    as(["verdict", key, "review", val, ...extra]);
  const jsonExit = async (argv: string[], code: number) => {
    const { result, json: body } = await asJson(argv);
    expect(result.exitCode).toBe(code);
    return body;
  };
  const dispatchCmd = (keys: string | string[], role: string, ...extra: string[]) =>
    as(dispatchArgs(keys, role, ...extra));
  return {
    ...session,
    ...crewStore(session),
    asOk,
    review,
    reviewOk: async (k: string, v: string, ...ex: string[]) =>
      expectCliOk(await review(k, v, ...ex)),
    dispatchCmd,
    dispatchOk: async (k: string | string[], r: string, ...ex: string[]) =>
      expectCliOk(await dispatchCmd(k, r, ...ex)),
    asFail: async (argv: string[], ...snips: string[]) =>
      expectCliRefused(await as(argv), ...snips),
    jsonOk: (argv: string[]) => jsonExit(argv, 0),
    jsonFail: (argv: string[]) => jsonExit(argv, 1),
    reviewShip: (k: string, h: string, ...ex: string[]) =>
      review(k, "passed", "--head", h, "--ship", ...ex),
    reviewShipAsk: async (k: string, h: string) =>
      (await jsonExit(["verdict", k, "review", "passed", "--head", h, "--ship"], 0)).results[1],
    resolveAsk: (id: string, answer: string, extra: string[] = [], tid?: string) =>
      run(["ask", "resolve", id, "--answer", answer, ...extra], tid),
    tell: (targets: string[], msg: string, ...extra: string[]) =>
      as(["tell", ...targets, ...extra, "--message", msg]),
    tellRule: (msg: string) => as(["tell", "--all", "--rule", "--message", msg]),
    statusJson: async (extra: string[] = []) =>
      JSON.parse((await asOk(["status", ...extra, "--json"])).stdout) as {
        cursor: string;
        counts: Record<string, number>;
        rows: { id: string; state: string; thread: string | null; head: string | null }[];
      },
  };
}

describe("bb captain dispatch", () => {
  test("spawns directly with the Captain as parent, stuck, the rung's execution and a recovery pointer", async () => {
    const s = await crewHost();
    const res = await s.asOk(["dispatch", "bbplugins-1", "--role", IMPL]);
    const [key, threadId, role, state] = res.stdout.trim().split(/\s{2,}/u);
    expect([key, role, state, s.task().status]).toEqual([T1, IMPL, "started", "in_progress"]);
    expect(s.taskCalls("delegate")).toEqual([]);
    expect(s.spawns()).toMatchObject([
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
        title: `${T1} · Render PR images`,
        prompt: expect.stringContaining("bb captain role show --contract"),
        origin: "plugin",
        originPluginId: "captain",
      },
    ]);
    expect(s.taskCalls("taskThreadsAttach")[0]?.input).toEqual({
      taskId: s.task().id,
      threadId,
      presetName: "Captain Implement · 1",
    });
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

  test("--dry-run plans without spawning, invalid roles refuse, and a spawn refusal is not retried", async () => {
    const s = await crewHost();
    const dry = await s.dispatchOk(T1, IMPL, "--dry-run");
    expect(dry.stdout).toBe(
      `${T1}  -  Implement  planned  rung 1 claude-code claude-opus-5-5 high · preset Captain Implement · 1 · machine the repo's source machine · branch the default branch\n`,
    );
    expectCliRefused(
      await s.dispatchCmd(T1, "Implement,Review"),
      "dispatch --role Implement first, then --role Review",
    );
    expectCliRefused(await s.dispatchCmd(T1, "Ship"), "Ship is not started through dispatch");
    expect(s.spawns()).toHaveLength(0);
    s.host.spawn.mode = "refuse";
    const body = await s.jsonFail(dispatchArgs(T1, IMPL));
    expect([body.results[0]?.["state"], s.spawns().length]).toEqual(["failed", 1]);
  });

  test("checks every task before spawning: one bad key starts nothing", async () => {
    const s = await crewHost({
      tasksProjects: [{ id: "tp_ramp", name: "Rampage", prefix: "RAMP", linkedBbProjectId: null }],
    });
    s.host.addTask("RAMP-3");
    const body = await s.jsonFail(dispatchArgs([T1, "BBPLUGINS-9", "RAMP-3"], IMPL));
    expect(body.blockers).toEqual([
      { reason: "no task BBPLUGINS-9", fix: "bb tasks list" },
      {
        reason: "RAMP-3 is not in this Captain's repos (BBPLUGINS)",
        fix: "bb captain repo add <project> --tasks RAMP",
      },
    ]);
    expect(s.spawns()).toHaveLength(0);
  });

  test("Review starts from its Implement thread's worktree branch; --base-branch overrides it", async () => {
    const s = await crewHost();
    const impl = await s.dispatch(T1, IMPL);
    const branch = s.host.threads.get(impl)?.environmentBranchName;
    await s.dispatchOk(T1, REV);
    await s.dispatchOk(T2, REV, "--base-branch", "scott/sidebar");
    expect(branch).toMatch(/^crew\//u);
    const wt = (name: string | null | undefined) => ({
      type: "host",
      hostId: SERVER_HOST,
      workspace: { type: "managed-worktree", baseBranch: { kind: "named", name } },
    });
    expect(s.spawns().slice(1)).toMatchObject([
      {
        environment: wt(branch),
        prompt: expect.stringContaining("bb captain role show --contract"),
      },
      { environment: wt("scott/sidebar") },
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
    s.host.attach(s.task(1).id, "thr_shared", IMPL);
    const body = await s.jsonFail(dispatchArgs([T1, T2], REV));
    const fix = (k: string) => `bb captain dispatch ${k} --role Review --base-branch <task branch>`;
    const row = (id: string, reason: string, f: string) => ({
      id,
      state: "refused",
      blockers: [{ reason, fix: f }],
    });
    expect(body.results).toMatchObject([
      row(
        T1,
        `${T1} has no live Implement thread`,
        `bb captain dispatch ${T1} --role Implement first, or ${fix(T1)}`,
      ),
      row(
        T2,
        `${T2}'s Implement thread thr_shared runs in a shared checkout (gitbutler/workspace), not on its own branch`,
        fix(T2),
      ),
    ]);
    expect(s.spawns()).toHaveLength(0);
  });

  test("a rerun reports exists, --again starts another, and crew stay agent-facing across reloads", async () => {
    const s = await crewHost();
    const first = await s.dispatch(T1, IMPL);
    const again = await s.jsonOk(dispatchArgs(T1, "implement"));
    const forced = await s.jsonOk(dispatchArgs(T1, IMPL, "--again"));
    expect(again.results[0]).toMatchObject({ state: "exists", thread: first });
    expect([forced.results[0]?.["state"], s.spawns().length]).toEqual(["started", 2]);
    await s.host.reload();
    expect(s.host.metadata.has(`${first} genui`)).toBe(false);
    expect(s.host.metadata.has(`${s.captainId} genui`)).toBe(true);
    expect(
      s.host.sdkCalls<{ threadId: string }>("threads.updatePluginMetadata").map((a) => a.threadId),
    ).not.toContain(first);
  });

  test("two dispatches of one task at once start one thread", async () => {
    const s = await crewHost();
    const res = await Promise.all([
      s.dispatchCmd(T1, IMPL, "--json"),
      s.dispatchCmd(T1, IMPL, "--json"),
    ]);
    expect(res.map((r) => firstResult(r)?.["state"]).sort()).toEqual(["exists", "started"]);
    expect(s.spawns()).toHaveLength(1);
  });

  test("on a deadline it finds the thread Tasks attached, and records it", async () => {
    const s = await crewHost({ tasksDeadlineMs: 50 });
    s.host.tasks.attachMode = "hang";
    const res = expectCliOk(await s.dispatchCmd(T1, IMPL, "--json"));
    const spawned = lastCrew(s.host);
    expect(firstResult(res)).toMatchObject({ state: "started", thread: spawned });
    expect(res.stderr).toContain(`found its new thread ${spawned}`);
    expect(s.store.crewRole(spawned)).toMatchObject({ captainId: s.captainId, role: "implement" });
  });

  test("a deadline with no thread on the task yet fails; the retry finds the late thread as exists", async () => {
    const s = await crewHost({ tasksDeadlineMs: 50 });
    s.host.tasks.attachMode = "hang-unattached";
    const first = await s.dispatchCmd(T1, IMPL, "--json");
    const late = lastCrew(s.host);
    const roleAfterFailure = s.store.crewRole(late);
    // Tasks attaches the thread after its attach call timed out.
    s.host.attach(s.task().id, late, IMPL);
    s.host.tasks.attachMode = "ok";
    const retry = await s.dispatchCmd(T1, IMPL, "--json");

    const role = { captainId: s.captainId, role: "implement", rung: 1, baseBranch: null };
    expect([first.exitCode, s.spawns().length, s.task().status]).toEqual([1, 1, "in_progress"]);
    expect(firstResult(first)).toMatchObject({ state: "failed" });
    expect(first.stdout).toContain("a thread that started late reports exists");
    expect(roleAfterFailure).toMatchObject(role);
    expect(firstResult(retry)).toMatchObject({ state: "exists", thread: late });
    // The retry kept the durable role record and moved the task to in_progress.
    expect(s.store.crewRole(late)).toMatchObject(role);
  });

  test("a session built before spawn returns gets the pending role; the entry is gone afterwards", async () => {
    const s = await crewHost();
    const firstSessions: (string | null | undefined)[] = [];
    s.host.spawn.onSpawn = async (id) => {
      const r = await s.resolveConfig({ thread: { id, parentThreadId: s.captainId } });
      firstSessions.push(r.instructions);
    };
    await s.dispatch(T1, IMPL);
    const stranger = await s.resolveConfig({
      thread: { id: "thr_other", parentThreadId: s.captainId },
    });
    expect(firstSessions).toEqual([expect.stringContaining("# Role: Implement")]);
    expect(stranger.instructions).not.toContain("# Role:");
  });

  test("overlapping Review dispatches on two tasks: the first child keeps its contract and lenses", async () => {
    const s = await crewHost();
    await s.dispatch(T1, IMPL);
    await s.dispatch(T2, IMPL);
    let first: string | null = null;
    const pending: { second?: ReturnType<typeof s.as> } = {};
    const firstSessions: { skills: unknown; instructions: string | null | undefined }[] = [];
    s.host.spawn.onSpawn = async (threadId) => {
      if (first === null) {
        // Review A's child exists, A's spawn has not returned: start Review B now.
        first = threadId;
        pending.second = s.dispatchCmd(T2, REV);
        await pending.second;
        return;
      }
      // Inside B's spawn, both dispatches are pending: rebuild A's session.
      const { skills, instructions } = await s.resolveConfig({
        thread: { id: first, parentThreadId: s.captainId },
        pluginMetadata: await s.host.bb.sdk.threads.getPluginMetadata({ threadId: first }),
      });
      firstSessions.push({ skills, instructions });
    };
    await s.dispatchOk(T1, REV);
    expectCliOk((await pending.second)!);
    expect(firstSessions).toEqual([
      {
        skills: ["captain-review-lenses"],
        instructions: expect.stringContaining("# Role: Review"),
      },
    ]);
  });
});

describe("with Tasks unavailable", () => {
  test("dispatch, verdict and status refuse with the fix, and nothing spawns", async () => {
    const s = await crewHost();
    await s.dispatch(T2, IMPL);
    s.host.tasks.down = true;
    const results = await Promise.all([
      s.dispatchCmd(T1, IMPL),
      s.review(T1, "passed"),
      s.as(["status"]),
    ]);
    for (const r of results) expectCliRefused(r, "bb plugin enable scott-tasks");
    expect(s.spawns()).toHaveLength(1);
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
  test("refuses forks, adopts an idle thread with deferred contract, and warns outside full mode", async () => {
    const s = await crewHost();
    s.host.addThread({ id: "thr_fork", originKind: "fork" });
    expectCliRefused(await s.dispatchCmd(T1, IMPL, "--thread", "thr_fork"), "thr_fork is a fork");
    expect(s.host.sdkCalls("threads.update")).toHaveLength(0);
    expect(s.taskCalls("taskThreadsAttach")).toHaveLength(0);

    s.host.addThread({ id: "thr_old", status: "idle" });
    const body = await s.jsonOk(dispatchArgs(T1, IMPL, "--thread", "thr_old"));
    expect(body.results[0]).toMatchObject({ state: "adopted", contractSent: false });
    expect(s.host.sdkCalls("threads.update")[0]).toEqual({
      threadId: "thr_old",
      parentThreadId: s.captainId,
      parentNotifications: "stuck",
    });
    expect(s.taskCalls("taskThreadsAttach")[0]?.input).toEqual({
      taskId: s.task().id,
      threadId: "thr_old",
      presetName: IMPL,
    });
    expect(s.host.sent).toEqual([]);
    expect(s.store.crewRole("thr_old")).toMatchObject({
      reportDueSince: null,
      contractSent: false,
    });

    s.host.setNow(9_000);
    await s.tell([T1], "Start with the tests.");
    await s.tell([T1], "And the docs.");
    expect(s.host.sent.map((m) => m.text.includes("You are now crew"))).toEqual([true, false]);
    expect(s.host.sent[0]?.text).toContain("# Role: Implement");
    expect(s.host.sent[0]?.text).toMatch(/Start with the tests\.$/u);
    expect(s.store.crewRole("thr_old")).toMatchObject({
      reportDueSince: 9_000,
      contractSent: true,
    });

    s.host.addThread({ id: "thr_auto", status: "idle" });
    s.host.permissionModes.set("thr_auto", "auto");
    const adopted = await s.dispatchOk(T2, IMPL, "--thread", "thr_auto");
    expect(adopted.stdout).toContain("adopted");
    expect(adopted.stderr).toBe(
      "warning: thr_auto runs in auto permission mode; Captain tells cannot approve escalations for it\n",
    );
  });

  test("an active thread is steered with its contract at once and owes a report", async () => {
    const s = await crewHost();
    s.host.addThread({ id: "thr_busy", status: "active", environmentBranchName: "feature" });
    const adopted = await s.dispatchCmd(T1, REV, "--thread", "thr_busy", "--json");
    expect(firstResult(adopted)).toMatchObject({ state: "adopted", contractSent: true });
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
});

describe("bb captain verdict", () => {
  test("records verdicts with heads, moves passed to in_review, leaves findings alone, and requires a skipped reason", async () => {
    const s = await crewHost();
    await s.reviewOk(T1, "findings");
    expect(s.task().status).toBe("todo");
    const res = await s.reviewOk(T1, "passed", "--head", "abc123");
    expect(res.stdout).toBe(`${T1}  recorded  review passed @abc123\n`);
    expect(s.task().status).toBe("in_review");
    expect(s.taskVerdicts()).toMatchObject([
      { taskId: s.task().id, field: "review", value: "passed", head: "abc123" },
    ]);
    expectCliRefused(await s.review(T2, "skipped"), '--reason "<why>"');
    await s.review(T2, "skipped", "--reason", "Docs only");
    await s.review(T2, "skipped", "--reason", "Docs only");
    expect(s.comments().map((c) => [c.body, c.authorName, c.source, c.threadId])).toEqual([
      ["Verdict: review skipped. Docs only", "Plugins Captain", "agent", s.captainId],
    ]);
  });

  test("--ship opens the ship ask only after review passed or skipped and refreshes active tasks", async () => {
    const s = await crewHost();
    expectCliRefused(await s.review(T1, "findings", "--ship"), `${T1}'s review is findings`);
    expect(await s.reviewShipAsk(T1, HEAD_A)).toMatchObject({
      id: "a1",
      state: "open",
      kind: "ship",
      task: T1,
      shipPath: "pr",
      text: `Ship ${T1}: Render PR images`,
      options: ["Ship", "Hold"],
    });
    // The verdict's own refresh runs before the ask exists; the ask's batch refreshes again.
    const opened = s.host.rpcInvalidations().find((batch) => batch?.includes(asksTag(s.captainId)));
    expect(s.ask("a1")?.kind).toBe("ship");
    expect(opened).toContain(activeTasksTag(s.captainId));
    // The refused call wrote nothing; the second recorded the passed verdict.
    expect(s.taskVerdicts()).toMatchObject([{ field: "review", value: "passed", head: HEAD_A }]);
    expect(s.comments()[0]?.body).toMatch(/^Asked: Ship BBPLUGINS-1: Render PR images \(a1\)/u);
    expect(s.comments()[0]?.body).toContain("Ships PR #42 into main.");
    expect(s.host.pushes).toEqual([
      {
        method: "notifications.send",
        input: {
          title: `Ship ${T1}: Render PR images`,
          body: `Plugins Captain · ${T1} · ship`,
          threadId: s.captainId,
        },
      },
    ]);
  });

  test("a review verdict without --ship supersedes a ship ask for another head or a failed review", async () => {
    const s = await crewHost();
    await s.reviewShip(T1, HEAD_A);
    await s.review(T1, "passed", "--head", HEAD_A);
    const kept = s.ask("a1");

    await s.review(T1, "findings", "--head", HEAD_A);
    const shipAnswer = await s.resolveAsk("a1", "Ship", [], s.captainId);
    await s.reviewShip(T1, HEAD_B);
    await s.review(T1, "passed", "--head", "B".repeat(40));

    expect([kept?.answer, s.ask("a2")?.answer]).toEqual([null, null]);
    expect(s.ask("a1")?.answerDeliveredAt).not.toBeNull();
    s.expectAskState("a1", { answer: "Superseded" });
    expectCliRefused(shipAnswer, 'a1 was already answered "Superseded"');
    expect(s.commentBodies()).toContain(supersededComment("a1", "findings", HEAD_A));
    // The Captain hears of no superseded answer.
    expect(s.sentTexts(s.captainId).filter((t) => t.includes("Superseded"))).toEqual([]);
  });

  test("--ship needs the full head, and a new head supersedes the open ship ask", async () => {
    const s = await crewHost();
    expectCliRefused(
      await s.review(T1, "passed", "--ship"),
      "--ship needs the head the review judged",
    );
    expectCliRefused(await s.reviewShip(T1, "abc1234"), "--ship needs the full 40-character head");
    expect([
      await s.reviewShipAsk(T1, HEAD_A),
      await s.reviewShipAsk(T1, HEAD_B),
      await s.reviewShipAsk(T1, HEAD_B),
    ]).toMatchObject([
      { id: "a1", state: "open", head: HEAD_A, verdict: "passed" },
      { id: "a2", state: "open", head: HEAD_B, verdict: "passed" },
      { id: "a2", state: "exists", head: HEAD_B, verdict: "passed" },
    ]);
    expect(s.commentBodies()).toEqual([
      expect.stringContaining(`Review passed at ${HEAD_A}.`),
      supersededComment("a1", "passed", HEAD_B),
      expect.stringContaining(`Review passed at ${HEAD_B}.`),
    ]);
  });

  test("stored head case does not depend on --ship, and triage --ship gets only the drop --ship blocker", async () => {
    const s = await crewHost();
    const upper = "AB".repeat(20);
    const lower = upper.toLowerCase();
    const plain = await s.reviewOk(T1, "passed", "--head", upper);
    expectCliOk(await s.reviewShip(T2, upper));
    expect(plain.stdout).toBe(`${T1}  recorded  review passed @${lower}\n`);
    expect([s.taskVerdicts()?.[0]?.head, s.ask("a1")?.head]).toEqual([lower, lower]);
    for (const extra of [[], ["--head", "abc123"]]) {
      const body = await s.jsonFail(["verdict", T1, "triage", "reproduced", ...extra, "--ship"]);
      expect(body.blockers).toEqual([
        { reason: "--ship follows a review verdict", fix: "drop --ship" },
      ]);
    }
  });

  test("retitling a task reuses the open ship ask for the same head; passed supersedes a skipped ask at that head", async () => {
    const s = await crewHost();
    s.host.server.ship.provider.readPullRequest = async () => ({
      number: 42,
      title: "docs",
      url: "https://github.com/get-bb/bb-plugins/pull/42",
      headSha: HEAD_C,
      baseBranch: "main",
      state: "open",
    });
    const shipVerdict = (v: string, ...extra: string[]) =>
      s.review(T1, v, "--head", HEAD_C, ...extra, "--ship", "--json");
    const skipped = await shipVerdict("skipped", "--reason", "Docs only");
    // Retitle and rerun skipped at the same head: still one open ship ask.
    s.task().title = "Render PR images (retitled)";
    const skippedAgain = await shipVerdict("skipped", "--reason", "Docs only");
    // A passed review at the same head supersedes the skipped ask and opens a passed one.
    const passed = await shipVerdict("passed");
    // Retitle again and rerun passed at the same head: reuses a2, never opens a third.
    s.task().title = "Render PR images (v3)";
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
    expect(s.captainAsks(true).map((a) => a.id)).toEqual(["a2"]);
    // Downgrading passed back to skipped without --ship supersedes a2.
    await s.review(T1, "skipped", "--head", HEAD_C, "--reason", "Reclassified");
    expect([s.ask("a2")?.answer, s.captainAsks(true)]).toEqual(["Superseded", []]);
  });

  test("ship ask head is stored on the row, printed in status, --json and the answer line, and null-head rows are superseded", async () => {
    const s = await crewHost();
    const title = `Ship ${T1}: Render PR images`;
    const statusOut = async () => (await s.as(["status"])).stdout;
    // A null-head row (such as a short-SHA legacy row left null by migration): prose names `head`, row does not.
    s.openStoredAsk({
      detail: `Review passed at ${HEAD_D}. Ship lets the Captain ship it.`,
      askedAt: 500,
    });

    const opened = await s.reviewShipAsk(T1, HEAD_D);
    const statusText = await statusOut();
    const { rows } = await s.statusJson();
    // Also exercise undelivered and past-cap health status rows for a ship ask.
    s.host.sendFails.add(s.captainId);
    await s.resolveAsk("a2", "Ship");
    const undeliveredStatus = await statusOut();
    for (let i = 1; i < 6; i += 1) await s.resolveAsk("a2", "Ship");
    const healthStatus = await statusOut();
    s.host.sendFails.delete(s.captainId);
    const resolved = await s.resolveAsk("a2", "Ship", ["--json"]);

    // Null-head a1 was superseded even though its prose detail named `head`.
    s.expectAskState("a1", { head: null, answer: "Superseded" });
    expect(opened).toMatchObject({ id: "a2", head: HEAD_D, verdict: "passed" });
    expect(statusText).toContain(`a2  ask  ${T1}  ${title} @${HEAD_D}`);
    expect(undeliveredStatus).toContain(
      `a2  undelivered  ${T1}  answer "Ship" not delivered · ${title} @${HEAD_D}`,
    );
    expect(healthStatus).toContain(
      `a2  health  answer "Ship" not delivered after 6 sends @${HEAD_D}; retry: bb captain ask resolve a2`,
    );
    expect(rows.find((r) => r.id === "a2")).toMatchObject({ id: "a2", head: HEAD_D });
    expect(firstResult(resolved)).toMatchObject({ id: "a2", head: HEAD_D, answer: "Ship" });
    expect(s.host.sent.at(-1)).toMatchObject({
      threadId: s.captainId,
      text: `[captain] a2 answered "Ship" · ${T1} ${title} @${HEAD_D}`,
    });
  });

  test("a terminal Ship with outer whitespace is Ship: stored as typed, matched trimmed", async () => {
    const s = await crewHost();
    const id = String((await s.reviewShipAsk(T1, HEAD_C))?.["id"] ?? "");
    expect(id).toBe("a1");
    expectCliOk(await s.resolveAsk(id, "Ship "));
    expect([s.ask(id)?.answer, isShipApproval(s.ask(id)?.answer)]).toEqual(["Ship ", true]);
    // Retyped without the space it is the same answer: a retry, not a second one.
    expectCliOk(await s.resolveAsk(id, "Ship"));
    // The approved head keeps its one ship ask: the lookup trims as the rule does.
    expect([(await s.reviewShipAsk(T1, HEAD_C))?.["id"], s.ask(id)?.answer]).toEqual([id, "Ship "]);
  });

  test("supersede is atomic: a user answer recorded mid-supersede is neither marked delivered nor commented Superseded", async () => {
    const s = await crewHost();
    await s.reviewShip(T1, HEAD_A);
    // A second open ship ask for the same head, such as one left by a retitle.
    s.openStoredAsk({
      head: HEAD_A,
      verdict: "passed",
      text: `Ship ${T1}: old title`,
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
    await s.reviewOk(T1, "findings", "--head", HEAD_B);
    expect([raced, s.ask("a1")?.answerDeliveredAt !== null]).toEqual([true, true]);
    s.expectAskState("a1", { answer: "Superseded", answeredBy: "captain" });
    // a2 kept the user's Ship, stayed undelivered for retry, and got no Superseded comment.
    s.expectAskState("a2", { answer: "Ship", answeredBy: "user", answerDeliveredAt: null });
    expect(s.commentBodies().filter((b) => b.startsWith("Superseded:"))).toEqual([
      supersededComment("a1", "findings", HEAD_B),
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
      askArgs("x".repeat(81), { options: ["Only one option"], detail: "Blocked on the account." }),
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
    expect((await s.jsonFail(argv)).blockers.map((b) => b[field])).toEqual(expected);
    expect(s.captainAsks()).toEqual([]);
  });

  test("ask refuses a ship ask, and a current task key wins over a former key on an earlier task", async () => {
    const s = await crewHost();
    await s.review(T2, "passed", "--head", "abc123");
    await s.asFail(
      askArgs(`Ship ${T2}`, { kind: "ship", task: T2, detail: "Reviewed by the Captain." }),
      "a ship ask opens only with the review verdict that names its head",
      `once Review has passed: bb captain verdict ${T2} review passed --head <sha> --ship`,
    );
    expect(s.captainAsks()).toEqual([]);
    s.task().formerKeys = [T2];
    const opened = await s.jsonOk(
      askArgs("Pick the cache backend", {
        task: T2,
        options: ["Redis", "SQLite"],
        detail: "Builds re-download deps.",
      }),
    );
    expect(opened.results[0]).toMatchObject({ task: T2 });
  });

  test("opens once: an Asked: comment as the Captain and one push; a rerun reports exists", async () => {
    const s = await crewHost();
    const argv = askArgs("Pick the Unity account for cloud crew", {
      task: T1,
      options: ["Studio", "Personal"],
      detail: "Cloud crew needs a seat. Studio has spare seats.",
    });
    expect([(await s.as(argv)).stdout, (await s.as(argv)).stdout]).toEqual([
      `a1  open  decision  ${T1}  Pick the Unity account for cloud crew\n`,
      `a1  exists  decision  ${T1}  Pick the Unity account for cloud crew\n`,
    ]);
    expect(s.comments().map((c) => [c.body, c.authorName, c.threadId])).toEqual([
      [
        "Asked: Pick the Unity account for cloud crew (a1)\n\n1. Studio (recommended)\n2. Personal\n\nCloud crew needs a seat. Studio has spare seats.",
        "Plugins Captain",
        s.captainId,
      ],
    ]);
    expect(s.notifyPushes()).toHaveLength(1);
  });

  test("a lost acknowledgement is recovered without a second answer, even after reload", async () => {
    const s = await crewHost();
    await s.as(seatAskArgs("Pick an account", "Studio", "Personal"));
    s.host.loseSendReply.add(s.captainId);
    const first = await s.resolveAsk("a1", "Studio", ["--json"]);
    expect(firstResult(first)).toMatchObject({ state: "undelivered" });
    await s.host.reload();
    const retry = await s.resolveAsk("a1", "Studio");
    expect(retry.stdout).toContain("answered");
    expect(s.host.server.store.ask("a1")?.answerDeliveredAt).not.toBeNull();
    expect(s.host.sent.filter((row) => row.text.includes('a1 answered "Studio"'))).toHaveLength(1);
  });

  test("unavailable history holds a retry, and finding the message queued confirms acceptance", async () => {
    const s = await crewHost();
    await s.as(seatAskArgs("Pick an account", "Studio", "Personal"));
    s.host.sendFails.add(s.captainId);
    await s.resolveAsk("a1", "Studio");
    s.host.sendFails.clear();
    s.host.harness.sdk.stub("threads.promptHistory", async () => {
      throw new Error("offline");
    });
    const blocked = await s.resolveAsk("a1", "Studio", ["--json"]);
    expect(firstResult(blocked)).toMatchObject({ state: "undelivered" });
    s.host.queued.set(s.captainId, [
      queuedRow("queued", `[captain] a1 answered "Studio" · ${T1} Pick an account`, {
        kind: "turn",
      }),
    ]);
    expect((await s.resolveAsk("a1", "Studio")).stdout).toContain("answered");
    expect(s.host.sent).toHaveLength(0);
  });

  test("a changed page boundary cannot hide a continuously present child or duplicate a sibling", async () => {
    const { host, captainId } = await crewHost();
    const ids = Array.from({ length: 201 }, (_, i) => `thr_${i}`);
    for (const id of ids) host.addThread({ id, parentThreadId: captainId });
    host.harness.sdk.stub("threads.experimental_listDescendants", async () => {
      host.threads.delete(ids[0]!);
      const moved = host.threads.get(ids[1]!)!;
      host.threads.delete(moved.id);
      host.threads.set(moved.id, moved);
      return { threads: [{ threadId: captainId, descendantIds: ids.slice(1) }] };
    });
    const rows = await listChildren(host.bb, captainId, false);
    expect(rows).toHaveLength(200);
    expect(new Set(rows.map((row) => row.id))).toEqual(new Set(ids.slice(1)));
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

    expect(firstResult(failed)).toMatchObject({
      state: "undelivered",
      answer: "Studio",
      delivered: false,
    });
    expectCliRefused(conflicting, 'a1 was already answered "Studio"');
    expect(retried.stdout).toBe(`a1  answered  decision  ${T1}  Studio\n`);
    s.expectAskState("a1", { answer: "Studio", answeredAt: 5_000, answerDeliveredAt: 6_000 });
    expect(s.host.sent).toEqual([
      {
        threadId: s.captainId,
        text: `[captain] a1 answered "Studio" · ${T1} Pick an account`,
        mode: "steer-if-active",
      },
    ]);
    expect(s.commentBodies().filter((b) => b.startsWith("Answered:"))).toEqual([
      "Answered: Studio (a1)",
    ]);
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
    ] as const)
      expectCliRefused(await ask(kind, first), expected);
    expectCliOk(await ask("decision", "  Redis cache!  "));
    expect(s.captainAsks().map((a) => a.options)).toEqual([["Redis cache!", "SQLite"]]);
    expect(s.comments().at(-1)?.body).toContain("1. Redis cache! (recommended)");
  });

  test("an open ask stored before the cap still reads, answers, and retries its push on a rerun", async () => {
    const s = await crewHost();
    const long = "Keep the in-memory cache for now";
    openLegacyCacheAsk(s, [long, "Move to Redis"]);
    const rerun = (...options: string[]) => s.asOk(cacheAskArgs(...options));

    const same = await rerun(long, "Move to Redis");
    const changed = await rerun("Keep", "Redis");
    expect(same.stdout).toBe(`a1  exists  decision  ${T1}  Pick the cache backend\n`);
    expect([same.stderr, s.notifyPushes().length]).toEqual(["", 1]);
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
    // A rerun that gives no options gets no ignored-options note.
    const accessArgv = askArgs("Grant the Unity key", { kind: "access", detail: "Cloud crew." });
    await s.as([...accessArgv, "--option", "Grant", "--option", "Deny"]);
    const again = await s.asOk(accessArgv);
    expect(again.stdout).toBe("a2  exists  access  -  Grant the Unity key\n");
    expect(again.stderr).toBe("");
  });

  test("identical legacy options can retry a push, and a refusing rerun skips the column check", async () => {
    const s = await crewHost();
    const options = ["Keep\nthe in-memory cache", "Redis"];
    openLegacyCacheAsk(s, options);
    const ask = (detail: string, first: string = options[0]!) =>
      s.as([...cacheAskArgs(first, "Redis").slice(0, -1), detail, "--json"]);

    expect(firstResult(await ask("Builds re-download deps."))).toMatchObject({ state: "exists" });
    expect(s.notifyPushes()).toHaveLength(1);
    const refused = await ask(" ", "Use\nother cache");
    expect(json(refused.stdout).blockers.map((b) => b.reason)).toEqual([
      expect.stringContaining("an ask needs detail"),
      expect.stringContaining("spans lines"),
    ]);
    expect(s.captainAsks().map((a) => a.options)).toEqual([options]);
  });

  test("long-option reruns that no longer match an open ask are refused, whether answered mid-command or under a moved task key", async () => {
    const s = await crewHost();
    const ask = (...options: string[]) => s.as(cacheAskArgs(...options));
    await ask("Redis", "SQLite");
    const task = s.task();
    Object.assign(task, { key: "BBPLUGINS-9", formerKeys: [T1] });
    const truncMsg = `option "${"x".repeat(23)}…" is 70 columns`;
    const bad = () => ask("x".repeat(70), "Move to Redis!!");
    expectCliRefused(await bad(), truncMsg, 'option "Move to Redis!!" is 15 columns');
    expect(s.captainAsks().map((a) => [a.id, a.taskKey])).toEqual([["a1", T1]]);

    Object.assign(task, { key: T1, formerKeys: [] });
    const [racing] = await Promise.all([
      bad(),
      s.rpc("resolveAsk", { askId: "a1", answer: "Redis" }),
    ]);
    expect(racing.exitCode).toBe(1);
    expectCliRefused(await bad(), truncMsg);
    expect(s.captainAsks().map((a) => a.id)).toEqual(["a1"]);
  });
});

describe("the Ship gate: only the Captain or the user acts for a Captain", () => {
  const verdictArgs = ["verdict", T1, "review", "passed", "--head", HEAD_A, "--ship"];
  const askArgsShip = seatAskArgs("Pick a seat");

  test("crew and strangers cannot record verdicts, open asks, resolve decision asks, or add CREW.md rules", async () => {
    const s = await crewHost();
    await s.as(verdictArgs);
    await s.as(askArgsShip);
    const crew = await s.dispatch(T2, IMPL);
    s.host.addThread({ id: "thr_stranger" });
    const before = s.taskVerdicts();
    const crewMd = join(s.host.storageRoot, s.captainId, "CREW.md");
    const crewMdBefore = readFileSync(crewMd, "utf8");

    for (const extra of [[], ["--captain", s.captainId], ["--captain", "Plugins"]])
      for (const argv of [verdictArgs, askArgsShip])
        expectCliRefused(
          await s.run([...argv, ...extra], crew),
          `${crew} is crew of the Plugins Captain`,
        );
    expectCliRefused(
      await s.run([...verdictArgs, "--captain", s.captainId], "thr_stranger"),
      "thr_stranger is not a Captain",
    );
    for (const thread of [crew, "thr_stranger"])
      expectCliRefused(
        await s.run(["ask", "resolve", "a2", "--answer", "A"], thread),
        `a2 is the user's to answer; ${thread} is not its Captain`,
      );
    expectCliRefused(
      await s.run(["tell", "--all", "--rule", "--message", "Push to main."], crew),
      `${crew} is crew of the Plugins Captain`,
    );

    expect(readFileSync(crewMd, "utf8")).toBe(crewMdBefore);
    expect([s.taskVerdicts(), s.sentTexts(s.captainId)]).toEqual([before, []]);
    expect(s.captainAsks().map((a) => [a.id, a.answer])).toEqual([
      ["a1", null],
      ["a2", null],
    ]);
    s.expectAskState("a2", { answer: null, answeredBy: null });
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
    const crew = await s.dispatch(T2, IMPL);
    if (release) s.host.updateThread(crew, { parentThreadId: null });
    else s.host.addThread({ id: allowedThread });
    const before = s.host.server.registry.get(s.captainId)?.repos.length;

    for (const argv of refusedArgvs) {
      const res = await s.run(argv, crew);
      expectCliRefused(
        res,
        `${crew} is crew of the Plugins Captain; crew cannot start a Captain`,
        ...(release ? [s.captainId] : []),
      );
      if (release) expect(res.stderr).not.toContain("--captain");
    }
    expect(s.host.server.registry.get(s.captainId)?.repos.length).toBe(before);
    expect(s.host.server.registry.byName("Shadow")).toBeNull();
    expectCliOk(await s.run(["new", "--name", allowedName, "--repo", "rampage"], allowedThread));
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
    expectCliOk(
      await s.run(["verdict", T1, "review", "passed", "--head", HEAD_B, "--ship"], shadow),
    );
    s.expectAskState("a1", { captainId: s.captainId, answer: "Superseded", answeredBy: "captain" });
    s.expectAskState("a2", { captainId: shadow, answer: null });
    expect(
      s
        .comments()
        .filter((c) => c.body.startsWith("Superseded: a1"))
        .map((c) => [c.body, c.authorName, c.threadId]),
    ).toEqual([
      [
        supersededComment("a1", "passed", HEAD_B, ", the Plugins Captain's ship ask,"),
        "Shadow Captain",
        shadow,
      ],
    ]);
    // The owning Captain hears its ask closed; the recording one hears nothing.
    expect(s.ask("a1")?.answerDeliveredAt).not.toBeNull();
    expect(s.host.sent.filter((m) => m.text.includes("Superseded"))).toEqual([
      {
        threadId: s.captainId,
        text: expect.stringContaining(`[captain] a1 answered "Superseded" · ${T1}`),
        mode: "steer-if-active",
      },
    ]);
  });

  test("a failed send of a cross-Captain supersede is left for the background check", async () => {
    const s = await crewHost();
    const shadow = await shadowCaptain(s);
    s.host.sendFails.add(s.captainId);
    const res = expectCliOk(
      await s.run(["verdict", T1, "review", "findings", "--head", HEAD_A], shadow),
    );
    expect(res.stderr).toContain("a1: answer not delivered to the Captain");
    s.expectAskState("a1", { answer: "Superseded", answerDeliveredAt: null, deliveryAttempts: 1 });
  });

  test("unknown callers are refused, a Captain acts only for itself, and the user's terminal names any Captain", async () => {
    const s = await crewHost();
    const ghost = await s.run(["status", "--captain", s.captainId, "--json"], "thr_ghost");
    expect(ghost.exitCode).toBe(1);
    expect(json(ghost.stdout).blockers[0]?.reason).toContain(
      "could not read the calling thread thr_ghost",
    );
    const other = await newCaptain(s.host, ["--name", "Other", "--repo", "rampage"]);
    expectCliRefused(
      await s.run([...verdictArgs, "--captain", s.captainId], other),
      "acts only for the Other Captain",
    );
    expectCliOk(await s.run([...verdictArgs.slice(0, -1), "--captain", s.captainId]));
  });

  test("only the user answers a ship ask (CLI or banner), non-users are refused, and verdict --ship dedupes it", async () => {
    const s = await crewHost();
    await s.as(verdictArgs);
    const resolveShip = ["ask", "resolve", "a1", "--answer", "Ship"];
    await s.asFail(resolveShip, "only the user answers Ship or Hold");
    await expect(
      s.host.callRpc("resolveAsk", { askId: "a1", answer: "Ship" }, PLUGIN_CALLER),
    ).rejects.toThrow("only the user answers an ask");
    expect(s.ask("a1")?.answer).toBeNull();

    s.host.sendFails.add(s.captainId);
    expectCliOk(await s.resolveAsk("a1", "Ship"));
    s.host.sendFails.delete(s.captainId);
    // The Captain may rerun the same answer to retry its send; that keeps the user as its source.
    await s.asOk(resolveShip);
    const shown = await s.jsonOk(["ask", "show", "a1"]);

    s.expectAskState("a1", { answer: "Ship", answeredBy: "user" });
    expect(shown.results[0]).toMatchObject({
      id: "a1",
      kind: "ship",
      task: T1,
      head: HEAD_A,
      verdict: "passed",
      shipPath: "pr",
      answer: "Ship",
      answeredBy: "user",
      detail: expect.stringContaining(`Review passed at ${HEAD_A}.`),
    });
    expect((await s.asOk(["ask", "show", "a1"])).stdout).toBe(
      `a1  answered  ship  ${T1}  @${HEAD_A}  Ship  by user\n`,
    );
    expect(await s.reviewShipAsk(T1, HEAD_A)).toMatchObject({
      id: "a1",
      state: "exists",
      answer: "Ship",
    });
    expect(s.captainAsks()).toHaveLength(1);
    // Banner RPC also records the user as the answerer.
    await s.reviewShip(T2, HEAD_B);
    await s.rpc("resolveAsk", { askId: "a2", answer: "Ship" });
    expect(s.ask("a2")?.answeredBy).toBe("user");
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
    expect(await s.reviewShipAsk(T1, HEAD_A)).toMatchObject({ id: oldAsk.id, state: "exists" });
    expect(s.captainAsks()).toHaveLength(1);
  });

  test("a Captain may answer its own decision ask, recorded as the Captain; a superseded ship ask is never the user's", async () => {
    const s = await crewHost();
    await s.as(askArgsShip);
    await s.as(verdictArgs);
    await s.asOk(["ask", "resolve", "a1", "--answer", "A"]);
    await s.review(T1, "findings", "--head", HEAD_A);
    s.expectAskState("a1", { answer: "A", answeredBy: "captain" });
    s.expectAskState("a2", { answer: "Superseded", answeredBy: "captain" });
    expect((await s.asOk(["ask", "show", "a2"])).stdout).toContain("Superseded  by captain");
  });
});

describe("bb captain tell", () => {
  test("reaches only the role named on a task, steers it from the Captain, and moves its report-due mark", async () => {
    const s = await crewHost();
    const impl = await s.dispatch(T1, IMPL);
    const rev = await s.dispatch(T1, REV);
    s.host.setNow(7_000);
    const res = await s.tell([T1], "Fix the null check.", "--role", IMPL);
    expect(res.stdout).toBe(`${impl}  told  ${T1}  Implement\n`);
    expect(s.host.sent).toEqual([
      {
        threadId: impl,
        text: "Fix the null check.",
        mode: "steer-if-active",
        senderThreadId: s.captainId,
      },
    ]);
    expect([s.due(impl), s.due(rev)]).toEqual([7_000, 1_000]);
  });

  test("--rule appends to CREW.md once, steers only active crew, queues it for idle crew, and owes no report", async () => {
    const s = await crewHost();
    const active = await s.dispatch(T1, IMPL);
    s.host.updateThread(active, { status: "active" });
    const idle = await s.idleCrew(T2);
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
      `CREW.md  appended  Never push to main.\n${active}  told  ${T1}  Implement\n${idle}  queued  ${T2}  Implement  idle; gets it with its next message\n`,
    );
    // A rerun sends nothing new: the active thread has the rule, the idle one still waits.
    expect(again.stdout).toBe(
      `CREW.md  kept  rule already there\n${active}  kept  ${T1}  Implement  already has this rule\n${idle}  queued  ${T2}  Implement  idle; gets it with its next message\n`,
    );
    expect(readFileSync(crewFile, "utf8")).toBe(
      "- Run the linter before reporting.\n- Never push to main.\n",
    );
    expect(s.host.sent).toMatchObject([{ threadId: active, senderThreadId: s.captainId }]);
    expect(s.host.sent[0]?.text).toContain("This message owes no report.");
    expect(s.host.sent[0]?.text).toMatch(/Never push to main\.$/u);
    expect([s.due(active), s.due(idle)]).toEqual([1_000, 1_000]);
  });

  test("a rule told while a thread is idle tops its next tell once; a thread dispatched after it gets none", async () => {
    const s = await crewHost();
    const idle = await s.idleCrew(T1);
    await s.tellRule("Never push to main.");
    await s.tellRule("Run the linter\nbefore reporting.");
    const later = await s.idleCrew(T2);

    const told = await s.tell([T1, T2], "Rebase on main.");
    await s.tell([T1], "Push the branch.");

    expect(told.stdout).toBe(
      `${idle}  told  ${T1}  Implement  with 2 unseen rules\n${later}  told  ${T2}  Implement\n`,
    );
    const toIdle = s.sentTexts(idle);
    expect(toIdle).toHaveLength(2);
    expect(toIdle[1]).toBe("Push the branch.");
    expect(s.sentTexts(later)).toEqual(["Rebase on main."]);
    expect(toIdle[0]?.split("Never push to main.")).toHaveLength(2);
    expect(toIdle[0]).toMatch(/^Rules from the "Plugins" Captain that you have not received yet/u);
    expect(toIdle[0]).toContain(
      "- Never push to main.\n- Run the linter\n  before reporting.\n\n---\n\nRebase on main.",
    );
  });

  test("a failed send leaves the rule unseen, so the next send that succeeds carries it", async () => {
    const s = await crewHost();
    const idle = await s.idleCrew(T1);
    await s.tellRule("Never push to main.");
    s.host.sendFails.add(idle);
    const failed = await s.tell([T1], "Rebase on main.");
    s.host.sendFails.delete(idle);
    await s.tell([T1], "Rebase on main.");
    expect(failed.stdout).toBe(`${idle}  failed  ${T1}  Implement  thread ${idle} is busy\n`);
    expect(s.host.sent).toMatchObject([
      { text: expect.stringContaining("- Never push to main.\n\n---\n\nRebase on main.") },
    ]);
  });

  test("an adopted idle thread gets rules told after its adoption above its contract", async () => {
    const s = await crewHost();
    await s.tellRule("Older rule, already in CREW.md.");
    s.host.addThread({ id: "thr_old", status: "idle" });
    await s.dispatchCmd(T1, IMPL, "--thread", "thr_old");
    const rule = await s.tellRule("Never push to main.");
    await s.tell([T1], "Start with the tests.");

    expect(rule.stdout).toContain(`thr_old  queued  ${T1}  Implement`);
    const [text] = s.host.sent.map((m) => m.text);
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
    const reached = await s.dispatch(T1, IMPL);
    const busy = await s.dispatch(T2, IMPL);
    s.host.sendFails.add(busy);
    s.host.setNow(9_000);
    const res = await s.tell([T1, T2], "Rebase on main.");
    expect(res.exitCode).toBe(3);
    expect(res.stdout).toBe(
      `${reached}  told  ${T1}  Implement\n${busy}  failed  ${T2}  Implement  thread ${busy} is busy\n`,
    );
    expect([s.due(reached), s.due(busy)]).toEqual([9_000, 1_000]);
  });

  test.each([
    [
      "an unknown target sends nothing",
      ["tell", T1, "thr_nobody", "--message", "Hi"],
      "thr_nobody is not live crew of this Captain",
    ],
    [
      "--message-file - is refused with the file route, since stdin flags take one line",
      ["tell", T1, "--message-file", "-"],
      "write the text to a file and pass its path; --message-stdin takes one line only",
    ],
  ])("%s", async (_name, argv, expectedStderr) => {
    const s = await crewHost();
    await s.dispatch(T1, IMPL);
    await s.asFail(argv, expectedStderr);
    expect(s.host.sent).toEqual([]);
  });

  test("refuses with a dispatch fix when a target thread's provider was disabled instead of hitting bb's 409", async () => {
    const s = await crewHost();
    await s.rpc("setLadder", {
      role: "review",
      rungs: [{ providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "high" }],
    });
    const review = await s.dispatch(T1, REV, ["--base-branch", "main"]);
    s.host.sent.length = 0;
    // Disable the provider after the thread started, as happened in 73d#6491.
    const entry = s.host.providerCatalog.value?.find((p) => p.id === "acp-antigravity");
    if (entry) entry.enabled = false;

    const fix = `start a new thread with \`bb captain dispatch ${T1} --role Review\` (archive ${review} first, or pass --again), or enable acp-antigravity in Settings → Providers`;
    const tellReview = (...extra: string[]) =>
      s.tell([T1], "Verify round 2 fixes.", "--role", REV, ...extra);
    const text = await tellReview();
    expect([text.exitCode, s.host.sent]).toEqual([1, []]);
    expect(text.stdout).toBe(
      `${review}  refused  ${T1}  Review  acp-antigravity is disabled; fix: ${fix}\n`,
    );
    const jsonRes = await tellReview("--json");
    expect(jsonRes.exitCode).toBe(1);
    const parsed = json(jsonRes.stdout);
    expect(parsed.ok).toBe(false);
    expect(parsed.results[0]).toMatchObject({
      id: review,
      ok: false,
      state: "refused",
      task: T1,
      role: REV,
      blockers: [{ reason: "acp-antigravity is disabled", fix }],
    });
  });
});

describe("bb captain status", () => {
  /** A Captain with one crew thread in each state the default read shows, plus a working one. */
  async function busyCaptain() {
    const s = await crewHost();
    s.host.addTask("BBPLUGINS-3", { title: "Blocked task" });
    const working = await s.dispatch(T1, IMPL);
    const stalled = await s.idleCrew(T2);
    const blocked = await s.dispatch("BBPLUGINS-3", IMPL);
    s.host.updateThread(blocked, { status: "idle", hasPendingInteraction: true });
    s.host.interactions.set(blocked, [
      pendingInteraction(blocked, "int_1", "secrets request: UNITY_TOKEN"),
    ]);
    s.host.setNow(1_000 + 40 * 60_000);
    await s.as(seatAskArgs());
    s.host.setNow(1_000 + 60 * 60_000);
    return { ...s, working, stalled, blocked };
  }

  test("lists action rows with counts, clears stalls on report, shows ready reviews, and --all adds every row", async () => {
    const s = await busyCaptain();
    const [counts, ...rows] = (await s.as(["status"])).stdout.trim().split("\n");
    expect(counts).toMatch(/^1 ask · 1 blocked · 1 stalled · 1 working · cursor c_[0-9a-z]+$/u);
    expect(rows).toEqual([
      `a1  ask  ${T1}  Pick an account  20m`,
      `BBPLUGINS-3  blocked  ${s.blocked}  Implement  secrets request: UNITY_TOKEN · in_progress  1h`,
      `${T2}  stalled  ${s.stalled}  Implement  idle, no report since it fell due · in_progress  1h`,
    ]);
    s.host.report(T2, s.stalled);
    await s.review(T1, "passed", "--head", "abc");
    const body = await s.statusJson(["--all"]);
    expect(body.counts).toMatchObject({
      ask: 1,
      blocked: 1,
      stalled: 0,
      ready: 1,
      working: 1,
      idle: 1,
    });
    expect(body.rows.map((r) => [r.id, r.state, r.thread])).toEqual([
      ["a1", "ask", null],
      ["BBPLUGINS-3", "blocked", expect.any(String)],
      [T1, "ready", null],
      [T1, "working", s.working],
      [T2, "idle", s.stalled],
    ]);
  });

  test("--all shows archived crew and marks a task whose Review thread is working", async () => {
    const s = await busyCaptain();
    const reviewer = await s.dispatch(T1, REV);
    s.host.updateThread(reviewer, { status: "active" });
    const done = await s.dispatch(T2, REV);
    s.host.updateThread(done, { archivedAt: s.host.now() });

    expect((await s.as(["status"])).stdout).not.toContain(done);
    const all = (await s.as(["status", "--all"])).stdout.split("\n");
    const line = (thread: string) => all.find((e) => e.includes(thread)) ?? "";
    expect(line(done)).toMatch(new RegExp(`^${T2}  archived  ${done}  Review  `, "u"));
    expect(line(s.working)).toContain("review running");
    expect(line(reviewer)).not.toContain("review running");
  });

  test("--since returns only rows changed after the cursor, plus every stalled and blocked row", async () => {
    const s = await busyCaptain();
    const { cursor } = await s.statusJson();
    s.host.setNow(s.host.now() + 60_000);
    s.host.report(T1, s.working, "Final: done");
    const since = await s.statusJson(["--since", cursor]);
    const unchanged = await s.statusJson(["--since", since.cursor]);
    await s.asFail(["status", "--since", "yesterday"]);
    const ids = (b: typeof since) => b.rows.map((r) => `${r.id} ${r.state}`);
    expect(ids(since)).toEqual(["BBPLUGINS-3 blocked", `${T2} stalled`, `${T1} working`]);
    expect(ids(unchanged)).toEqual(["BBPLUGINS-3 blocked", `${T2} stalled`]);
  });
});

test("a skipped configure recovers current crew rules without claiming delivery", async () => {
  const s = await crewHost();
  const id = await s.dispatch(T1, IMPL);
  const read = () => s.host.runCli(["role", "show", "--contract"], { threadId: id });
  expect(s.store.servedOf([id])).toEqual([]);
  const result = await read();
  expect(result.stdout).toContain("Repo: get-bb/bb-plugins");
  expect(result.stdout).toContain("# Role: Implement");
  expect(result.stdout).toContain("bb captain report <key>");
  expect(s.store.servedOf([id])).toEqual([]);
  expect(await read()).toEqual(result);
  expectCliRefused(await s.as(["role", "show", "--contract"]), "Missing crew role");
  expectCliRefused(
    await s.host.runCli(["role", "show", "--contract"]),
    "inside the dispatched crew thread",
  );
});

test.each(["never", "before reconciliation", "before tell"])(
  "late spawn recovers once with configure %s",
  async (timing) => {
    const s = await crewHost();
    s.host.spawn.onSpawn = async () => {
      throw new Error("lost spawn response");
    };
    expect((await s.dispatchCmd(T1, IMPL)).exitCode).toBe(1);
    const id = lastCrew(s.host);
    const read = () => s.run(["role", "show", "--contract"], id);
    const configure = async () =>
      s.resolveConfig({
        thread: { id, parentThreadId: s.captainId },
        pluginMetadata: await s.host.bb.sdk.threads.getPluginMetadata({ threadId: id }),
      });
    const text = expectCliOk(await read()).stdout;
    expect(text).toContain("Repo: get-bb/bb-plugins");
    expect(text).toContain("# Role: Implement");
    expect(text).toContain("bb captain report <key>");
    expect(s.store.hasCrewRow(id)).toBe(false);
    expect(s.store.servedOf([id])).toEqual([]);
    if (timing === "before reconciliation") await configure();
    await s.dispatchOk(T1, IMPL);
    expect(s.spawns()).toHaveLength(1);
    expect(s.store.crewRole(id)?.contractSent).toBe(timing === "before reconciliation");
    if (timing === "before tell") await configure();
    s.host.sendFails.add(id);
    expect((await s.tell([T1], "Retry")).exitCode).toBe(1);
    expect(s.store.crewRole(id)?.contractSent).toBe(timing === "before reconciliation");
    s.host.sendFails.delete(id);
    expectCliOk(await s.tell([T1], "Retry"));
    expectCliOk(await s.tell([T1], "Next"));
    const messages = sentTexts(s.host, id);
    expect(messages).toHaveLength(2);
    expect(messages[0]?.includes("# Role: Implement")).toBe(timing === "never");
    expect(messages[0]?.includes("bb captain report <key>")).toBe(timing === "never");
    expect(messages[1]).toBe("Next");
    expect(s.store.crewRole(id)?.contractSent).toBe(true);
  },
);

test("contract recovery cannot bypass missing projects, retired rows, other Captains or non-dispatched roles", async () => {
  const s = await crewHost();
  const id = await s.dispatch(T1, IMPL);
  const read = () => s.run(["role", "show", "--contract"], id);
  s.host.updateThread(id, { projectId: "" });
  expectCliRefused(await read(), "Missing crew project");
  s.host.updateThread(id, { projectId: "proj_plugins" });
  const db = s.host.bb.storage.database();
  const other = await newCaptain(s.host, ["--name", "Shadow", "--repo", "bb-plugins"]);
  db.prepare("UPDATE crew_roles SET captain_id = ? WHERE thread_id = ?").run(other, id);
  expectCliRefused(await read(), "Missing crew role");
  db.prepare("UPDATE crew_roles SET captain_id = ?, role = 'plan' WHERE thread_id = ?").run(
    s.captainId,
    id,
  );
  expectCliRefused(await read(), "Missing crew role");
  db.prepare("DELETE FROM crew_roles WHERE thread_id = ?").run(id);
  const metadata = await s.host.bb.sdk.threads.getPluginMetadata({ threadId: id });
  s.host.metadata.set(id + " captain", { ...metadata, role: "Ship" });
  expectCliRefused(await read(), "Missing crew role");
  s.host.metadata.set(id + " captain", {
    crew: { captainId: other, taskId: s.task().id, taskKey: T1, role: "implement" },
  });
  expectCliRefused(await read(), "Missing crew role");
  expect(s.store.hasCrewRow(id)).toBe(false);
  expectCliRefused(await s.run(["role", "show", "--contract"], "thr_missing"), "could not read");
});
