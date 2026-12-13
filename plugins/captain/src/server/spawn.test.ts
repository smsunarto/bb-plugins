import { V2Fake } from "../../test/tasks-v2-fake.ts";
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
      task: { key: "CRW-1", title: "Crew task", description: "" },
      project: { name: "Crew", linkedBbProjectId: "proj_demo" },
      subtasks: [],
      attachments: [],
      recentComments: [],
      presetInstructions: "",
      extraInstructions: "Follow crew.md.",
    };
    expect(
      buildSeedPrompt({
        ...base,
        reportContract:
          "Report with bb tasks comment CRW-1 --notify-parent; start with Final: or Blocked:.",
      }),
    ).toContain("## Report-back contract\n\nReport with bb tasks comment CRW-1 --notify-parent");

    const blankContract = buildSeedPrompt({ ...base, reportContract: "   " });
    expect(blankContract).not.toContain("## Report-back contract");
    expect(blankContract).not.toContain("bb tasks update CRW-1 --status in_review");
    expect(blankContract.split(/^## /mu).at(-1)?.trim()).toBe(
      "Additional instructions\n\nFollow crew.md.",
    );
  });

  test("bounds crew thread titles by display width via width.ts truncateToWidth", () => {
    const title = crewThreadTitle({ key: "TASK-1", title: "调".repeat(100) });
    expect(title).toBe(`TASK-1 · ${"调".repeat(55)}`);
    expect(displayWidth(title)).toBeLessThanOrEqual(120);
    expect(truncateToWidth("ab调cd", 4)).toBe("ab调");
    expect(truncateToWidth("ab调cd", 5)).toBe("ab调c");
  });
});

const wtEnv = (
  hostId: string,
  baseBranch: { kind: "default" } | { kind: "named"; name: string } = { kind: "default" },
) => ({ type: "host", hostId, workspace: { type: "managed-worktree", baseBranch } });

describe("presetSpawnEnvironment host and worktree selection", () => {
  const MAC_ONLY = [{ hostId: MAC_HOST, isDefault: true }];
  const both = (defaultHost: string) => [
    { hostId: SERVER_HOST, isDefault: defaultHost === SERVER_HOST },
    { hostId: MAC_HOST, isDefault: defaultHost === MAC_HOST },
  ];
  const worktreeDefaults = (baseBranch: string | null = null) => ({
    machineId: null,
    environmentKind: "new-worktree" as const,
    baseBranch,
  });
  const projectDefaults = {
    machineId: null,
    environmentKind: "project-default" as const,
    baseBranch: null,
  };

  type EnvCase = {
    sources?: { hostId: string; isDefault: boolean }[];
    kind?: "standard" | "personal";
    defaultBranch?: string | null;
    macConnected?: boolean;
    defaults?: ReturnType<typeof worktreeDefaults> | typeof projectDefaults;
  };
  test.each<[string, EnvCase, Record<string, unknown>]>([
    ["a worktree role for a project that only lives on a Mac", {}, wtEnv(MAC_HOST)],
    [
      "a worktree role with a base branch",
      { defaults: worktreeDefaults("release/next") },
      wtEnv(MAC_HOST, { kind: "named", name: "release/next" }),
    ],
    [
      "a project-default role for a project that only lives on a Mac",
      { defaults: projectDefaults },
      wtEnv(MAC_HOST, { kind: "named", name: "main" }),
    ],
    [
      "a project-default role for a Mac-only folder that is not a git checkout",
      { defaults: projectDefaults, defaultBranch: null },
      { type: "host", hostId: MAC_HOST, workspace: { type: "unmanaged", path: null } },
    ],
    [
      "a worktree role whose project defaults to the Mac but also lives on the server",
      { sources: both(MAC_HOST) },
      wtEnv(MAC_HOST),
    ],
    [
      "a worktree role whose default machine is offline but which also lives on the server",
      { sources: both(MAC_HOST), macConnected: false },
      wtEnv(SERVER_HOST),
    ],
    [
      "a project-default role whose project defaults to the server's machine",
      { sources: both(SERVER_HOST), defaults: projectDefaults },
      { type: "project-default" },
    ],
    [
      "a project-default role for the personal project",
      { sources: [], kind: "personal", defaults: projectDefaults },
      { type: "project-default" },
    ],
  ])("routes %s", async (_name, spec, environment) => {
    const host = await captainHost();
    if (spec.macConnected !== false) host.connectedHosts.add(MAC_HOST);
    host.projectSources.set("proj_plugins", spec.sources ?? MAC_ONLY);
    host.projectKinds.set("proj_plugins", spec.kind ?? "standard");
    if (spec.defaultBranch !== undefined)
      host.projectBranches.set("proj_plugins", spec.defaultBranch);

    expect(
      await presetSpawnEnvironment(
        host.bb,
        spec.defaults ?? worktreeDefaults(),
        "proj_plugins",
        undefined,
      ),
    ).toEqual(environment);
  });

  test("starts a worktree from a dispatch base branch even when the role uses project-default", async () => {
    const host = await captainHost();
    const callsBefore = host.sdkCalls("system.config").length;

    expect(
      await presetSpawnEnvironment(host.bb, projectDefaults, "proj_plugins", "scott/captain"),
    ).toEqual(wtEnv(SERVER_HOST, { kind: "named", name: "scott/captain" }));
    expect(host.sdkCalls("system.config")).toHaveLength(callsBefore);
  });

  test("names the project when it has no source folder or no connected machine", async () => {
    const host = await captainHost();
    for (const [sources, message] of [
      [[], 'bb project "proj_plugins" has no source folder on any machine'],
      [
        MAC_ONLY,
        'bb project "proj_plugins" has no source folder on a connected machine; it lives on Local Mac',
      ],
    ] as const) {
      host.projectSources.set("proj_plugins", [...sources]);
      await expect(
        presetSpawnEnvironment(host.bb, worktreeDefaults(), "proj_plugins", undefined),
      ).rejects.toMatchObject({ code: "spawn_target_invalid", message });
    }
  });
});

const CLAUDE_RUNG = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" };
const AGY_RUNG = { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "high" };
const CODEX_RUNG = { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" };
const TWO_RUNGS = { role: "implement" as const, rungs: [CLAUDE_RUNG, CODEX_RUNG] };
const THREE_RUNGS = { role: "implement" as const, rungs: [CLAUDE_RUNG, AGY_RUNG, CODEX_RUNG] };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const isAttached = (host: CaptainHost, taskId: string, threadId: string) =>
  host.tasks.taskThreads.some((row) => row.taskId === taskId && row.threadId === threadId);
const taskCalls = (host: CaptainHost, method: string) =>
  host.tasks.calls.filter((call) => call.method === method);
const wakesOf = (host: CaptainHost, captainId: string) =>
  host.sent.filter((message) => message.threadId === captainId);
const setPreset = (host: CaptainHost, name: string, patch: Record<string, unknown>) =>
  Object.assign(host.tasks.presets.find((entry) => entry.name === name) ?? {}, patch);
const addOtherProject = (host: CaptainHost, name = "Other") =>
  host.tasks.projects.push({
    id: "tproj_other",
    name,
    prefix: "OTHER",
    linkedBbProjectId: "proj_other",
  });
const crewMeta = (captainId: string, taskId: string, overrides: Record<string, unknown> = {}) => ({
  crew: {
    captainId,
    taskId,
    taskKey: "BBPLUGINS-1",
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
  const session = await captainSession(options);
  const { host, asJson } = session;
  const dispatchRole = (
    keys: string | string[] = "BBPLUGINS-1",
    role = "Implement",
    ...extra: string[]
  ) => asJson(["dispatch", ...(Array.isArray(keys) ? keys : [keys]), "--role", role, ...extra]);
  return Object.assign(session, {
    store: host.server.store,
    pass: (signal?: AbortSignal) => host.server.check.pass(signal),
    dispatchRole,
    async dispatchOk(
      keys: string | string[] = "BBPLUGINS-1",
      role = "Implement",
      ...extra: string[]
    ) {
      const res = await dispatchRole(keys, role, ...extra);
      expect(res.result.exitCode).toBe(0);
      return res;
    },
    dispatchWithoutAttach: (key = "BBPLUGINS-1") =>
      withAttachFailing(host, async () => {
        await dispatchRole(key);
        return lastCrew(host);
      }),
    async hangLateAttach(
      taskId: string,
      presetName: string,
      runDispatch: () => ReturnType<typeof dispatchRole> = () => dispatchRole(),
    ) {
      host.tasks.attachMode = "hang-unattached";
      expect((await runDispatch()).result.exitCode).toBe(1);
      const late = lastCrew(host);
      host.tasks.attachMode = "ok";
      host.attach(taskId, late, presetName);
      return late;
    },
    async expectDispatchFail(
      key = "BBPLUGINS-1",
      reason?: unknown,
      role = "Implement",
      extra: string[] = [],
    ) {
      const { result, json } = await dispatchRole(key, role, ...extra);
      expect(result.exitCode).toBe(1);
      expect(json.results[0]).toMatchObject(
        reason === undefined ? { state: "failed" } : { state: "failed", blockers: [{ reason }] },
      );
    },
  });
}

async function fallbackSession(
  rungs: typeof TWO_RUNGS | typeof THREE_RUNGS = TWO_RUNGS,
  options?: Parameters<typeof captainSession>[0],
) {
  const session = await spawnSession({ tasks: ["BBPLUGINS-1"], ...options });
  await session.rpc("setLadder", rungs);
  return Object.assign(session, {
    task: session.host.tasks.tasks[0]!,
    async startFailed(key = "BBPLUGINS-1", reqId = "creq_1") {
      const id = await session.dispatch(key);
      failRateLimit(session.host, id, reqId);
      return id;
    },
  });
}

async function abortedFallbackSession(tasks = ["BBPLUGINS-1"]) {
  const session = await fallbackSession(TWO_RUNGS, { tasks });
  const ids: string[] = [];
  for (const key of tasks) {
    ids.push(await session.startFailed(key, tasks.length === 1 ? "creq_1" : `creq_${key}`));
  }
  return Object.assign(session, { ids, controller: new AbortController() });
}

describe("dispatch direct spawn parity and user preset settings", () => {
  test("honors user-edited Implement preset machine, permission mode, base branch, instructions, subtasks, attachments, comments, and serviceTier with zero delegate calls", async () => {
    const s = await spawnSession();
    const { host, captainId } = s;
    host.connectedHosts.add(MAC_HOST);
    setPreset(host, "Implement", {
      machineId: MAC_HOST,
      permissionMode: "accept-edits",
      baseBranch: "release/next",
      instructions: "Prefer focused changes.",
    });
    await s.rpc("setLadder", {
      role: "implement",
      rungs: [{ ...CLAUDE_RUNG, serviceTier: "fast" }],
    });
    const task = host.addTask("BBPLUGINS-1", {
      title: "Port crew spawning",
      description: "Move spawning into Captain.",
      status: "todo",
    });
    host.addTask("BBPLUGINS-2", {
      title: "Port seed prompt",
      status: "in_progress",
      parentTaskId: task.id,
    });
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
    expect(
      host.tasks.calls.filter((call) =>
        ["delegate", "createPreset", "updatePreset"].includes(call.method),
      ),
    ).toEqual([]);

    const [crewSpawn] = crewSpawns(host);
    expect(crewSpawn).toMatchObject({
      projectId: "proj_plugins",
      environment: wtEnv(MAC_HOST, { kind: "named", name: "release/next" }),
      parentThreadId: captainId,
      senderThreadId: captainId,
      parentNotifications: "stuck",
      ...CLAUDE_RUNG,
      serviceTier: "fast",
      permissionMode: "accept-edits",
      title: "BBPLUGINS-1 · Port crew spawning",
      origin: "plugin",
      originPluginId: "captain",
    });
    const prompt = String(crewSpawn?.["prompt"] ?? "");
    for (const piece of [
      "# BBPLUGINS-1 · Port crew spawning",
      "Move spawning into Captain.",
      "- Name: bb-plugins\n- Linked bb project: proj_plugins",
      "- BBPLUGINS-2 · Port seed prompt (in_progress)",
      "spec.md · 01JATT00000000000000000001",
      "diagram.png · 01JATT00000000000000000002",
      "### Worker · agent · 2026-07-15T17:02:00.000Z\n\nComment 2",
      "### Worker · agent · 2026-07-15T17:06:00.000Z\n\nComment 6",
      "## Report-back contract",
      "bb captain report <key> --body-file",
      "## Preset instructions\n\nPrefer focused changes.",
      "## Additional instructions\n\n# Role: Implement",
    ]) {
      expect(prompt).toContain(piece);
    }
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
      tasks: [{ key: "BBPLUGINS-1", title: "Review ready task", status: "in_review" }],
    });
    s.host.tasks.calls.length = 0;

    await s.dispatchOk("BBPLUGINS-1", "Review", "--base-branch", "feat/one");
    expect(s.host.tasks.tasks[0]?.status).toBe("in_review");
    expect(taskCalls(s.host, "updateTask")).toEqual([]);
  });

  test("maps spawn target errors with host display name (MAC_HOST -> Local Mac) while passing 400 invalid_request through", async () => {
    const s = await spawnSession({ tasks: ["BBPLUGINS-1"] });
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
      await s.expectDispatchFail("BBPLUGINS-1", reason);
    }
  });

  test("fails cleanly before spawning when the Tasks project is not linked to a bb project", async () => {
    const s = await spawnSession({ tasks: ["BBPLUGINS-1"] });
    const project = s.host.tasks.projects.find((entry) => entry.prefix === "BBPLUGINS");
    if (project !== undefined) project.linkedBbProjectId = null;

    await s.expectDispatchFail(
      "BBPLUGINS-1",
      'Task project "bb-plugins" is not linked to a bb project',
    );
    expect(crewSpawns(s.host)).toHaveLength(0);
  });

  test("spawns from Captain ROLE_SPECS even when Tasks has no Implement preset", async () => {
    const s = await spawnSession({ tasks: ["BBPLUGINS-1"] });
    s.host.tasks.presets = s.host.tasks.presets.filter((preset) => preset.name !== "Implement");

    await s.dispatchOk();
    expect(crewSpawns(s.host)).toMatchObject([{ ...CLAUDE_RUNG, permissionMode: "full" }]);
  });
});

describe("spawn durability, error handling, role defaults, and repo boundaries", () => {
  test("H1: attach failure records durable crew row and retry attaches without spawning a duplicate", async () => {
    const s = await spawnSession({ tasks: ["BBPLUGINS-1"] });
    const task = s.host.tasks.tasks[0]!;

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
      expect(s.host.metadata.get(`${id} captain`)).toEqual(crewMeta(s.captainId, task.id));

      // --dry-run must report exists and write nothing while attach is still missing.
      const dryRun = await s.dispatchOk("BBPLUGINS-1", "Implement", "--dry-run");
      expect(dryRun.json.results[0]).toMatchObject({ state: "exists", thread: id });
      expect(s.host.tasks.taskThreads).toEqual([]);
      return id;
    });

    const retry = await s.dispatchOk();
    expect(retry.json.results[0]).toMatchObject({ state: "exists", thread: spawned });
    expect(crewSpawns(s.host)).toHaveLength(1);
    expect(isAttached(s.host, task.id, spawned)).toBe(true);
    expect(task.status).toBe("in_progress");
  });

  test("H1: fallback reconciles an unattached restart on the next pass instead of spawning a duplicate", async () => {
    const s = await fallbackSession();
    const failedId = await s.startFailed();
    const maintenance = (on: boolean) => s.store.setMaintenance(on, "operator", s.host.now(), null);

    maintenance(true);
    await s.pass();
    expect(crewSpawns(s.host)).toHaveLength(1);
    maintenance(false);
    // Pass 1: spawn succeeds (metadata stamped on thread), attach fails -> fallback pauses.
    const restarted = await withAttachFailing(s.host, async () => {
      await s.pass();
      expect(crewSpawns(s.host)).toHaveLength(2);
      const id = lastCrew(s.host);
      expect(id).not.toBe(failedId);
      expect(s.host.metadata.get(`${id} captain`)).toEqual(
        crewMeta(s.captainId, s.task.id, { rung: 2, restarts: failedId }),
      );
      expect(s.store.fallback(failedId)?.newThreadId).toBeNull();
      return id;
    });

    // Pass 2: attach succeeds -> reconcile attaches `restarted` without spawning a third thread.
    maintenance(true);
    await s.pass();
    expect(isAttached(s.host, s.task.id, restarted)).toBe(false);
    maintenance(false);

    await s.pass();
    expect(crewSpawns(s.host)).toHaveLength(2);
    expect(s.store.fallback(failedId)).toMatchObject({ newThreadId: restarted, archived: true });
    expect(isAttached(s.host, s.task.id, restarted)).toBe(true);
  });

  test("H1: late-attached timeout retry advances todo task to in_progress and preserves rung and baseBranch", async () => {
    const s = await spawnSession({ tasksDeadlineMs: 50, tasks: ["BBPLUGINS-1"] });
    const task = s.host.tasks.tasks[0]!;
    const runReview = () => s.dispatchRole("BBPLUGINS-1", "Review", "--base-branch", "feat/one");
    const late = await s.hangLateAttach(task.id, "Captain Review · 1", runReview);

    await s.dispatchOk("BBPLUGINS-1", "Review", "--base-branch", "feat/one");
    expect(task.status).toBe("in_progress");
    expect(s.store.crewRole(late)).toMatchObject({
      captainId: s.captainId,
      role: "review",
      rung: 1,
      baseBranch: "feat/one",
    });
  });

  test("H1: attach timeout never binds an unrelated child thread attached concurrently", async () => {
    const s = await spawnSession({ tasksDeadlineMs: 50, tasks: ["BBPLUGINS-1"] });
    const task = s.host.tasks.tasks[0]!;
    s.host.tasks.attachMode = "hang-unattached";
    s.host.spawn.onSpawn = async () => {
      s.host.addThread({ id: "thr_stranger", parentThreadId: s.captainId, status: "idle" });
      s.host.attach(task.id, "thr_stranger", "Implement");
    };

    expect((await s.dispatchRole()).result.exitCode).toBe(1);
    expect(s.store.crewRole("thr_stranger")).toBeNull();
  });

  test("H2: presetSpawnEnvironment / SDK failures return per-unit failed results and do not re-read cached CheckReader nulls", async () => {
    const s = await spawnSession({ tasks: ["BBPLUGINS-1"] });
    s.host.sdkFailing.add("projects.get");

    await s.expectDispatchFail("BBPLUGINS-1");
    expect(s.host.sdkCalls("projects.get")).toHaveLength(1);
  });

  test("H2: multi-task dispatch keeps a started sibling when another unit fails in presetSpawnEnvironment", async () => {
    const s = await spawnSession({
      captainArgs: ["--name", "Plugins", "--repo", "bb-plugins", "--repo", "rampage"],
      tasks: ["BBPLUGINS-1", "RAMPAGE-1"],
    });
    s.host.connectedHosts.add(MAC_HOST);
    setPreset(s.host, "Implement", { environmentKind: "project-default" });
    s.host.projectSources.set("proj_rampage", [{ hostId: MAC_HOST, isDefault: true }]);
    s.host.sdkFailing.add("projects.branches");

    const { result, json } = await s.dispatchRole(["BBPLUGINS-1", "RAMPAGE-1"]);
    expect(result.exitCode).toBe(3);
    expect(json.results).toMatchObject([
      { id: "BBPLUGINS-1", state: "started" },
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
    const s = await spawnSession({ tasks: ["BBPLUGINS-1"] });
    const task = s.host.tasks.tasks[0]!;
    const controller = new AbortController();
    s.host.spawn.onSpawn = async () => controller.abort(new Error("pass aborted"));

    await expect(
      spawnCrew(
        {
          bb: s.host.bb,
          store: s.store,
          registry: s.host.server.registry,
          tasks: createTasksClient(s.host.bb),
          issues: s.host.server.issues,
          files: s.host.server.files,
          now: s.host.now,
        },
        s.host.server.registry.get(s.captainId)!,
        {
          taskId: task.id,
          taskKey: task.key,
          role: "implement",
          rung: 1,
          spec: CLAUDE_RUNG,
          defaults: resolveRoleDefaults("implement", s.host.tasks.presets),
          baseBranch: undefined,
          known: new Set(),
          signal: controller.signal,
        },
      ),
    ).rejects.toThrow("pass aborted");
    expect(s.store.crewRole(lastCrew(s.host))).toBeNull();
  });

  test("M3: edited Implement template overrides legacy Captain Implement · 1 preset without mixing fields, trims blanks, and dry-run matches spawn", async () => {
    const s = await spawnSession({ tasks: ["BBPLUGINS-1"] });
    s.host.connectedHosts.add(MAC_HOST);
    const implement = s.host.tasks.presets.find((preset) => preset.name === "Implement")!;
    s.host.tasks.presets.push({
      ...implement,
      id: "preset_legacy_r1",
      name: "Captain Implement · 1",
      machineId: MAC_HOST,
      baseBranch: "old-branch",
      instructions: "Legacy instructions",
    });
    Object.assign(implement, {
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

    implement["baseBranch"] = "unused-branch";
    const dryRun = await s.as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--dry-run"]);
    expect(dryRun.exitCode).toBe(0);
    expect(dryRun.stdout).toContain("branch the shared checkout");
    for (const absent of ["old-branch", "unused-branch", MAC_HOST]) {
      expect(dryRun.stdout).not.toContain(absent);
    }

    await s.dispatchOk();
    expect(crewSpawns(s.host)[0]?.["environment"]).toEqual({ type: "project-default" });
  });

  test("M4: fallback and dispatch refuse tasks whose Tasks project or linkedBbProjectId is outside captain.repos", async () => {
    const s = await spawnSession();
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
    expect(crewSpawns(host)).toHaveLength(0);
    expect(store.fallback("thr_crew_old")).toBeNull();

    const pluginsProject = host.tasks.projects.find((entry) => entry.prefix === "BBPLUGINS");
    if (pluginsProject !== undefined) pluginsProject.linkedBbProjectId = "proj_other";
    host.addTask("BBPLUGINS-1", { title: "Relinked to foreign bb project" });
    await s.expectDispatchFail("BBPLUGINS-1");
    expect(crewSpawns(host)).toHaveLength(0);
  });

  test("L6: multi-task dispatch avoids redundant getTask/listProjects and --thread skips listPresets", async () => {
    const s = await spawnSession({ tasks: ["BBPLUGINS-1", "BBPLUGINS-2"] });
    s.host.tasks.calls.length = 0;

    await s.dispatchOk(["BBPLUGINS-1", "BBPLUGINS-2"]);
    expect(taskCalls(s.host, "getTask")).toHaveLength(0);
    expect(taskCalls(s.host, "listProjects")).toHaveLength(1);

    s.host.addThread({ id: "thr_ext", status: "idle" });
    s.host.tasks.calls.length = 0;
    await s.dispatchOk("BBPLUGINS-1", "Implement", "--thread", "thr_ext", "--again");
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

    expect(isAttached(s.host, s.task.id, crew1)).toBe(true);
    expect(s.store.fallback(crew1)).toMatchObject({ toRung: 2, archived: true });
    expect(crewSpawns(s.host)).toHaveLength(2);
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

    expect(isAttached(s.host, s.task.id, rung2)).toBe(true);
    expect(s.store.fallback(rung1)).toMatchObject({
      toRung: 2,
      newThreadId: rung2,
      archived: true,
    });
    expect(s.store.fallback(rung2)).toMatchObject({ fromRung: 2, toRung: 3, archived: true });
    expect(crewSpawns(s.host)).toHaveLength(3);
    expect(crewSpawns(s.host)[2]).toMatchObject({ providerId: "codex" });
  });

  test("R2-2: a fallback spawn that finishes after captainDeadlineMs yields no duplicate on the next pass", async () => {
    const s = await fallbackSession(TWO_RUNGS, { captainDeadlineMs: 80 });
    const failedId = await s.startFailed();

    s.host.spawn.onSpawn = async () => sleep(120);
    await s.pass();
    await sleep(100);
    s.host.spawn.onSpawn = undefined;
    await s.pass();

    expect(crewSpawns(s.host)).toHaveLength(2);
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
    const second = await s.dispatch("BBPLUGINS-1", "Implement", ["--again"]);
    expect(second).not.toBe(abandoned);

    failRateLimit(s.host, second, "creq_1");
    await s.pass();

    const fallback = s.store.fallback(second);
    expect(fallback?.newThreadId).not.toBe(abandoned);
    expect(fallback?.newThreadId).toBeTruthy();
    expect(crewSpawns(s.host)).toHaveLength(3);
    expect(crewSpawns(s.host)[2]).toMatchObject({ providerId: "codex" });
  });

  test("R2-4: adoption rewrites the thread's captain metadata to the new task and role", async () => {
    const s = await spawnSession({ tasks: ["BBPLUGINS-1", "BBPLUGINS-2"] });
    const [task1, task2] = s.host.tasks.tasks;
    const crew1 = await s.dispatchWithoutAttach();

    await s.dispatchOk("BBPLUGINS-2", "Review", "--thread", crew1);
    expect(s.host.metadata.get(`${crew1} captain`)).toEqual(
      crewMeta(s.captainId, task2!.id, { taskKey: "BBPLUGINS-2", role: "review", rung: null }),
    );
    await s.pass();
    expect(isAttached(s.host, task1!.id, crew1)).toBe(false);
  });

  test("R2-5: ownedBbProjectId waits when listProjects fails and refuses when project is relinked or missing", async () => {
    const s = await fallbackSession();
    const failedId = await s.dispatch("BBPLUGINS-1");
    const expectNoFallback = async (at: number, noticed: boolean) => {
      await s.pass();
      expect(s.store.fallback(failedId)).toBeNull();
      expect(s.store.noticeSeenAt(NOTICE.noFallback(failedId, at)) !== null).toBe(noticed);
    };

    const t1 = failRateLimit(s.host, failedId);
    const proj = s.host.tasks.projects.find((entry) => entry.prefix === "BBPLUGINS");
    if (proj !== undefined) proj.linkedBbProjectId = "proj_other";
    s.host.tasks.failing.add("listProjects");
    await expectNoFallback(t1, false);

    s.host.tasks.failing.delete("listProjects");
    await expectNoFallback(t1, true);

    s.host.tasks.projects = s.host.tasks.projects.filter((entry) => entry.prefix !== "BBPLUGINS");
    await expectNoFallback(failRateLimit(s.host, failedId), true);
    expect(crewSpawns(s.host)).toHaveLength(1);
  });

  test("R2-6a: check.pass(signal) abort stops runFallbacks before post-abort store writes, attach, or steer", async () => {
    const s = await abortedFallbackSession();
    const failedId = s.ids[0]!;
    let storeFallbackCallsAfterAbort = 0;
    const origFallback = s.store.fallback.bind(s.store);
    s.store.fallback = (id: string) => {
      if (s.controller.signal.aborted) storeFallbackCallsAfterAbort += 1;
      return origFallback(id);
    };
    let spawnedDuringAbort = "";
    s.host.spawn.onSpawn = async (threadId) => {
      spawnedDuringAbort = threadId;
      s.controller.abort(new Error("disposed"));
    };

    await expect(s.pass(s.controller.signal)).rejects.toThrow("disposed");
    expect(spawnedDuringAbort).not.toBe("");
    expect(s.store.crewRole(spawnedDuringAbort)).toBeNull();
    expect(s.host.tasks.taskThreads.some((row) => row.threadId === spawnedDuringAbort)).toBe(false);
    expect(s.host.logs().some((entry) => entry.message.includes("paused, next pass retries"))).toBe(
      false,
    );
    expect(storeFallbackCallsAfterAbort).toBe(0);
    expect(origFallback(failedId)?.newThreadId).toBeNull();
    expect(wakesOf(s.host, s.captainId)).toEqual([]);
  });
});

describe("BBP-168 review round 3 regressions", () => {
  async function dispatched(key = "BBPLUGINS-1", status = "todo") {
    const s = await spawnSession({ tasks: [{ key, title: "T", status }] });
    return Object.assign(s, { task: s.host.tasks.tasks[0]!, crew1: await s.dispatch(key) });
  }

  test("R3-A (M1): a crew thread detached in Tasks stays detached and dispatch starts a new one", async () => {
    const s = await dispatched();
    s.host.tasks.taskThreads = s.host.tasks.taskThreads.filter((row) => row.threadId !== s.crew1);
    await s.pass();
    expect(isAttached(s.host, s.task.id, s.crew1)).toBe(false);
    expect((await s.dispatchRole()).json.results[0]?.["state"]).toBe("started");
    expect(crewSpawns(s.host)).toHaveLength(2);
  });

  test("R3-B (M2): a task moved back to backlog while its crew thread idles stays in backlog", async () => {
    const s = await dispatched();
    expect(s.task.status).toBe("in_progress");
    s.host.updateThread(s.crew1, { status: "idle" });
    s.task.status = "backlog";
    await s.pass();
    expect(s.task.status).toBe("backlog");
  });

  test("R3-C (M2): adopting an idle thread onto a todo task leaves the task todo", async () => {
    const s = await spawnSession({ tasks: ["BBPLUGINS-1"] });
    const task = s.host.tasks.tasks[0]!;
    s.host.addThread({ id: "thr_loose", status: "idle", parentThreadId: null } as never);
    await s.dispatchOk("BBPLUGINS-1", "Implement", "--thread", "thr_loose");
    expect(task.status).toBe("todo");
    await s.pass();
    expect(task.status).toBe("todo");
  });

  test("R3-D (M3): a failed plugin-metadata read does not skip the Captain's pass", async () => {
    const s = await dispatched();
    s.host.harness.sdk.stub("threads.experimental_listPluginMetadata", async () => {
      throw new Error("metadata read timed out");
    });
    expect((await s.pass()).skipped).toEqual([]);
  });

  test("R3-E: a check pass inside threads.spawn (before dispatch attaches) converges to one thread and one row", async () => {
    const s = await spawnSession({ tasks: ["BBPLUGINS-1"] });
    const task = s.host.tasks.tasks[0]!;
    let raced = false;
    s.host.spawn.onSpawn = async () => {
      if (!raced && (raced = true)) await s.pass();
    };
    const { json } = await s.dispatchOk("BBPLUGINS-1", "Implement", "--base-branch", "feat/x");
    const out = json.results[0]!;
    expect(out["state"]).toBe("started");
    expect(crewSpawns(s.host)).toHaveLength(1);
    expect(s.host.tasks.taskThreads.filter((row) => row.taskId === task.id)).toHaveLength(1);
    expect(s.store.crewRole(String(out["thread"]))).toMatchObject({
      rung: 1,
      baseBranch: "feat/x",
    });
    expect(task.status).toBe("in_progress");
  });

  test("R3-F (L6): reconcile does not advance a task that moved to a Tasks project outside captain.repos (attached path included)", async () => {
    const moveOut = (host: CaptainHost, task: ReturnType<CaptainHost["addTask"]>) => {
      addOtherProject(host);
      Object.assign(task, {
        projectId: "tproj_other",
        key: "OTHER-1",
        formerKeys: ["BBPLUGINS-1"],
        status: "todo",
      });
    };

    const s1 = await dispatched();
    moveOut(s1.host, s1.task);
    await s1.pass();
    expect(s1.task.status).toBe("todo");

    const s2 = await spawnSession({ tasksDeadlineMs: 50, tasks: ["BBPLUGINS-1"] });
    const task2 = s2.host.tasks.tasks[0]!;
    const late = await s2.hangLateAttach(task2.id, "Captain Implement · 1");
    moveOut(s2.host, task2);
    await s2.pass();
    expect(task2.status).toBe("todo");
    expect(s2.store.crewRole(late)?.attachedAt).toBeNull();
  });

  test("R3-G (L5): after check.pass(signal) aborts, no fallback wake is steered and no store write follows", async () => {
    const s = await abortedFallbackSession(["BBPLUGINS-1", "BBPLUGINS-2"]);
    let n = 0;
    s.host.spawn.onSpawn = async () => {
      if (++n === 2) s.controller.abort(new Error("disposed"));
    };
    await expect(s.pass(s.controller.signal)).rejects.toThrow("disposed");
    await sleep(100);
    expect(wakesOf(s.host, s.captainId)).toEqual([]);
    expect(s.store.fallback(s.ids[0] ?? "")?.wokeAt ?? null).toBeNull();
  });

  test("R3-M3: hung attaches stay inside reconcile's budget without skipping the Captain pass, and reconciled crew takes at most one crewSnapshot", async () => {
    const s = await spawnSession({
      tasksDeadlineMs: 400,
      captainDeadlineMs: 900,
      tasks: ["BBPLUGINS-1", "BBPLUGINS-2", "BBPLUGINS-3"],
    });
    await withAttachFailing(s.host, async () => {
      for (const key of ["BBPLUGINS-1", "BBPLUGINS-2", "BBPLUGINS-3"]) await s.dispatchRole(key);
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
    s.host.tasks.tasks = s.host.tasks.tasks.filter((entry) => entry.id !== s.task.id);
    failRateLimit(s.host, crew1, "creq_del");

    await s.pass();
    await s.pass();
    expect(s.store.fallback(crew1)).toMatchObject({ toRung: null, skipped: ["task not found"] });
    expect(s.store.fallback(crew1)?.wokeAt).not.toBeNull();
    expect(s.store.openFallbacks(s.captainId)).toEqual([]);
    const wakes = wakesOf(s.host, s.captainId);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.text).toContain("task not found");
  });

  test("R3-L7: adoption writes metadata before attaching, fails cleanly when metadata write fails, and rolls back metadata if attach fails", async () => {
    async function expectAdoptRollback(
      options: Parameters<typeof spawnSession>[0],
      beforeAdopt?: (host: CaptainHost) => void,
      reason?: unknown,
    ) {
      const s = await spawnSession({ ...options, tasks: ["BBPLUGINS-1", "BBPLUGINS-2"] });
      const [task1, task2] = s.host.tasks.tasks;
      const crew = await s.dispatch("BBPLUGINS-1");
      const prevMeta = structuredClone(s.host.metadata.get(`${crew} captain`));
      beforeAdopt?.(s.host);
      await s.expectDispatchFail("BBPLUGINS-2", reason, "Review", ["--thread", crew]);
      expect(s.host.metadata.get(`${crew} captain`)).toEqual(prevMeta);
      expect(isAttached(s.host, task2!.id, crew)).toBe(false);
      expect(isAttached(s.host, task1!.id, crew)).toBe(true);
    }

    // 1. Metadata write fails: no attach, old binding intact, clear error.
    await expectAdoptRollback(
      { metadataDown: true },
      undefined,
      expect.stringContaining("could not update thread metadata"),
    );

    // 2. Attach fails after metadata write: metadata rolls back to old binding.
    await expectAdoptRollback({}, (host) => void host.tasks.failing.add("taskThreadsAttach"));
  });

  test("R3-L8: tampered pluginMetadata cannot override spawn-written crew_roles, inject taskKey text, or cross Captains", async () => {
    const s = await fallbackSession();
    const crew1 = await s.dispatch("BBPLUGINS-1");

    s.host.metadata.set(
      `${crew1} captain`,
      crewMeta(s.captainId, s.task.id, {
        taskKey: "BBPLUGINS-1 && evil",
        baseBranch: "evil/branch",
      }),
    );
    s.host.addThread({
      id: "thr_foreign_meta",
      status: "active",
      parentThreadId: s.captainId,
    } as never);
    s.host.metadata.set("thr_foreign_meta captain", crewMeta("thr_other_captain", s.task.id));

    failRateLimit(s.host, crew1, "creq_tamper");
    await s.pass();
    expect(s.store.fallback(crew1)).toMatchObject({
      taskKey: "BBPLUGINS-1",
      baseBranch: null,
      toRung: 2,
    });
    expect(s.host.tasks.taskThreads.some((row) => row.threadId === "thr_foreign_meta")).toBe(false);
    const wake = wakesOf(s.host, s.captainId)[0]?.text ?? "";
    expect(wake).toContain("BBPLUGINS-1");
    expect(wake).not.toContain("evil");
  });
});

test("native fallback skips a removed binding after a rate-limit error", async () => {
  const v2 = new V2Fake();
  const s = await fallbackSession(TWO_RUNGS, { tasksMode: "v2", v2, tasks: [] });
  const failed = await s.startFailed("BBP-3");
  expect((await s.as(["repo", "remove", "proj_plugins"])).exitCode).toBe(0);
  v2.calls = [];
  await s.pass();
  expect(crewSpawns(s.host)).toHaveLength(1);
  expect(s.store.fallback(failed)).toBeNull();
  expect(v2.calls).not.toContain("v2TaskThreadsAttach");
});
