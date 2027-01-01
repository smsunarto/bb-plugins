import { run } from "../../test/run.ts";
import { describe, expect, test } from "vite-plus/test";
import { buildSeedPrompt } from "./spawn.ts";
import {
  writeDrive,
  captainSession,
  crewSpawns,
  expectCliOk,
  failRateLimit as failRateLimitBase,
  lastCrew,
  MAC_HOST,
  sentTo,
  setRole,
  sleep,
  type CaptainHost,
} from "../../test/test-host.ts";

const repoOf = (bbProjectId: string) => ({
  bbProjectId,
  linearOrganizationId: null,
  linearTeamId: null,
  linearTeamKey: null,
});

describe("crew seed prompt and title", () => {
  test("buildSeedPrompt formats sections with required report-back contract", () => {
    expect(
      buildSeedPrompt({
        role: "implement",
        task: {
          key: "TASK-1",
          title: "Delegate work",
          description: "Implement **preset-driven** delegation.\n\nKeep the prompt useful.",
        },
        project: { native: { captainId: "thr_captain", repo: repoOf("proj_tasks") } },
        subtasks: [{ key: "TASK-2", title: "Add focused tests", status: "in_progress" }],
        attachments: [{ id: "01J00000000000000000000006", fileName: "delegation-notes.md" }],
        recentComments: [
          {
            authorName: "Sawyer",
            kind: "user",
            body: "Preserve the existing domain path.",
            createdAt: "2026-07-15T17:02:00.000Z",
          },
          {
            authorName: "Worker",
            kind: "agent",
            body: "The schema study is complete.",
            createdAt: "2026-07-15T17:03:00.000Z",
          },
        ],
        reportContract: "Report with bb captain report TASK-1; start with Final: or Blocked:.",
        presetInstructions: "Prefer focused changes.",
        extraInstructions: "Run the backend gates.",
      }),
    ).toMatchInlineSnapshot(`
      "# TASK-1 · Delegate work

      ## Description

      Implement **preset-driven** delegation.

      Keep the prompt useful.

      ## Project context

      - Linear team: TASK
      - bb project: proj_tasks

      ## Sub-tasks

      - TASK-2 · Add focused tests (in_progress)

      ## Attachments

      - delegation-notes.md · 01J00000000000000000000006
        Fetch with: bb linear issue attachment get 01J00000000000000000000006 --out <path>

      ## Recent comments

      ### Sawyer · user · 2026-07-15T17:02:00.000Z

      Preserve the existing domain path.

      ### Worker · agent · 2026-07-15T17:03:00.000Z

      The schema study is complete.

      ## Report-back contract

      Report with bb captain report TASK-1; start with Final: or Blocked:.

      ## Preset instructions

      Prefer focused changes.

      ## Additional instructions

      Run the backend gates.
      "
    `);
  });
});

const T1 = "BBP-1";
const T2 = "BBP-2";

const CLAUDE = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" };
const AGY = { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "high" };
const CODEX = { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" };
const TWO_RUNGS = { role: "implement" as const, rungs: [CLAUDE, CODEX] };
const THREE_RUNGS = { role: "implement" as const, rungs: [CLAUDE, AGY, CODEX] };

const crewMeta = (captainId: string, taskId: string, overrides: Record<string, unknown> = {}) => ({
  crew: {
    captainId,
    issueId: taskId,
    issueKey: overrides["taskKey"] ?? T1,
    taskId,
    taskKey: T1,
    role: "implement",
    rung: 1,
    baseBranch: null,
    ...overrides,
  },
});

async function withAttachFailing<T>(host: CaptainHost, fn: () => Promise<T>): Promise<T> {
  host.tasks.failing.add("taskThreadsAttach");
  try {
    return await fn();
  } finally {
    host.tasks.failing.delete("taskThreadsAttach");
  }
}

/** Advance clock and mark `threadId` as a 429 rate-limit error whose provider-retry declined. */
function failRateLimit(host: CaptainHost, threadId: string, requestId?: string): number {
  host.setNow(host.now() + 1_000);
  const updatedAt = host.now();
  failRateLimitBase(host, threadId, {
    requestId: requestId ?? `creq_${updatedAt}`,
    retryAt: updatedAt + 60_000,
    error: { errorInfo: { category: "rate-limit", httpStatusCode: 429 } },
  });
  return updatedAt;
}

async function spawnSession(options?: Parameters<typeof captainSession>[0]) {
  const session = await captainSession({ tasks: [T1], ...options });
  const { host, captainId, asJson } = session;
  writeDrive(host, captainId, "repos/BBP.md", "Repo: org/a");
  writeDrive(host, captainId, "repos/BBP.md", "Repo: org/a");
  const dispatchRole = (keys: string | string[] = T1, role = "Implement", ...extra: string[]) =>
    asJson(["dispatch", ...(Array.isArray(keys) ? keys : [keys]), "--role", role, ...extra]);
  const dispatchOk = async (...args: Parameters<typeof dispatchRole>) => {
    const res = await dispatchRole(...args);
    expectCliOk(res.result);
    return res;
  };
  const dispatchWithoutAttach = (key = T1) =>
    withAttachFailing(host, async () => {
      await dispatchRole(key);
      return lastCrew(host);
    });
  const hangLateAttach = async (taskId: string, presetName: string, run = () => dispatchRole()) => {
    host.tasks.attachMode = "hang-unattached";
    expect((await run()).json.results[0]).toMatchObject({ ok: true, pending: ["link", "status"] });
    const late = lastCrew(host);
    host.tasks.attachMode = "ok";
    host.attach(taskId, late, presetName);
    return late;
  };
  const expectDispatchFail = async (
    key = T1,
    reason?: unknown,
    role = "Implement",
    extra: string[] = [],
  ) => {
    const { result, json } = await dispatchRole(key, role, ...extra);
    expect(result.exitCode).toBe(1);
    expect(json.results[0]).toMatchObject(
      reason === undefined ? { state: "failed" } : { state: "failed", blockers: [{ reason }] },
    );
  };
  return {
    ...session,
    task: host.tasks.tasks[0]!,
    store: host.server.store,
    spawns: () => crewSpawns(host),
    wakes: () => sentTo(host, captainId),
    meta: (id: string) => host.metadata.get(`${id} captain`),
    attached: (tid: string, id: string) =>
      host.tasks.taskThreads.some((r) => r.taskId === tid && r.threadId === id),
    hasThread: (id: string) => host.tasks.taskThreads.some((r) => r.threadId === id),
    pass: (signal?: AbortSignal) => run(host.server.check.pass, signal),
    dispatchRole,
    dispatchOk,
    dispatchWithoutAttach,
    hangLateAttach,
    expectDispatchFail,
  };
}

async function fallbackSession(
  rungs: typeof TWO_RUNGS | typeof THREE_RUNGS = TWO_RUNGS,
  options?: Parameters<typeof captainSession>[0],
) {
  const s = await spawnSession(options);
  await s.rpc("setLadder", rungs);
  const startFailed = async (key = T1, reqId = "creq_1") => {
    const id = await s.dispatch(key);
    failRateLimit(s.host, id, reqId);
    return id;
  };
  return { ...s, startFailed };
}

describe("spawn durability, error handling, role defaults, and repo boundaries", () => {
  test("H1: attach failure records durable crew row and retry attaches without spawning a duplicate", async () => {
    const s = await spawnSession();
    const spawned = await withAttachFailing(s.host, async () => {
      const first = await s.dispatchOk();
      const id = lastCrew(s.host);
      expect(first.json.results[0]).toMatchObject({
        state: "started",
        thread: id,
        pending: ["link", "status"],
      });
      expect(id).not.toBe("");
      expect(s.store.crewRole(id)).toMatchObject({
        captainId: s.captainId,
        role: "implement",
        rung: 1,
        baseBranch: null,
      });
      expect(s.meta(id)).toEqual(crewMeta(s.captainId, s.task.id, { start: expect.any(String) }));
      // --dry-run must report exists and write nothing while attach is still missing.
      const dryRun = await s.dispatchOk(T1, "Implement", "--dry-run");
      expect(dryRun.json.results[0]).toMatchObject({ state: "exists", thread: id });
      expect(s.host.tasks.taskThreads).toEqual([]);
      return id;
    });
    const retry = await s.dispatchOk();
    expect(retry.json.results[0]).toMatchObject({ state: "exists", thread: spawned });
    expect(s.spawns()).toHaveLength(1);
    expect(s.attached(s.task.id, spawned)).toBe(true);
    expect(s.task.status).toBe("in_progress");
  });

  test("H1: fallback reconciles an unattached restart on the next pass instead of spawning a duplicate", async () => {
    const s = await fallbackSession();
    const failedId = await s.startFailed();
    const maint = (on: boolean) => s.store.setMaintenance(on, "operator", s.host.now(), null);
    maint(true);
    await s.pass();
    expect(s.spawns()).toHaveLength(1);
    maint(false);
    // Pass 1: spawn succeeds (metadata stamped on thread), attach fails -> fallback pauses.
    const restarted = await withAttachFailing(s.host, async () => {
      await s.pass();
      expect(s.spawns()).toHaveLength(2);
      const id = lastCrew(s.host);
      expect(id).not.toBe(failedId);
      expect(s.meta(id)).toEqual(
        crewMeta(s.captainId, s.task.id, {
          rung: 2,
          restarts: failedId,
          start: expect.any(String),
        }),
      );
      expect(s.store.fallback(failedId)?.newThreadId).toBeNull();
      return id;
    });
    // Pass 2: attach succeeds -> reconcile attaches `restarted` without spawning a third thread.
    maint(true);
    await s.pass();
    expect(s.attached(s.task.id, restarted)).toBe(false);
    maint(false);
    await s.pass();
    expect([s.spawns().length, s.attached(s.task.id, restarted)]).toEqual([2, true]);
    expect(s.store.fallback(failedId)).toMatchObject({ newThreadId: restarted, archived: true });
  });

  test("H2: multi-task dispatch keeps a started sibling when another unit fails in presetSpawnEnvironment", async () => {
    const s = await spawnSession({
      captainArgs: ["--name", "Plugins", "--repo", "bb-plugins", "--repo", "rampage"],
      tasks: [T1, "RAMPAGE-1"],
    });
    s.host.connectedHosts.add(MAC_HOST);
    setRole(s.host, "implement", { environmentKind: "project-default" });
    s.host.projectSources.set("proj_rampage", [{ hostId: MAC_HOST, isDefault: true }]);
    s.host.sdkFailing.add("projects.branches");
    const { result, json } = await s.dispatchRole([T1, "RAMPAGE-1"]);
    expect(result.exitCode).toBe(3);
    expect(json.results).toMatchObject([
      { id: T1, state: "started" },
      {
        id: "RAMPAGE-1",
        state: "failed",
        blockers: [
          { reason: "Could not open the project folder on Local Mac: Host is not connected" },
        ],
      },
    ]);
  });
});

describe("BBP-168 review round 2 repros", () => {
  test("R2-2: a fallback spawn that finishes after captainDeadlineMs yields no duplicate on the next pass", async () => {
    const s = await fallbackSession(TWO_RUNGS, { captainDeadlineMs: 80 });
    const failedId = await s.startFailed();
    s.host.spawn.onSpawn = async () => sleep(120);
    await s.pass();
    await sleep(100);
    s.host.spawn.onSpawn = undefined;
    await s.pass();
    expect(s.spawns()).toHaveLength(2);
    const restarted = lastCrew(s.host);
    expect(restarted).not.toBe(failedId);
    expect(s.store.fallback(failedId)).toMatchObject({ newThreadId: restarted, archived: true });
    expect(s.store.crewRole(restarted)).toMatchObject({
      captainId: s.captainId,
      role: "implement",
      rung: 2,
    });
  });

  test("R2-4: adoption rewrites the thread's captain metadata to the new task and role", async () => {
    const s = await spawnSession({ tasks: [T1, T2] });
    const [task1, task2] = s.host.tasks.tasks;
    const crew1 = await s.dispatchWithoutAttach();
    await s.dispatchOk(T2, "Review", "--thread", crew1);
    expect(s.meta(crew1)).toEqual(
      crewMeta(s.captainId, task2!.id, { taskKey: T2, role: "review", rung: null }),
    );
    await s.pass();
    expect(s.attached(task1!.id, crew1)).toBe(false);
  });
});

describe("BBP-168 review round 3 regressions", () => {
  test("R3-L8: tampered pluginMetadata cannot override spawn-written crew_roles, inject a task key, or cross Captains", async () => {
    const s = await fallbackSession();
    const crew1 = await s.dispatch(T1);
    s.host.metadata.set(
      `${crew1} captain`,
      crewMeta(s.captainId, s.task.id, { taskKey: "BBP-99", baseBranch: "evil/branch" }),
    );
    s.host.addThread({
      id: "thr_foreign_meta",
      status: "active",
      parentThreadId: s.captainId,
    } as never);
    s.host.metadata.set("thr_foreign_meta captain", crewMeta("thr_other_captain", s.task.id));
    failRateLimit(s.host, crew1, "creq_tamper");
    await s.pass();
    expect(s.store.fallback(crew1)).toMatchObject({ taskKey: T1, baseBranch: null, toRung: 2 });
    expect(s.hasThread("thr_foreign_meta")).toBe(false);
    const wake = s.wakes()[0]?.text ?? "";
    expect(wake).toContain(T1);
    expect(wake).not.toMatch(/evil|BBP-99/u);
  });
});
