import { V2Fake, target, uuid } from "../../test/tasks-v2-fake.ts";
import { describe, expect, test } from "vitest";
import { resolveRoleDefaults } from "./roles.ts";
import { buildSeedPrompt, crewThreadTitle, presetSpawnEnvironment, spawnCrew } from "./spawn.ts";
import { NOTICE } from "./store.ts";
import { createTasksClient } from "./tasks-client.ts";
import {
  captainHost,
  captainSession,
  crewSpawns,
  lastCrew,
  MAC_HOST,
  SERVER_HOST,
  type CaptainHost,
} from "../../test/test-host.ts";
import { displayWidth, truncateToWidth } from "./width.ts";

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
        project: { name: "Tasks plugin", linkedBbProjectId: "proj_tasks" },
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
        reportContract:
          "Report with bb tasks comment TASK-1 --notify-parent; start with Final: or Blocked:.",
        presetInstructions: "Prefer focused changes.",
        extraInstructions: "Run the backend gates.",
      }),
    ).toMatchInlineSnapshot(`
      "# TASK-1 · Delegate work

      ## Description

      Implement **preset-driven** delegation.

      Keep the prompt useful.

      ## Project context

      - Name: Tasks plugin
      - Linked bb project: proj_tasks

      ## Sub-tasks

      - TASK-2 · Add focused tests (in_progress)

      ## Attachments

      - delegation-notes.md · 01J00000000000000000000006
        Fetch with: bb tasks attachment get 01J00000000000000000000006 --out <path>

      ## Recent comments

      ### Sawyer · user · 2026-07-15T17:02:00.000Z

      Preserve the existing domain path.

      ### Worker · agent · 2026-07-15T17:03:00.000Z

      The schema study is complete.

      ## Report-back contract

      Report with bb tasks comment TASK-1 --notify-parent; start with Final: or Blocked:.

      ## Preset instructions

      Prefer focused changes.

      ## Additional instructions

      Run the backend gates.
      "
    `);
  });

  test("omits Report-back contract when blank and never falls back to inlined scott-tasks prompt text", () => {
    const base = {
      role: "implement" as const,
      task: { key: "CRW-1", title: "Crew task", description: "" },
      project: { name: "Crew", linkedBbProjectId: "proj_demo" },
      subtasks: [],
      attachments: [],
      recentComments: [],
      presetInstructions: "",
      extraInstructions: "Follow crew.md.",
    };
    const reportContract =
      "Report with bb tasks comment CRW-1 --notify-parent; start with Final: or Blocked:.";
    expect(buildSeedPrompt({ ...base, reportContract })).toContain(
      "## Report-back contract\n\nReport with bb tasks comment CRW-1 --notify-parent",
    );
    const blank = buildSeedPrompt({ ...base, reportContract: "   " });
    expect(blank).not.toContain("## Report-back contract");
    expect(blank).not.toContain("bb tasks update CRW-1 --status in_review");
    expect(blank.split(/^## /mu).at(-1)?.trim()).toBe("Additional instructions\n\nFollow crew.md.");
  });

  test("bounds crew thread titles by display width via width.ts truncateToWidth", () => {
    const title = crewThreadTitle({ key: "TASK-1", title: "调".repeat(100) });
    expect(title).toBe(`TASK-1 · ${"调".repeat(55)}`);
    expect(displayWidth(title)).toBeLessThanOrEqual(120);
    expect(truncateToWidth("ab调cd", 4)).toBe("ab调");
    expect(truncateToWidth("ab调cd", 5)).toBe("ab调c");
  });
});

const T1 = "BBPLUGINS-1";
const T2 = "BBPLUGINS-2";
const P1 = "proj_plugins";
const wtEnv = (hostId: string, name?: string) => ({
  type: "host",
  hostId,
  workspace: {
    type: "managed-worktree",
    baseBranch: name ? { kind: "named", name } : { kind: "default" },
  },
});

describe("presetSpawnEnvironment host and worktree selection", () => {
  const MAC_ONLY = [{ hostId: MAC_HOST, isDefault: true }];
  const both = (def: string) => [
    { hostId: SERVER_HOST, isDefault: def === SERVER_HOST },
    { hostId: MAC_HOST, isDefault: def === MAC_HOST },
  ];
  const wt = (baseBranch: string | null = null) => ({
    machineId: null,
    environmentKind: "new-worktree" as const,
    baseBranch,
  });
  const pd = { machineId: null, environmentKind: "project-default" as const, baseBranch: null };
  type EnvCase = {
    sources?: typeof MAC_ONLY;
    kind?: "standard" | "personal";
    defaultBranch?: string | null;
    macConnected?: boolean;
    defaults?: ReturnType<typeof wt> | typeof pd;
  };
  const unmanagedMac = {
    type: "host",
    hostId: MAC_HOST,
    workspace: { type: "unmanaged", path: null },
  };
  const projDef = { type: "project-default" };
  test.each<[string, EnvCase, Record<string, unknown>]>([
    ["worktree on Mac-only project", {}, wtEnv(MAC_HOST)],
    [
      "worktree with base branch",
      { defaults: wt("release/next") },
      wtEnv(MAC_HOST, "release/next"),
    ],
    ["project-default on Mac-only project", { defaults: pd }, wtEnv(MAC_HOST, "main")],
    [
      "project-default on Mac-only non-git folder",
      { defaults: pd, defaultBranch: null },
      unmanagedMac,
    ],
    ["worktree defaulting to Mac also on server", { sources: both(MAC_HOST) }, wtEnv(MAC_HOST)],
    [
      "worktree with offline Mac falls back to server",
      { sources: both(MAC_HOST), macConnected: false },
      wtEnv(SERVER_HOST),
    ],
    [
      "project-default on server-default project",
      { sources: both(SERVER_HOST), defaults: pd },
      projDef,
    ],
    [
      "project-default on personal project",
      { sources: [], kind: "personal", defaults: pd },
      projDef,
    ],
  ])("routes %s", async (_name, spec, environment) => {
    const host = await captainHost();
    if (spec.macConnected !== false) host.connectedHosts.add(MAC_HOST);
    host.projectSources.set(P1, spec.sources ?? MAC_ONLY);
    host.projectKinds.set(P1, spec.kind ?? "standard");
    if (spec.defaultBranch !== undefined) host.projectBranches.set(P1, spec.defaultBranch);
    expect(await presetSpawnEnvironment(host.bb, spec.defaults ?? wt(), P1, undefined)).toEqual(
      environment,
    );
  });

  test("starts a worktree from a dispatch base branch even when the role uses project-default", async () => {
    const host = await captainHost();
    const callsBefore = host.sdkCalls("system.config").length;
    expect(await presetSpawnEnvironment(host.bb, pd, P1, "scott/captain")).toEqual(
      wtEnv(SERVER_HOST, "scott/captain"),
    );
    expect(host.sdkCalls("system.config")).toHaveLength(callsBefore);
  });

  test("names the project when it has no source folder or no connected machine", async () => {
    const host = await captainHost();
    for (const [sources, message] of [
      [[], `bb project "${P1}" has no source folder on any machine`],
      [
        MAC_ONLY,
        `bb project "${P1}" has no source folder on a connected machine; it lives on Local Mac`,
      ],
    ] as const) {
      host.projectSources.set(P1, [...sources]);
      await expect(presetSpawnEnvironment(host.bb, wt(), P1, undefined)).rejects.toMatchObject({
        code: "spawn_target_invalid",
        message,
      });
    }
  });
});

const CLAUDE = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" };
const AGY = { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "high" };
const CODEX = { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" };
const TWO_RUNGS = { role: "implement" as const, rungs: [CLAUDE, CODEX] };
const THREE_RUNGS = { role: "implement" as const, rungs: [CLAUDE, AGY, CODEX] };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const taskCalls = (h: CaptainHost, m: string) => h.tasks.calls.filter((c) => c.method === m);
const setPreset = (h: CaptainHost, name: string, patch: Record<string, unknown>) =>
  Object.assign(h.tasks.presets.find((e) => e.name === name) ?? {}, patch);
const addOtherProject = (h: CaptainHost, name = "Other") =>
  h.tasks.projects.push({
    id: "tproj_other",
    name,
    prefix: "OTHER",
    linkedBbProjectId: "proj_other",
  });
const crewMeta = (captainId: string, taskId: string, overrides: Record<string, unknown> = {}) => ({
  crew: {
    captainId,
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
  host.updateThread(threadId, { status: "error", updatedAt });
  host.events.set(threadId, [
    {
      type: "provider/error",
      createdAt: updatedAt,
      data: { errorInfo: { category: "rate-limit", httpStatusCode: 429 } },
    },
  ]);
  host.retryDecisions.set(threadId, {
    requestId: requestId ?? `creq_${updatedAt}`,
    observedAt: updatedAt + 50,
    availability: { kind: "blocked", retryAt: updatedAt + 60_000 },
    decision: { kind: "decline", reason: "beyond-maximum-wait" },
  });
  return updatedAt;
}

async function spawnSession(options?: Parameters<typeof captainSession>[0]) {
  const session = await captainSession({ tasks: [T1], ...options });
  const { host, captainId, asJson } = session;
  const dispatchRole = (keys: string | string[] = T1, role = "Implement", ...extra: string[]) =>
    asJson(["dispatch", ...(Array.isArray(keys) ? keys : [keys]), "--role", role, ...extra]);
  const dispatchOk = async (...args: Parameters<typeof dispatchRole>) => {
    const res = await dispatchRole(...args);
    expect(res.result.exitCode).toBe(0);
    return res;
  };
  const dispatchWithoutAttach = (key = T1) =>
    withAttachFailing(host, async () => {
      await dispatchRole(key);
      return lastCrew(host);
    });
  const hangLateAttach = async (taskId: string, presetName: string, run = () => dispatchRole()) => {
    host.tasks.attachMode = "hang-unattached";
    expect((await run()).result.exitCode).toBe(1);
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
    wakes: () => host.sent.filter((m) => m.threadId === captainId),
    meta: (id: string) => host.metadata.get(`${id} captain`),
    attached: (tid: string, id: string) =>
      host.tasks.taskThreads.some((r) => r.taskId === tid && r.threadId === id),
    hasThread: (id: string) => host.tasks.taskThreads.some((r) => r.threadId === id),
    pass: (signal?: AbortSignal) => host.server.check.pass(signal),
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

async function abortedFallbackSession(tasks = [T1]) {
  const s = await fallbackSession(TWO_RUNGS, { tasks });
  const ids: string[] = [];
  for (const k of tasks)
    ids.push(await s.startFailed(k, tasks.length === 1 ? "creq_1" : `creq_${k}`));
  return { ...s, ids, controller: new AbortController() };
}

describe("dispatch direct spawn parity and user preset settings", () => {
  test("honors user-edited Implement preset machine, permission mode, base branch, instructions, subtasks, attachments, comments, and serviceTier with zero delegate calls", async () => {
    const s = await spawnSession({ tasks: [] });
    const { host, captainId } = s;
    host.connectedHosts.add(MAC_HOST);
    setPreset(host, "Implement", {
      machineId: MAC_HOST,
      permissionMode: "accept-edits",
      baseBranch: "release/next",
      instructions: "Prefer focused changes.",
    });
    await s.rpc("setLadder", { role: "implement", rungs: [{ ...CLAUDE, serviceTier: "fast" }] });
    const task = host.addTask(T1, {
      title: "Port crew spawning",
      description: "Move spawning into Captain.",
      status: "todo",
    });
    host.addTask(T2, { title: "Port seed prompt", status: "in_progress", parentTaskId: task.id });
    // Unrelated root task: must be excluded by parentTaskId filtering.
    host.addTask("BBPLUGINS-99", { title: "Unrelated root task", status: "todo" });
    const att1 = { id: "01JATT00000000000000000001", fileName: "spec.md" };
    const att2 = { id: "01JATT00000000000000000002", fileName: "diagram.png" };
    host.tasks.attachments.set(task.id, [att1]);
    for (let i = 1; i <= 6; i++) {
      const agent = i % 2 === 0;
      host.tasks.comments.push({
        id: `01JCMT0000000000000000000${i}`,
        taskId: task.id,
        body: `Comment ${i}`,
        authorName: agent ? "Worker" : "Sawyer",
        source: agent ? "agent" : "user",
        threadId: agent ? "thr_prev" : undefined,
        notifyParent: false,
        delivery: { state: "delivered" },
        createdAt: `2026-07-15T17:0${i}:00.000Z`,
        attachments: i === 2 ? [att1, att2] : [],
      });
    }
    host.tasks.calls.length = 0;

    const { json } = await s.dispatchOk();
    const threadId = String(json.results[0]?.["thread"]);
    for (const m of ["delegate", "createPreset", "updatePreset"])
      expect(taskCalls(host, m)).toEqual([]);

    const [crewSpawn] = crewSpawns(host);
    expect(crewSpawn).toMatchObject({
      projectId: P1,
      environment: wtEnv(MAC_HOST, "release/next"),
      parentThreadId: captainId,
      senderThreadId: captainId,
      parentNotifications: "stuck",
      ...CLAUDE,
      serviceTier: "fast",
      permissionMode: "accept-edits",
      title: `${T1} · Port crew spawning`,
      origin: "plugin",
      originPluginId: "captain",
    });
    const prompt = String(crewSpawn?.["prompt"] ?? "");
    for (const piece of [
      `# ${T1} · Port crew spawning`,
      "Move spawning into Captain.",
      `- Name: bb-plugins\n- Linked bb project: ${P1}`,
      `- ${T2} · Port seed prompt (in_progress)`,
      `spec.md · ${att1.id}`,
      `diagram.png · ${att2.id}`,
      "### Worker · agent · 2026-07-15T17:02:00.000Z\n\nComment 2",
      "### Worker · agent · 2026-07-15T17:06:00.000Z\n\nComment 6",
      "## Report-back contract",
      "bb captain report <key> --body-file",
      "## Preset instructions\n\nPrefer focused changes.",
      "## Additional instructions\n\n# Role: Implement",
    ])
      expect(prompt).toContain(piece);
    expect(prompt).not.toContain("BBPLUGINS-99");
    expect(prompt).not.toContain("Comment 1");
    expect(prompt.match(/01JATT00000000000000000001/gu)).toHaveLength(2);
    expect(host.tasks.taskThreads).toMatchObject([
      { taskId: task.id, threadId, presetName: "Captain Implement · 1" },
    ]);
    expect(task.status).toBe("in_progress");
    expect(host.threads.get(threadId)?.originPluginId).toBe("captain");
  });

  test("preserves in_review status when dispatching Review on an in_review task", async () => {
    const s = await spawnSession({
      tasks: [{ key: T1, title: "Review ready task", status: "in_review" }],
    });
    s.host.tasks.calls.length = 0;
    await s.dispatchOk(T1, "Review", "--base-branch", "feat/one");
    expect([s.task.status, taskCalls(s.host, "updateTask")]).toEqual(["in_review", []]);
  });

  test("maps spawn target errors with host display name (MAC_HOST -> Local Mac) while passing 400 invalid_request through", async () => {
    const s = await spawnSession();
    s.host.connectedHosts.add(MAC_HOST);
    setPreset(s.host, "Implement", { machineId: MAC_HOST });
    s.host.spawn.mode = "refuse";
    const badModel =
      'HTTP 400: Model "claude-opus-5-5" is not available in this thread\'s claude-code model catalog.';
    for (const [error, reason] of [
      [
        Object.assign(new Error("HTTP 409: Host is not connected"), {
          code: "host_unavailable",
          status: 409,
        }),
        "Could not create a worktree on Local Mac from the default branch: Host is not connected",
      ],
      [Object.assign(new Error(badModel), { code: "invalid_request", status: 400 }), badModel],
    ] as const) {
      s.host.spawn.error = error;
      await s.expectDispatchFail(T1, reason);
    }
  });

  test("fails cleanly before spawning when the Tasks project is not linked to a bb project", async () => {
    const s = await spawnSession();
    const project = s.host.tasks.projects.find((e) => e.prefix === "BBPLUGINS");
    if (project) project.linkedBbProjectId = null;
    await s.expectDispatchFail(T1, 'Task project "bb-plugins" is not linked to a bb project');
    expect(s.spawns()).toHaveLength(0);
  });

  test("spawns from Captain ROLE_SPECS even when Tasks has no Implement preset", async () => {
    const s = await spawnSession();
    s.host.tasks.presets = s.host.tasks.presets.filter((p) => p.name !== "Implement");
    await s.dispatchOk();
    expect(s.spawns()).toMatchObject([{ ...CLAUDE, permissionMode: "full" }]);
  });
});

describe("spawn durability, error handling, role defaults, and repo boundaries", () => {
  test("H1: attach failure records durable crew row and retry attaches without spawning a duplicate", async () => {
    const s = await spawnSession();
    const spawned = await withAttachFailing(s.host, async () => {
      expect((await s.dispatchRole()).result.exitCode).toBe(1);
      const id = lastCrew(s.host);
      expect(id).not.toBe("");
      expect(s.store.crewRole(id)).toMatchObject({
        captainId: s.captainId,
        role: "implement",
        rung: 1,
        baseBranch: null,
      });
      expect(s.meta(id)).toEqual(crewMeta(s.captainId, s.task.id));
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
      expect(s.meta(id)).toEqual(crewMeta(s.captainId, s.task.id, { rung: 2, restarts: failedId }));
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

  test("H1: late-attached timeout retry advances todo task to in_progress and preserves rung and baseBranch", async () => {
    const s = await spawnSession({ tasksDeadlineMs: 50 });
    const runReview = () => s.dispatchRole(T1, "Review", "--base-branch", "feat/one");
    const late = await s.hangLateAttach(s.task.id, "Captain Review · 1", runReview);
    await s.dispatchOk(T1, "Review", "--base-branch", "feat/one");
    expect(s.task.status).toBe("in_progress");
    expect(s.store.crewRole(late)).toMatchObject({
      captainId: s.captainId,
      role: "review",
      rung: 1,
      baseBranch: "feat/one",
    });
  });

  test("H1: attach timeout never binds an unrelated child thread attached concurrently", async () => {
    const s = await spawnSession({ tasksDeadlineMs: 50 });
    s.host.tasks.attachMode = "hang-unattached";
    s.host.spawn.onSpawn = async () => {
      s.host.addThread({ id: "thr_stranger", parentThreadId: s.captainId, status: "idle" });
      s.host.attach(s.task.id, "thr_stranger", "Implement");
    };
    expect((await s.dispatchRole()).result.exitCode).toBe(1);
    expect(s.store.crewRole("thr_stranger")).toBeNull();
  });

  test("H2: presetSpawnEnvironment / SDK failures return per-unit failed results and do not re-read cached CheckReader nulls", async () => {
    const s = await spawnSession();
    s.host.sdkFailing.add("projects.get");
    await s.expectDispatchFail(T1);
    expect(s.host.sdkCalls("projects.get")).toHaveLength(1);
  });

  test("H2: multi-task dispatch keeps a started sibling when another unit fails in presetSpawnEnvironment", async () => {
    const s = await spawnSession({
      captainArgs: ["--name", "Plugins", "--repo", "bb-plugins", "--repo", "rampage"],
      tasks: [T1, "RAMPAGE-1"],
    });
    s.host.connectedHosts.add(MAC_HOST);
    setPreset(s.host, "Implement", { environmentKind: "project-default" });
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

  test("H2: spawnCrew honors an AbortSignal and skips store writes when aborted", async () => {
    const { host, store, captainId, task } = await spawnSession();
    const controller = new AbortController();
    host.spawn.onSpawn = async () => controller.abort(new Error("pass aborted"));
    const { registry, issues, files } = host.server;
    const deps = {
      bb: host.bb,
      store,
      registry,
      tasks: createTasksClient(host.bb),
      issues,
      files,
      now: host.now,
    };
    await expect(
      spawnCrew(deps, registry.get(captainId)!, {
        taskId: task.id,
        taskKey: task.key,
        role: "implement",
        rung: 1,
        spec: CLAUDE,
        defaults: resolveRoleDefaults("implement", host.tasks.presets),
        baseBranch: undefined,
        known: new Set(),
        signal: controller.signal,
      }),
    ).rejects.toThrow("pass aborted");
    expect(store.crewRole(lastCrew(host))).toBeNull();
  });

  test("M3: edited Implement template overrides legacy Captain Implement · 1 preset without mixing fields, trims blanks, and dry-run matches spawn", async () => {
    const s = await spawnSession();
    s.host.connectedHosts.add(MAC_HOST);
    const impl = s.host.tasks.presets.find((p) => p.name === "Implement")!;
    s.host.tasks.presets.push({
      ...impl,
      id: "preset_legacy_r1",
      name: "Captain Implement · 1",
      machineId: MAC_HOST,
      baseBranch: "old-branch",
      instructions: "Legacy instructions",
    });
    Object.assign(impl, {
      environmentKind: "project-default",
      machineId: "   ",
      baseBranch: "  ",
      instructions: "",
    });
    expect(
      resolveRoleDefaults("implement", s.host.tasks.presets, "Captain Implement · 1"),
    ).toMatchObject({
      environmentKind: "project-default",
      machineId: null,
      baseBranch: null,
      instructions: "",
    });
    impl["baseBranch"] = "unused-branch";
    const dryRun = await s.as(["dispatch", T1, "--role", "Implement", "--dry-run"]);
    expect(dryRun.exitCode).toBe(0);
    expect(dryRun.stdout).toContain("branch the shared checkout");
    for (const absent of ["old-branch", "unused-branch", MAC_HOST])
      expect(dryRun.stdout).not.toContain(absent);
    await s.dispatchOk();
    expect(s.spawns()[0]?.["environment"]).toEqual({ type: "project-default" });
  });

  test("M4: fallback and dispatch refuse tasks whose Tasks project or linkedBbProjectId is outside captain.repos", async () => {
    const s = await spawnSession({ tasks: [] });
    const { host, captainId, store } = s;
    addOtherProject(host, "Other Repo");
    const otherTask = host.addTask("OTHER-1", { projectId: "tproj_other", title: "Foreign task" });
    host.addThread({
      id: "thr_crew_old",
      parentThreadId: captainId,
      status: "error",
      updatedAt: host.now(),
    });
    host.attach(otherTask.id, "thr_crew_old", "Captain Implement · 1");
    store.putCrewRole({
      threadId: "thr_crew_old",
      captainId,
      role: "implement",
      reportDueSince: host.now() - 10_000,
      contractSent: true,
      rung: 1,
      baseBranch: null,
    });
    host.events.set("thr_crew_old", [
      {
        type: "provider/error",
        createdAt: host.now() - 5 * 60_000,
        data: { errorInfo: { category: "rate-limit", httpStatusCode: 429 } },
      },
    ]);
    await s.rpc("setLadder", TWO_RUNGS);
    await s.pass();
    expect([s.spawns().length, store.fallback("thr_crew_old")]).toEqual([0, null]);

    const proj = host.tasks.projects.find((e) => e.prefix === "BBPLUGINS");
    if (proj) proj.linkedBbProjectId = "proj_other";
    host.addTask(T1, { title: "Relinked to foreign bb project" });
    await s.expectDispatchFail(T1);
    expect(s.spawns()).toHaveLength(0);
  });

  test("L6: multi-task dispatch avoids redundant getTask/listProjects and --thread skips listPresets", async () => {
    const s = await spawnSession({ tasks: [T1, T2] });
    s.host.tasks.calls.length = 0;
    await s.dispatchOk([T1, T2]);
    expect(taskCalls(s.host, "getTask")).toHaveLength(0);
    expect(taskCalls(s.host, "listProjects")).toHaveLength(1);
    s.host.addThread({ id: "thr_ext", status: "idle" });
    s.host.tasks.calls.length = 0;
    await s.dispatchOk(T1, "Implement", "--thread", "thr_ext", "--again");
    expect(taskCalls(s.host, "listPresets")).toHaveLength(0);
  });
});

describe("BBP-168 review round 2 repros", () => {
  test("R2-1: errored crew thread before attach still falls back instead of getting poisoned by noFallback", async () => {
    const s = await fallbackSession();
    const crew1 = await withAttachFailing(s.host, async () => {
      await s.dispatchRole();
      const id = lastCrew(s.host);
      failRateLimit(s.host, id, "creq_1");
      await s.pass();
      return id;
    });
    await s.pass();
    expect([s.attached(s.task.id, crew1), s.spawns().length]).toEqual([true, 2]);
    expect(s.store.fallback(crew1)).toMatchObject({ toRung: 2, archived: true });
  });

  test("R2-1b: 3-rung fallback climbs to rung 3 when rung 2 errors before attach instead of looping on rung 2", async () => {
    const s = await fallbackSession(THREE_RUNGS);
    const rung1 = await s.startFailed();
    const rung2 = await withAttachFailing(s.host, async () => {
      await s.pass();
      const id = lastCrew(s.host);
      expect(id).not.toBe(rung1);
      failRateLimit(s.host, id, "creq_2");
      return id;
    });
    await s.pass();
    expect([s.attached(s.task.id, rung2), s.spawns().length]).toEqual([true, 3]);
    expect(s.store.fallback(rung1)).toMatchObject({
      toRung: 2,
      newThreadId: rung2,
      archived: true,
    });
    expect(s.store.fallback(rung2)).toMatchObject({ fromRung: 2, toRung: 3, archived: true });
    expect(s.spawns()[2]).toMatchObject({ providerId: "codex" });
  });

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

  test("R2-3: --again followed by a fallback spawns rung 2 instead of picking the abandoned earlier thread", async () => {
    const s = await fallbackSession();
    const abandoned = await s.dispatchWithoutAttach();
    s.host.setNow(s.host.now() + 1_000);
    const second = await s.dispatch(T1, "Implement", ["--again"]);
    expect(second).not.toBe(abandoned);
    failRateLimit(s.host, second, "creq_1");
    await s.pass();
    const fb = s.store.fallback(second);
    expect(fb?.newThreadId).not.toBe(abandoned);
    expect([Boolean(fb?.newThreadId), s.spawns().length]).toEqual([true, 3]);
    expect(s.spawns()[2]).toMatchObject({ providerId: "codex" });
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

  test("R2-5: ownedBbProjectId waits when listProjects fails and refuses when project is relinked or missing", async () => {
    const s = await fallbackSession();
    const failedId = await s.dispatch(T1);
    const expectNoFallback = async (at: number, noticed: boolean) => {
      await s.pass();
      expect(s.store.fallback(failedId)).toBeNull();
      expect(s.store.noticeSeenAt(NOTICE.noFallback(failedId, at)) !== null).toBe(noticed);
    };
    const t1 = failRateLimit(s.host, failedId);
    const proj = s.host.tasks.projects.find((e) => e.prefix === "BBPLUGINS");
    if (proj) proj.linkedBbProjectId = "proj_other";
    s.host.tasks.failing.add("listProjects");
    await expectNoFallback(t1, false);
    s.host.tasks.failing.delete("listProjects");
    await expectNoFallback(t1, true);
    s.host.tasks.projects = s.host.tasks.projects.filter((e) => e.prefix !== "BBPLUGINS");
    await expectNoFallback(failRateLimit(s.host, failedId), true);
    expect(s.spawns()).toHaveLength(1);
  });

  test("R2-6a: check.pass(signal) abort stops runFallbacks before post-abort store writes, attach, or steer", async () => {
    const s = await abortedFallbackSession();
    const failedId = s.ids[0]!;
    let callsAfterAbort = 0;
    const origFallback = s.store.fallback.bind(s.store);
    s.store.fallback = (id: string) => {
      if (s.controller.signal.aborted) callsAfterAbort += 1;
      return origFallback(id);
    };
    let spawned = "";
    s.host.spawn.onSpawn = async (id) => {
      spawned = id;
      s.controller.abort(new Error("disposed"));
    };
    await expect(s.pass(s.controller.signal)).rejects.toThrow("disposed");
    expect(spawned).not.toBe("");
    expect(s.store.crewRole(spawned)).toBeNull();
    expect(s.hasThread(spawned)).toBe(false);
    expect(s.host.logs().some((e) => e.message.includes("paused, next pass retries"))).toBe(false);
    expect(callsAfterAbort).toBe(0);
    expect(origFallback(failedId)?.newThreadId).toBeNull();
    expect(s.wakes()).toEqual([]);
  });
});

describe("BBP-168 review round 3 regressions", () => {
  async function dispatched(key = T1, status = "todo") {
    const s = await spawnSession({ tasks: [{ key, title: "T", status }] });
    return { ...s, crew1: await s.dispatch(key) };
  }

  test("R3-A (M1): a crew thread detached in Tasks stays detached and dispatch starts a new one", async () => {
    const s = await dispatched();
    s.host.tasks.taskThreads = s.host.tasks.taskThreads.filter((r) => r.threadId !== s.crew1);
    await s.pass();
    expect(s.attached(s.task.id, s.crew1)).toBe(false);
    expect((await s.dispatchRole()).json.results[0]?.["state"]).toBe("started");
    expect(s.spawns()).toHaveLength(2);
  });

  test("R3-B/C (M2): backlog task with idle crew and todo task with adopted idle thread keep their status", async () => {
    const s = await spawnSession({ tasks: [T1, T2] });
    const [t1, t2] = s.host.tasks.tasks;
    const crew1 = await s.dispatch(T1);
    expect(t1!.status).toBe("in_progress");
    s.host.updateThread(crew1, { status: "idle" });
    t1!.status = "backlog";
    s.host.addThread({ id: "thr_loose", status: "idle", parentThreadId: null } as never);
    await s.dispatchOk(T2, "Implement", "--thread", "thr_loose");
    expect(t2!.status).toBe("todo");
    await s.pass();
    expect([t1!.status, t2!.status]).toEqual(["backlog", "todo"]);
  });

  test("R3-D (M3): a failed plugin-metadata read does not skip the Captain's pass", async () => {
    const s = await dispatched();
    s.host.harness.sdk.stub("threads.experimental_listPluginMetadata", async () => {
      throw new Error("metadata read timed out");
    });
    expect((await s.pass()).skipped).toEqual([]);
  });

  test("R3-E: a check pass inside threads.spawn (before dispatch attaches) converges to one thread and one row", async () => {
    const s = await spawnSession();
    let raced = false;
    s.host.spawn.onSpawn = async () => {
      if (!raced && (raced = true)) await s.pass();
    };
    const { json } = await s.dispatchOk(T1, "Implement", "--base-branch", "feat/x");
    const out = json.results[0]!;
    expect(out["state"]).toBe("started");
    expect(s.spawns()).toHaveLength(1);
    expect(s.host.tasks.taskThreads.filter((r) => r.taskId === s.task.id)).toHaveLength(1);
    expect(s.task.status).toBe("in_progress");
    expect(s.store.crewRole(String(out["thread"]))).toMatchObject({
      rung: 1,
      baseBranch: "feat/x",
    });
  });

  test("R3-F (L6): reconcile does not advance a task that moved to a Tasks project outside captain.repos (attached path included)", async () => {
    const moveOut = (host: CaptainHost, task: ReturnType<CaptainHost["addTask"]>) => {
      addOtherProject(host);
      Object.assign(task, {
        projectId: "tproj_other",
        key: "OTHER-1",
        formerKeys: [T1],
        status: "todo",
      });
    };
    const s1 = await dispatched();
    moveOut(s1.host, s1.task);
    await s1.pass();
    expect(s1.task.status).toBe("todo");

    const s2 = await spawnSession({ tasksDeadlineMs: 50 });
    const late = await s2.hangLateAttach(s2.task.id, "Captain Implement · 1");
    moveOut(s2.host, s2.task);
    await s2.pass();
    expect([s2.task.status, s2.store.crewRole(late)?.attachedAt]).toEqual(["todo", null]);
  });

  test("R3-G (L5): after check.pass(signal) aborts, no fallback wake is steered and no store write follows", async () => {
    const s = await abortedFallbackSession([T1, T2]);
    let n = 0;
    s.host.spawn.onSpawn = async () => {
      if (++n === 2) s.controller.abort(new Error("disposed"));
    };
    await expect(s.pass(s.controller.signal)).rejects.toThrow("disposed");
    await sleep(100);
    expect([s.wakes(), s.store.fallback(s.ids[0] ?? "")?.wokeAt ?? null]).toEqual([[], null]);
  });

  test("R3-M3: hung attaches stay inside reconcile's budget without skipping the Captain pass, and reconciled crew takes at most one crewSnapshot", async () => {
    const s = await spawnSession({
      tasksDeadlineMs: 400,
      captainDeadlineMs: 900,
      tasks: [T1, T2, "BBPLUGINS-3"],
    });
    await withAttachFailing(s.host, async () => {
      for (const key of [T1, T2, "BBPLUGINS-3"]) await s.dispatchRole(key);
    });
    s.host.tasks.attachMode = "hang-unattached";
    expect((await s.pass()).skipped).toEqual([]);
    s.host.tasks.attachMode = "ok";
    await s.pass();
    const firstCrew = [...s.host.threads.keys()].find((id) => id.startsWith("thr_crew")) ?? "";
    const snapshotsOnPass = async () => {
      s.host.tasks.calls.length = 0;
      await s.pass();
      return taskCalls(s.host, "crewSnapshot").length;
    };
    expect(await snapshotsOnPass()).toBe(0);
    s.host.updateThread(firstCrew, { status: "idle" });
    expect(await snapshotsOnPass()).toBe(1);
  });

  test("R3-L6: a fallback whose task was deleted closes and wakes the Captain once with task not found", async () => {
    const s = await fallbackSession();
    const crew1 = await s.dispatchWithoutAttach();
    s.host.tasks.tasks = s.host.tasks.tasks.filter((e) => e.id !== s.task.id);
    failRateLimit(s.host, crew1, "creq_del");
    await s.pass();
    await s.pass();
    expect(s.store.fallback(crew1)).toMatchObject({ toRung: null, skipped: ["task not found"] });
    expect(s.store.fallback(crew1)?.wokeAt).not.toBeNull();
    expect(s.store.openFallbacks(s.captainId)).toEqual([]);
    expect(s.wakes()).toMatchObject([{ text: expect.stringContaining("task not found") }]);
  });

  test("R3-L7: adoption writes metadata before attaching, fails cleanly when metadata write fails, and rolls back metadata if attach fails", async () => {
    for (const [options, beforeAdopt, reason] of [
      // 1. Metadata write fails: no attach, old binding intact, clear error.
      [
        { metadataDown: true },
        undefined,
        expect.stringContaining("could not update thread metadata"),
      ],
      // 2. Attach fails after metadata write: metadata rolls back to old binding.
      [{}, (h: CaptainHost) => void h.tasks.failing.add("taskThreadsAttach"), undefined],
    ] as const) {
      const s = await spawnSession({ ...options, tasks: [T1, T2] });
      const [task1, task2] = s.host.tasks.tasks;
      const crew = await s.dispatch(T1);
      const prevMeta = structuredClone(s.meta(crew));
      beforeAdopt?.(s.host);
      await s.expectDispatchFail(T2, reason, "Review", ["--thread", crew]);
      expect(s.meta(crew)).toEqual(prevMeta);
      expect(s.attached(task2!.id, crew)).toBe(false);
      expect(s.attached(task1!.id, crew)).toBe(true);
    }
  });

  test("R3-L8: tampered pluginMetadata cannot override spawn-written crew_roles, inject taskKey text, or cross Captains", async () => {
    const s = await fallbackSession();
    const crew1 = await s.dispatch(T1);
    s.host.metadata.set(
      `${crew1} captain`,
      crewMeta(s.captainId, s.task.id, { taskKey: `${T1} && evil`, baseBranch: "evil/branch" }),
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
    expect(wake).not.toContain("evil");
  });
});

test("native fallback skips a removed binding after a rate-limit error", async () => {
  const v2 = new V2Fake();
  const s = await fallbackSession(TWO_RUNGS, { tasksMode: "v2", v2, tasks: [] });
  const failed = await s.startFailed("BBP-3");
  expect((await s.as(["repo", "remove", P1])).exitCode).toBe(0);
  v2.calls = [];
  await s.pass();
  expect([s.spawns().length, s.store.fallback(failed)]).toEqual([1, null]);
  expect(v2.calls).not.toContain("v2TaskThreadsAttach");
});

test("Review and rate-limit replacement keep the branch and exclude claims, replies and unselected files", async () => {
  const v2 = new V2Fake();
  v2.tasks.find((t) => t.id === target.taskId)!.description =
    "Check durable state. Target branch: main";
  for (const comment of v2.comments) {
    comment.authorName = "SENTINEL author";
    comment.body = comment.parentId ? "SENTINEL reply body" : "Final: SENTINEL summary";
  }
  const files = v2.attachments.get(target.taskId)!;
  files[1]!.fileName = "SENTINEL reply.txt";
  files.push({ id: uuid(81), fileName: "SENTINEL unapproved", commentId: null });
  v2.attachments.set(uuid(4), [{ id: uuid(82), fileName: "SENTINEL foreign", commentId: null }]);
  const s = await spawnSession({ tasksMode: "v2", v2, tasks: [] });
  await s.rpc("setLadder", { ...TWO_RUNGS, role: "review" });
  const first = await s.dispatch("BBP-3", "Review", [
    "--base-branch",
    "feat/blind",
    ...[8, 9, 82, 83].flatMap((n) => ["--neutral-attachment", uuid(n)]),
  ]);
  failRateLimit(s.host, first, "creq_blind");
  await s.pass();
  expect(s.spawns()).toHaveLength(2);
  for (const spawn of s.spawns()) {
    const prompt = String(spawn["prompt"]);
    expect(prompt).toContain("Check durable state. Target branch: main");
    expect(prompt).toContain("feat/blind");
    expect(prompt).toContain(P1);
    expect(prompt).not.toMatch(/SENTINEL|Recent comments/u);
    for (const n of [9, 81, 82, 83]) expect(prompt).not.toContain(uuid(n));
  }
  expect(s.spawns()[0]?.["prompt"]).toContain("direct · " + uuid(8));
  expect(s.spawns()[1]?.["prompt"]).not.toContain(uuid(8));
  await s.dispatchOk("BBP-3", "Implement");
  const control = String(s.spawns()[2]?.["prompt"]);
  for (const piece of [
    "Recent comments",
    "SENTINEL summary",
    "SENTINEL reply.txt",
    "SENTINEL reply body",
    "SENTINEL unapproved",
    "SENTINEL author",
  ])
    expect(control).toContain(piece);
});
