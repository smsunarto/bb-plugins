import { describe, expect, test } from "vitest";
import { resolveRoleDefaults } from "./roles.ts";
import { buildSeedPrompt, crewThreadTitle, presetSpawnEnvironment, spawnCrew } from "./spawn.ts";
import { NOTICE } from "./store.ts";
import { createTasksClient } from "./tasks-client.ts";
import {
  captainHost,
  crewSpawns,
  MAC_HOST,
  newCaptain,
  SERVER_HOST,
} from "../../test/test-host.ts";
import { TasksTrackerBackend } from "./tracker.ts";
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
        project: {
          name: "Tasks plugin",
          linkedBbProjectId: "proj_tasks",
        },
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
    const withContract = buildSeedPrompt({
      task: { key: "CRW-1", title: "Crew task", description: "" },
      project: { name: "Crew", linkedBbProjectId: "proj_demo" },
      subtasks: [],
      attachments: [],
      recentComments: [],
      presetInstructions: "",
      extraInstructions: "Follow crew.md.",
      reportContract:
        "Report with bb tasks comment CRW-1 --notify-parent; start with Final: or Blocked:.",
    });
    expect(withContract).toContain(
      "## Report-back contract\n\nReport with bb tasks comment CRW-1 --notify-parent",
    );

    const blankContract = buildSeedPrompt({
      task: { key: "CRW-1", title: "Crew task", description: "" },
      project: { name: "Crew", linkedBbProjectId: "proj_demo" },
      subtasks: [],
      attachments: [],
      recentComments: [],
      presetInstructions: "",
      extraInstructions: "Follow crew.md.",
      reportContract: "   ",
    });
    expect(blankContract).not.toContain("## Report-back contract");
    expect(blankContract).not.toContain("bb tasks update CRW-1 --status in_review");
    const sections = blankContract.split(/^## /mu).map((section) => section.trim());
    expect(sections.at(-1)).toBe("Additional instructions\n\nFollow crew.md.");
  });

  test("bounds crew thread titles by display width via width.ts truncateToWidth", () => {
    const title = crewThreadTitle({ key: "TASK-1", title: "调".repeat(100) });
    expect(title).toBe(`TASK-1 · ${"调".repeat(55)}`);
    expect(displayWidth(title)).toBeLessThanOrEqual(120);
    expect(truncateToWidth("ab调cd", 4)).toBe("ab调");
    expect(truncateToWidth("ab调cd", 5)).toBe("ab调c");
  });
});

describe("presetSpawnEnvironment host and worktree selection", () => {
  const MAC_ONLY = [{ hostId: MAC_HOST, isDefault: true }];

  test.each([
    {
      name: "a worktree role for a project that only lives on a Mac",
      sources: MAC_ONLY,
      kind: "standard" as const,
      defaults: { machineId: null, environmentKind: "new-worktree" as const, baseBranch: null },
      environment: {
        type: "host",
        hostId: MAC_HOST,
        workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
      },
    },
    {
      name: "a worktree role with a base branch",
      sources: MAC_ONLY,
      kind: "standard" as const,
      defaults: {
        machineId: null,
        environmentKind: "new-worktree" as const,
        baseBranch: "release/next",
      },
      environment: {
        type: "host",
        hostId: MAC_HOST,
        workspace: {
          type: "managed-worktree",
          baseBranch: { kind: "named", name: "release/next" },
        },
      },
    },
    {
      name: "a project-default role for a project that only lives on a Mac",
      sources: MAC_ONLY,
      kind: "standard" as const,
      defaults: { machineId: null, environmentKind: "project-default" as const, baseBranch: null },
      environment: {
        type: "host",
        hostId: MAC_HOST,
        workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "main" } },
      },
    },
    {
      name: "a project-default role for a Mac-only folder that is not a git checkout",
      sources: MAC_ONLY,
      kind: "standard" as const,
      defaultBranch: null,
      defaults: { machineId: null, environmentKind: "project-default" as const, baseBranch: null },
      environment: {
        type: "host",
        hostId: MAC_HOST,
        workspace: { type: "unmanaged", path: null },
      },
    },
    {
      name: "a worktree role whose project defaults to the Mac but also lives on the server",
      sources: [
        { hostId: SERVER_HOST, isDefault: false },
        { hostId: MAC_HOST, isDefault: true },
      ],
      kind: "standard" as const,
      defaults: { machineId: null, environmentKind: "new-worktree" as const, baseBranch: null },
      environment: {
        type: "host",
        hostId: MAC_HOST,
        workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
      },
    },
    {
      name: "a worktree role whose default machine is offline but which also lives on the server",
      sources: [
        { hostId: SERVER_HOST, isDefault: false },
        { hostId: MAC_HOST, isDefault: true },
      ],
      kind: "standard" as const,
      macConnected: false,
      defaults: { machineId: null, environmentKind: "new-worktree" as const, baseBranch: null },
      environment: {
        type: "host",
        hostId: SERVER_HOST,
        workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
      },
    },
    {
      name: "a project-default role whose project defaults to the server's machine",
      sources: [
        { hostId: MAC_HOST, isDefault: false },
        { hostId: SERVER_HOST, isDefault: true },
      ],
      kind: "standard" as const,
      defaults: { machineId: null, environmentKind: "project-default" as const, baseBranch: null },
      environment: { type: "project-default" },
    },
    {
      name: "a project-default role for the personal project",
      sources: [],
      kind: "personal" as const,
      defaults: { machineId: null, environmentKind: "project-default" as const, baseBranch: null },
      environment: { type: "project-default" },
    },
  ])(
    "routes $name",
    async ({ sources, kind, defaultBranch, macConnected, defaults, environment }) => {
      const host = await captainHost();
      if (macConnected !== false) host.connectedHosts.add(MAC_HOST);
      host.projectSources.set("proj_plugins", sources);
      host.projectKinds.set("proj_plugins", kind);
      if (defaultBranch !== undefined) host.projectBranches.set("proj_plugins", defaultBranch);

      const resolved = await presetSpawnEnvironment(host.bb, defaults, "proj_plugins", undefined);
      expect(resolved).toEqual(environment);
    },
  );

  test("starts a worktree from a dispatch base branch even when the role uses project-default", async () => {
    const host = await captainHost();
    const callsBefore = host.harness.inspection.sdk.callsTo("system.config").length;

    const resolved = await presetSpawnEnvironment(
      host.bb,
      { machineId: null, environmentKind: "project-default", baseBranch: null },
      "proj_plugins",
      "scott/captain",
    );

    expect(resolved).toEqual({
      type: "host",
      hostId: SERVER_HOST,
      workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "scott/captain" } },
    });
    expect(host.harness.inspection.sdk.callsTo("system.config")).toHaveLength(callsBefore);
  });

  test("names the project when it has no source folder or no connected machine", async () => {
    const host = await captainHost();
    host.projectSources.set("proj_plugins", []);
    await expect(
      presetSpawnEnvironment(
        host.bb,
        { machineId: null, environmentKind: "new-worktree", baseBranch: null },
        "proj_plugins",
        undefined,
      ),
    ).rejects.toMatchObject({
      code: "spawn_target_invalid",
      message: 'bb project "proj_plugins" has no source folder on any machine',
    });

    host.projectSources.set("proj_plugins", [{ hostId: MAC_HOST, isDefault: true }]);
    await expect(
      presetSpawnEnvironment(
        host.bb,
        { machineId: null, environmentKind: "new-worktree", baseBranch: null },
        "proj_plugins",
        undefined,
      ),
    ).rejects.toMatchObject({
      code: "spawn_target_invalid",
      message:
        'bb project "proj_plugins" has no source folder on a connected machine; it lives on Local Mac',
    });
  });
});

describe("dispatch direct spawn parity and user preset settings", () => {
  test("honors user-edited Implement preset machine, permission mode, base branch, instructions, subtasks, attachments, comments, and serviceTier with zero delegate calls", async () => {
    const host = await captainHost();
    host.connectedHosts.add(MAC_HOST);
    const captainId = await newCaptain(host);
    const implement = host.tasks.presets.find((preset) => preset.name === "Implement");
    if (implement !== undefined) {
      implement["machineId"] = MAC_HOST;
      implement["permissionMode"] = "accept-edits";
      implement["baseBranch"] = "release/next";
      implement["instructions"] = "Prefer focused changes.";
    }
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [
        {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          reasoningLevel: "high",
          serviceTier: "fast",
        },
      ],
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
    host.addTask("BBPLUGINS-99", {
      title: "Unrelated root task",
      status: "todo",
    });
    host.tasks.attachments.set(task.id, [
      { id: "01JATT00000000000000000001", fileName: "spec.md" },
    ]);
    for (let i = 1; i <= 6; i++) {
      host.tasks.comments.push({
        id: `01JCMT0000000000000000000${i}`,
        taskId: task.id,
        body: `Comment ${i}`,
        authorName: i % 2 === 0 ? "Worker" : "Sawyer",
        source: i % 2 === 0 ? "agent" : "user",
        threadId: i % 2 === 0 ? "thr_prev" : undefined,
        notifyParent: false,
        delivery: { state: "delivered" },
        createdAt: `2026-07-15T17:0${i}:00.000Z`,
        attachments:
          i === 2
            ? [
                { id: "01JATT00000000000000000001", fileName: "spec.md" },
                { id: "01JATT00000000000000000002", fileName: "diagram.png" },
              ]
            : [],
      });
    }
    host.tasks.calls.length = 0;

    const result = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );

    expect(result.exitCode).toBe(0);
    const body = JSON.parse(result.stdout) as { results: Record<string, unknown>[] };
    const threadId = String(body.results[0]?.["thread"]);
    expect(
      host.tasks.calls.filter((call) =>
        ["delegate", "createPreset", "updatePreset"].includes(call.method),
      ),
    ).toEqual([]);

    const [crewSpawn] = crewSpawns(host);
    expect(crewSpawn).toMatchObject({
      projectId: "proj_plugins",
      environment: {
        type: "host",
        hostId: MAC_HOST,
        workspace: {
          type: "managed-worktree",
          baseBranch: { kind: "named", name: "release/next" },
        },
      },
      parentThreadId: captainId,
      senderThreadId: captainId,
      parentNotifications: "stuck",
      providerId: "claude-code",
      model: "claude-opus-5-5",
      reasoningLevel: "high",
      serviceTier: "fast",
      permissionMode: "accept-edits",
      title: "BBPLUGINS-1 · Port crew spawning",
      origin: "plugin",
      originPluginId: "captain",
    });
    const prompt = String(crewSpawn?.["prompt"] ?? "");
    expect(prompt).toContain("# BBPLUGINS-1 · Port crew spawning");
    expect(prompt).toContain("Move spawning into Captain.");
    expect(prompt).toContain("- Name: bb-plugins\n- Linked bb project: proj_plugins");
    expect(prompt).toContain("- BBPLUGINS-2 · Port seed prompt (in_progress)");
    expect(prompt).not.toContain("BBPLUGINS-99");
    expect(prompt).toContain("spec.md · 01JATT00000000000000000001");
    expect(prompt).toContain("diagram.png · 01JATT00000000000000000002");
    expect(prompt.match(/01JATT00000000000000000001/gu)).toHaveLength(2);
    expect(prompt).not.toContain("Comment 1");
    expect(prompt).toContain("### Worker · agent · 2026-07-15T17:02:00.000Z\n\nComment 2");
    expect(prompt).toContain("### Worker · agent · 2026-07-15T17:06:00.000Z\n\nComment 6");
    expect(prompt).toContain("## Report-back contract");
    expect(prompt).toContain("bb captain report <key> --body-file");
    expect(prompt).toContain("## Preset instructions\n\nPrefer focused changes.");
    expect(prompt).toContain("## Additional instructions\n\n# Role: Implement");

    expect(host.tasks.taskThreads).toContainEqual(
      expect.objectContaining({
        taskId: task.id,
        threadId,
        presetName: "Captain Implement · 1",
      }),
    );
    expect(task.status).toBe("in_progress");
    expect(host.threads.get(threadId)?.originPluginId).toBe("captain");
  });

  test("preserves in_review status when dispatching Review on an in_review task", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    const task = host.addTask("BBPLUGINS-1", { title: "Review ready task", status: "in_review" });
    host.tasks.calls.length = 0;

    const result = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Review", "--base-branch", "feat/one", "--json"],
      { threadId: captainId },
    );

    expect(result.exitCode).toBe(0);
    expect(task.status).toBe("in_review");
    expect(host.tasks.calls.filter((call) => call.method === "updateTask")).toEqual([]);
  });

  test("maps spawn target errors with host display name (MAC_HOST -> Local Mac) while passing 400 invalid_request through", async () => {
    const host = await captainHost();
    host.connectedHosts.add(MAC_HOST);
    const captainId = await newCaptain(host);
    const implement = host.tasks.presets.find((preset) => preset.name === "Implement");
    if (implement !== undefined) implement["machineId"] = MAC_HOST;
    host.addTask("BBPLUGINS-1", { title: "Check spawn errors" });

    host.spawn.mode = "refuse";
    host.spawn.error = Object.assign(new Error("HTTP 409: Host is not connected"), {
      code: "host_unavailable",
      status: 409,
    });
    const targetFail = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );
    expect(targetFail.exitCode).toBe(1);
    expect(JSON.parse(targetFail.stdout).results[0]).toMatchObject({
      state: "failed",
      blockers: [
        expect.objectContaining({
          reason:
            "Could not create a worktree on Local Mac from the default branch: Host is not connected",
        }),
      ],
    });

    const badModel =
      'HTTP 400: Model "claude-opus-5-5" is not available in this thread\'s claude-code model catalog.';
    host.spawn.error = Object.assign(new Error(badModel), {
      code: "invalid_request",
      status: 400,
    });
    const modelFail = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );
    expect(modelFail.exitCode).toBe(1);
    expect(JSON.parse(modelFail.stdout).results[0]).toMatchObject({
      state: "failed",
      blockers: [expect.objectContaining({ reason: badModel })],
    });
  });

  test("fails cleanly before spawning when the Tasks project is not linked to a bb project", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    const project = host.tasks.projects.find((entry) => entry.prefix === "BBPLUGINS");
    if (project !== undefined) project.linkedBbProjectId = null;
    host.addTask("BBPLUGINS-1", { title: "Unlinked project" });

    const result = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).results[0]).toMatchObject({
      state: "failed",
      blockers: [
        expect.objectContaining({
          reason: 'Task project "bb-plugins" is not linked to a bb project',
        }),
      ],
    });
    expect(crewSpawns(host)).toHaveLength(0);
  });

  test("spawns from Captain ROLE_SPECS even when Tasks has no Implement preset", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    host.tasks.presets = host.tasks.presets.filter((preset) => preset.name !== "Implement");
    host.addTask("BBPLUGINS-1", { title: "No Tasks preset" });

    const result = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );

    expect(result.exitCode).toBe(0);
    expect(crewSpawns(host)).toEqual([
      expect.objectContaining({
        providerId: "claude-code",
        model: "claude-opus-5-5",
        reasoningLevel: "high",
        permissionMode: "full",
      }),
    ]);
  });
});

describe("spawn durability, error handling, role defaults, and repo boundaries", () => {
  test("H1: attach failure records durable crew row and retry attaches without spawning a duplicate", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    const task = host.addTask("BBPLUGINS-1", { title: "Survive attach failure", status: "todo" });
    host.tasks.failing.add("taskThreadsAttach");

    const first = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );
    expect(first.exitCode).toBe(1);
    const spawned = [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";
    expect(spawned).not.toBe("");
    expect(host.server.store.crewRole(spawned)).toMatchObject({
      captainId,
      role: "implement",
      rung: 1,
      baseBranch: null,
    });
    expect(host.metadata.get(`${spawned} captain`)).toEqual({
      crew: {
        captainId,
        taskId: task.id,
        taskKey: "BBPLUGINS-1",
        role: "implement",
        rung: 1,
        baseBranch: null,
      },
    });

    // --dry-run must report exists and write nothing while attach is still missing.
    const dryRun = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--dry-run", "--json"],
      { threadId: captainId },
    );
    expect(dryRun.exitCode).toBe(0);
    expect(JSON.parse(dryRun.stdout).results[0]).toMatchObject({
      state: "exists",
      thread: spawned,
    });
    expect(host.tasks.taskThreads).toEqual([]);

    host.tasks.failing.delete("taskThreadsAttach");
    const retry = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );
    expect(retry.exitCode).toBe(0);
    expect(JSON.parse(retry.stdout).results[0]).toMatchObject({
      state: "exists",
      thread: spawned,
    });
    expect(crewSpawns(host)).toHaveLength(1);
    expect(host.tasks.taskThreads).toContainEqual(
      expect.objectContaining({ taskId: task.id, threadId: spawned }),
    );
    expect(task.status).toBe("in_progress");
  });

  test("H1: fallback reconciles an unattached restart on the next pass instead of spawning a duplicate", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    const task = host.addTask("BBPLUGINS-1", { title: "Fallback attach retry", status: "todo" });
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [
        { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
        { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" },
      ],
    });
    const initial = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );
    const failedId = String(JSON.parse(initial.stdout).results[0]?.["thread"]);
    host.setNow(host.now() + 1_000);
    host.updateThread(failedId, { status: "error", updatedAt: host.now() });
    host.events.set(failedId, [
      {
        type: "provider/error",
        createdAt: host.now(),
        data: { errorInfo: { category: "rate-limit", httpStatusCode: 429 } },
      },
    ]);
    host.retryDecisions.set(failedId, {
      requestId: "creq_1",
      observedAt: host.now() + 50,
      availability: { kind: "blocked", retryAt: host.now() + 60_000 },
      decision: { kind: "decline", reason: "beyond-maximum-wait" },
    });

    // Pass 1: spawn succeeds (metadata stamped on thread), attach fails -> fallback pauses.
    host.tasks.failing.add("taskThreadsAttach");
    await host.server.check.pass();
    expect(crewSpawns(host)).toHaveLength(2);
    const restarted = [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";
    expect(restarted).not.toBe(failedId);
    expect(host.metadata.get(`${restarted} captain`)).toEqual({
      crew: {
        captainId,
        taskId: task.id,
        taskKey: "BBPLUGINS-1",
        role: "implement",
        rung: 2,
        baseBranch: null,
        restarts: failedId,
      },
    });
    expect(host.server.store.fallback(failedId)?.newThreadId).toBeNull();

    // Pass 2: attach succeeds -> reconcile attaches `restarted` without spawning a third thread.
    host.tasks.failing.delete("taskThreadsAttach");
    await host.server.check.pass();
    expect(crewSpawns(host)).toHaveLength(2);
    expect(host.server.store.fallback(failedId)).toMatchObject({
      newThreadId: restarted,
      archived: true,
    });
    expect(host.tasks.taskThreads).toContainEqual(
      expect.objectContaining({ taskId: task.id, threadId: restarted }),
    );
  });

  test("H1: late-attached timeout retry advances todo task to in_progress and preserves rung and baseBranch", async () => {
    const host = await captainHost({ tasksDeadlineMs: 50 });
    const captainId = await newCaptain(host);
    const task = host.addTask("BBPLUGINS-1", { title: "Late attach Review", status: "todo" });
    host.tasks.attachMode = "hang-unattached";

    const first = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Review", "--base-branch", "feat/one", "--json"],
      { threadId: captainId },
    );
    expect(first.exitCode).toBe(1);
    const late = [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";
    host.attach(task.id, late, "Captain Review · 1");
    host.tasks.attachMode = "ok";

    const retry = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Review", "--base-branch", "feat/one", "--json"],
      { threadId: captainId },
    );
    expect(retry.exitCode).toBe(0);
    expect(task.status).toBe("in_progress");
    expect(host.server.store.crewRole(late)).toMatchObject({
      captainId,
      role: "review",
      rung: 1,
      baseBranch: "feat/one",
    });
  });

  test("H1: attach timeout never binds an unrelated child thread attached concurrently", async () => {
    const host = await captainHost({ tasksDeadlineMs: 50 });
    const captainId = await newCaptain(host);
    const task = host.addTask("BBPLUGINS-1", { title: "Concurrent attached child" });
    host.tasks.attachMode = "hang-unattached";
    host.spawn.onSpawn = async () => {
      host.addThread({ id: "thr_stranger", parentThreadId: captainId, status: "idle" });
      host.attach(task.id, "thr_stranger", "Implement");
    };

    const result = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );
    expect(result.exitCode).toBe(1);
    expect(host.server.store.crewRole("thr_stranger")).toBeNull();
  });

  test("H2: presetSpawnEnvironment / SDK failures return per-unit failed results and do not re-read cached CheckReader nulls", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    host.addTask("BBPLUGINS-1", { title: "Projects get fails" });
    host.sdkFailing.add("projects.get");

    const result = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).results[0]).toMatchObject({ state: "failed" });
    expect(host.sdkReads.projectsGet).toBe(1);
  });

  test("H2: multi-task dispatch keeps a started sibling when another unit fails in presetSpawnEnvironment", async () => {
    const host = await captainHost();
    host.connectedHosts.add(MAC_HOST);
    const captainId = await newCaptain(host, [
      "--name",
      "Plugins",
      "--repo",
      "bb-plugins",
      "--repo",
      "rampage",
    ]);
    const implement = host.tasks.presets.find((preset) => preset.name === "Implement");
    if (implement !== undefined) implement["environmentKind"] = "project-default";
    // rampage lives only on MAC_HOST so presetSpawnEnvironment calls projects.branches (which fails),
    // while bb-plugins lives on SERVER_HOST and uses project-default without projects.branches.
    host.projectSources.set("proj_rampage", [{ hostId: MAC_HOST, isDefault: true }]);
    host.sdkFailing.add("projects.branches");
    host.addTask("BBPLUGINS-1", { title: "Succeeds on server" });
    host.addTask("RAMPAGE-1", { title: "Fails branches on Mac" });

    const result = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "RAMPAGE-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );

    // Exit code 3 = partial (one unit started, one unit failed).
    expect(result.exitCode).toBe(3);
    const body = JSON.parse(result.stdout) as { results: Record<string, unknown>[] };
    expect(body.results).toEqual([
      expect.objectContaining({ id: "BBPLUGINS-1", state: "started" }),
      expect.objectContaining({
        id: "RAMPAGE-1",
        state: "failed",
        blockers: [
          expect.objectContaining({
            reason: "Could not open the project folder on Local Mac: Host is not connected",
          }),
        ],
      }),
    ]);
  });

  test("H2: spawnCrew honors an AbortSignal and skips store writes when aborted", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    const captain = host.server.registry.get(captainId)!;
    const task = host.addTask("BBPLUGINS-1", { title: "Aborted mid-spawn" });
    const controller = new AbortController();
    host.spawn.onSpawn = async () => {
      controller.abort(new Error("pass aborted"));
    };

    const tasks = createTasksClient(host.bb);
    const tracker = new TasksTrackerBackend(tasks);
    await expect(
      spawnCrew(
        {
          bb: host.bb,
          store: host.server.store,
          registry: host.server.registry,
          tracker,
          tasks,
          issues: host.server.issues,
          files: host.server.files,
          now: host.now,
        },
        captain,
        {
          taskId: task.id,
          taskKey: task.key,
          role: "implement",
          rung: 1,
          spec: { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
          defaults: resolveRoleDefaults("implement", host.tasks.presets),
          baseBranch: undefined,
          known: new Set(),
          signal: controller.signal,
        },
      ),
    ).rejects.toThrow("pass aborted");

    const spawned = [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";
    expect(host.server.store.crewRole(spawned)).toBeNull();
  });

  test("M3: edited Implement template overrides legacy Captain Implement · 1 preset without mixing fields, trims blanks, and dry-run matches spawn", async () => {
    const host = await captainHost();
    host.connectedHosts.add(MAC_HOST);
    const captainId = await newCaptain(host);
    const implement = host.tasks.presets.find((preset) => preset.name === "Implement");
    expect(implement).toBeDefined();
    host.tasks.presets.push({
      ...implement!,
      id: "preset_legacy_r1",
      name: "Captain Implement · 1",
      machineId: MAC_HOST,
      baseBranch: "old-branch",
      instructions: "Legacy instructions",
    });
    implement!["environmentKind"] = "project-default";
    implement!["machineId"] = "   ";
    implement!["baseBranch"] = "  ";
    implement!["instructions"] = "";

    const defaults = resolveRoleDefaults("implement", host.tasks.presets, "Captain Implement · 1");
    expect(defaults).toMatchObject({
      environmentKind: "project-default",
      machineId: null,
      baseBranch: null,
      instructions: "",
    });

    // Even when a project-default template carries a non-null baseBranch, dry-run prints the shared checkout spawn uses.
    implement!["baseBranch"] = "unused-branch";
    host.addTask("BBPLUGINS-1", { title: "Respect edited template" });
    const dryRun = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--dry-run"],
      { threadId: captainId },
    );
    expect(dryRun.exitCode).toBe(0);
    expect(dryRun.stdout).toContain("branch the shared checkout");
    expect(dryRun.stdout).not.toContain("old-branch");
    expect(dryRun.stdout).not.toContain("unused-branch");
    expect(dryRun.stdout).not.toContain(MAC_HOST);

    const spawned = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );
    expect(spawned.exitCode).toBe(0);
    expect(crewSpawns(host)[0]?.["environment"]).toEqual({ type: "project-default" });
  });

  test("M4: fallback and dispatch refuse tasks whose Tasks project or linkedBbProjectId is outside captain.repos", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    host.tasks.projects.push({
      id: "tproj_other",
      name: "Other Repo",
      prefix: "OTHER",
      linkedBbProjectId: "proj_other",
    });
    const otherTask = host.addTask("OTHER-1", {
      projectId: "tproj_other",
      title: "Foreign task",
    });
    host.addThread({
      id: "thr_crew_old",
      parentThreadId: captainId,
      status: "error",
      updatedAt: host.now(),
    });
    host.attach(otherTask.id, "thr_crew_old", "Captain Implement · 1");
    host.server.store.putCrewRole({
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
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [
        { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
        { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" },
      ],
    });

    await host.server.check.pass();
    expect(crewSpawns(host)).toHaveLength(0);
    expect(host.server.store.fallback("thr_crew_old")).toBeNull();

    // Also refuse when a repo's Tasks project was relinked to a foreign bb project.
    const pluginsProject = host.tasks.projects.find((entry) => entry.prefix === "BBPLUGINS");
    if (pluginsProject !== undefined) pluginsProject.linkedBbProjectId = "proj_other";
    host.addTask("BBPLUGINS-1", { title: "Relinked to foreign bb project" });
    const dispatchResult = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );
    expect(dispatchResult.exitCode).toBe(1);
    expect(JSON.parse(dispatchResult.stdout).results[0]).toMatchObject({ state: "failed" });
    expect(crewSpawns(host)).toHaveLength(0);
  });

  test("L6: multi-task dispatch avoids redundant getTask/listProjects and --thread skips listPresets", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    host.addTask("BBPLUGINS-1", { title: "One" });
    host.addTask("BBPLUGINS-2", { title: "Two" });
    host.tasks.calls.length = 0;

    const result = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "BBPLUGINS-2", "--role", "Implement", "--json"],
      { threadId: captainId },
    );
    expect(result.exitCode).toBe(0);
    expect(host.tasks.calls.filter((call) => call.method === "getTask")).toHaveLength(0);
    expect(host.tasks.calls.filter((call) => call.method === "listProjects")).toHaveLength(1);

    host.addThread({ id: "thr_ext", status: "idle" });
    host.tasks.calls.length = 0;
    const adopted = await host.harness.behavior.runCli(
      [
        "dispatch",
        "BBPLUGINS-1",
        "--role",
        "Implement",
        "--thread",
        "thr_ext",
        "--again",
        "--json",
      ],
      { threadId: captainId },
    );
    expect(adopted.exitCode).toBe(0);
    expect(host.tasks.calls.filter((call) => call.method === "listPresets")).toHaveLength(0);
  });

  test("L7: test-host defaults originPluginId to null when omitted and detects crew by captain metadata", async () => {
    const host = await captainHost();
    const spawned = await host.bb.sdk.threads.spawn({
      projectId: "proj_plugins",
      environment: { type: "project-default" },
      prompt: "hello",
    });
    // SDK harness stamps originPluginId: "captain" for plugin calls; verify crewSpawns sees unparented non-captain spawns.
    expect(crewSpawns(host)).toHaveLength(1);
    expect(host.threads.get(spawned.id)?.id).toMatch(/^thr_crew/u);
  });
});

describe("BBP-168 review round 2 repros", () => {
  test("R2-1: errored crew thread before attach still falls back instead of getting poisoned by noFallback", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    const task = host.addTask("BBPLUGINS-1", { title: "Error before attach" });
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [
        { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
        { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" },
      ],
    });
    host.tasks.failing.add("taskThreadsAttach");
    await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      {
        threadId: captainId,
      },
    );
    const crew1 = [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";
    host.setNow(host.now() + 1_000);
    host.updateThread(crew1, { status: "error", updatedAt: host.now() });
    host.events.set(crew1, [
      {
        type: "provider/error",
        createdAt: host.now(),
        data: { errorInfo: { category: "rate-limit", httpStatusCode: 429 } },
      },
    ]);
    host.retryDecisions.set(crew1, {
      requestId: "creq_1",
      observedAt: host.now() + 50,
      availability: { kind: "blocked", retryAt: host.now() + 60_000 },
      decision: { kind: "decline", reason: "beyond-maximum-wait" },
    });

    // Pass 1 while attach is still failing: must not poison with noFallback.
    await host.server.check.pass();
    host.tasks.failing.delete("taskThreadsAttach");
    // Pass 2 after attach recovers: crew1 attaches and falls back to rung 2.
    await host.server.check.pass();

    expect(host.tasks.taskThreads).toContainEqual(
      expect.objectContaining({ taskId: task.id, threadId: crew1 }),
    );
    expect(host.server.store.fallback(crew1)).toMatchObject({ toRung: 2, archived: true });
    expect(crewSpawns(host)).toHaveLength(2);
  });

  test("R2-1b: 3-rung fallback climbs to rung 3 when rung 2 errors before attach instead of looping on rung 2", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    const task = host.addTask("BBPLUGINS-1", { title: "3-rung error before attach" });
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [
        { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
        { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "high" },
        { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" },
      ],
    });
    const initial = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );
    const rung1 = String(JSON.parse(initial.stdout).results[0]?.["thread"]);
    host.setNow(host.now() + 1_000);
    host.updateThread(rung1, { status: "error", updatedAt: host.now() });
    host.events.set(rung1, [
      {
        type: "provider/error",
        createdAt: host.now(),
        data: { errorInfo: { category: "rate-limit", httpStatusCode: 429 } },
      },
    ]);
    host.retryDecisions.set(rung1, {
      requestId: "creq_1",
      observedAt: host.now() + 50,
      availability: { kind: "blocked", retryAt: host.now() + 60_000 },
      decision: { kind: "decline", reason: "beyond-maximum-wait" },
    });

    // Pass 1: rung 2 spawns with metadata, attach fails.
    host.tasks.failing.add("taskThreadsAttach");
    await host.server.check.pass();
    const rung2 = [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";
    expect(rung2).not.toBe(rung1);

    // Before Pass 2, rung 2 also hits 429 while still unattached.
    host.setNow(host.now() + 1_000);
    host.updateThread(rung2, { status: "error", updatedAt: host.now() });
    host.events.set(rung2, [
      {
        type: "provider/error",
        createdAt: host.now(),
        data: { errorInfo: { category: "rate-limit", httpStatusCode: 429 } },
      },
    ]);
    host.retryDecisions.set(rung2, {
      requestId: "creq_2",
      observedAt: host.now() + 50,
      availability: { kind: "blocked", retryAt: host.now() + 60_000 },
      decision: { kind: "decline", reason: "beyond-maximum-wait" },
    });

    host.tasks.failing.delete("taskThreadsAttach");
    await host.server.check.pass();
    // Pass 2 reconciles rung 2, finishes rung 1's fallback (archiving rung 1), and starts rung 3.
    expect(host.tasks.taskThreads).toContainEqual(
      expect.objectContaining({ taskId: task.id, threadId: rung2 }),
    );
    expect(host.server.store.fallback(rung1)).toMatchObject({
      toRung: 2,
      newThreadId: rung2,
      archived: true,
    });
    expect(host.server.store.fallback(rung2)).toMatchObject({
      fromRung: 2,
      toRung: 3,
      archived: true,
    });
    expect(crewSpawns(host)).toHaveLength(3);
    expect(crewSpawns(host)[2]).toMatchObject({ providerId: "codex" });
  });

  test("R2-2: a fallback spawn that finishes after captainDeadlineMs yields no duplicate on the next pass", async () => {
    const host = await captainHost({ captainDeadlineMs: 80 });
    const captainId = await newCaptain(host);
    host.addTask("BBPLUGINS-1", { title: "Slow worktree spawn" });
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [
        { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
        { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" },
      ],
    });
    const initial = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );
    const failedId = String(JSON.parse(initial.stdout).results[0]?.["thread"]);
    host.setNow(host.now() + 1_000);
    host.updateThread(failedId, { status: "error", updatedAt: host.now() });
    host.events.set(failedId, [
      {
        type: "provider/error",
        createdAt: host.now(),
        data: { errorInfo: { category: "rate-limit", httpStatusCode: 429 } },
      },
    ]);
    host.retryDecisions.set(failedId, {
      requestId: "creq_1",
      observedAt: host.now() + 50,
      availability: { kind: "blocked", retryAt: host.now() + 60_000 },
      decision: { kind: "decline", reason: "beyond-maximum-wait" },
    });

    host.spawn.onSpawn = async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
    };
    await host.server.check.pass();
    // Wait for the in-flight threads.spawn to finish creating thr_crew2.
    await new Promise((resolve) => setTimeout(resolve, 100));
    host.spawn.onSpawn = undefined;

    await host.server.check.pass();

    expect(crewSpawns(host)).toHaveLength(2);
    const restarted = [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";
    expect(restarted).not.toBe(failedId);
    expect(host.server.store.fallback(failedId)).toMatchObject({
      newThreadId: restarted,
      archived: true,
    });
    expect(host.server.store.crewRole(restarted)).toMatchObject({
      captainId,
      role: "implement",
      rung: 2,
    });
  });

  test("R2-3: --again followed by a fallback spawns rung 2 instead of picking the abandoned earlier thread", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    host.addTask("BBPLUGINS-1", { title: "Again then fallback" });
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [
        { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
        { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" },
      ],
    });
    host.tasks.failing.add("taskThreadsAttach");
    await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      {
        threadId: captainId,
      },
    );
    const abandoned = [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";

    host.tasks.failing.delete("taskThreadsAttach");
    host.setNow(host.now() + 1_000);
    const again = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--again", "--json"],
      { threadId: captainId },
    );
    const second = String(JSON.parse(again.stdout).results[0]?.["thread"]);
    expect(second).not.toBe(abandoned);

    host.setNow(host.now() + 1_000);
    host.updateThread(second, { status: "error", updatedAt: host.now() });
    host.events.set(second, [
      {
        type: "provider/error",
        createdAt: host.now(),
        data: { errorInfo: { category: "rate-limit", httpStatusCode: 429 } },
      },
    ]);
    host.retryDecisions.set(second, {
      requestId: "creq_1",
      observedAt: host.now() + 50,
      availability: { kind: "blocked", retryAt: host.now() + 60_000 },
      decision: { kind: "decline", reason: "beyond-maximum-wait" },
    });

    await host.server.check.pass();

    const fallback = host.server.store.fallback(second);
    expect(fallback?.newThreadId).not.toBe(abandoned);
    expect(fallback?.newThreadId).toBeTruthy();
    expect(crewSpawns(host)).toHaveLength(3);
    expect(crewSpawns(host)[2]).toMatchObject({ providerId: "codex" });
  });

  test("R2-4: adoption rewrites the thread's captain metadata to the new task and role", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    const task1 = host.addTask("BBPLUGINS-1", { title: "Original task" });
    const task2 = host.addTask("BBPLUGINS-2", { title: "Adopted task" });
    host.tasks.failing.add("taskThreadsAttach");
    await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      {
        threadId: captainId,
      },
    );
    const crew1 = [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";

    host.tasks.failing.delete("taskThreadsAttach");
    const adopted = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-2", "--role", "Review", "--thread", crew1, "--json"],
      { threadId: captainId },
    );
    expect(adopted.exitCode).toBe(0);
    expect(host.metadata.get(`${crew1} captain`)).toEqual({
      crew: {
        captainId,
        taskId: task2.id,
        taskKey: "BBPLUGINS-2",
        role: "review",
        rung: null,
        baseBranch: null,
      },
    });
    // Subsequent check pass must not attach crew1 back to task1.
    await host.server.check.pass();
    expect(
      host.tasks.taskThreads.some((row) => row.taskId === task1.id && row.threadId === crew1),
    ).toBe(false);
  });

  test("R2-5: ownedBbProjectId waits when listProjects fails and refuses when project is relinked or missing", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    host.addTask("BBPLUGINS-1", { title: "Relinked during listProjects outage" });
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [
        { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
        { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" },
      ],
    });
    const initial = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );
    const failedId = String(JSON.parse(initial.stdout).results[0]?.["thread"]);
    const markFailed = () => {
      host.setNow(host.now() + 1_000);
      const updatedAt = host.now();
      host.updateThread(failedId, { status: "error", updatedAt });
      host.events.set(failedId, [
        {
          type: "provider/error",
          createdAt: updatedAt,
          data: { errorInfo: { category: "rate-limit", httpStatusCode: 429 } },
        },
      ]);
      host.retryDecisions.set(failedId, {
        requestId: `creq_${updatedAt}`,
        observedAt: updatedAt + 50,
        availability: { kind: "blocked", retryAt: updatedAt + 60_000 },
        decision: { kind: "decline", reason: "beyond-maximum-wait" },
      });
      return updatedAt;
    };

    // Phase 1: listProjects fails while project is relinked -> must wait (no fallback AND no noFallback notice).
    const t1 = markFailed();
    const proj = host.tasks.projects.find((entry) => entry.prefix === "BBPLUGINS");
    if (proj !== undefined) proj.linkedBbProjectId = "proj_other";
    host.tasks.failing.add("listProjects");
    await host.server.check.pass();
    expect(host.server.store.fallback(failedId)).toBeNull();
    expect(host.server.store.noticeSeenAt(NOTICE.noFallback(failedId, t1))).toBeNull();

    // Phase 2: listProjects recovers -> relinked project is refused with a noFallback notice.
    host.tasks.failing.delete("listProjects");
    await host.server.check.pass();
    expect(host.server.store.fallback(failedId)).toBeNull();
    expect(host.server.store.noticeSeenAt(NOTICE.noFallback(failedId, t1))).not.toBeNull();

    // Phase 3: missing project is also refused with a noFallback notice (never opens a fallback).
    host.tasks.projects = host.tasks.projects.filter((entry) => entry.prefix !== "BBPLUGINS");
    const t2 = markFailed();
    await host.server.check.pass();
    expect(host.server.store.fallback(failedId)).toBeNull();
    expect(host.server.store.noticeSeenAt(NOTICE.noFallback(failedId, t2))).not.toBeNull();
    expect(crewSpawns(host)).toHaveLength(1);
  });

  test("R2-6a: check.pass(signal) abort stops runFallbacks before post-abort store writes, attach, or steer", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    host.addTask("BBPLUGINS-1", { title: "Abort check pass mid-fallback" });
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [
        { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
        { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" },
      ],
    });
    const initial = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );
    const failedId = String(JSON.parse(initial.stdout).results[0]?.["thread"]);
    host.setNow(host.now() + 1_000);
    host.updateThread(failedId, { status: "error", updatedAt: host.now() });
    host.events.set(failedId, [
      {
        type: "provider/error",
        createdAt: host.now(),
        data: { errorInfo: { category: "rate-limit", httpStatusCode: 429 } },
      },
    ]);
    host.retryDecisions.set(failedId, {
      requestId: "creq_1",
      observedAt: host.now() + 50,
      availability: { kind: "blocked", retryAt: host.now() + 60_000 },
      decision: { kind: "decline", reason: "beyond-maximum-wait" },
    });
    const controller = new AbortController();
    let storeFallbackCallsAfterAbort = 0;
    const origFallback = host.server.store.fallback.bind(host.server.store);
    host.server.store.fallback = (id: string) => {
      if (controller.signal.aborted) storeFallbackCallsAfterAbort += 1;
      return origFallback(id);
    };
    let spawnedDuringAbort = "";
    host.spawn.onSpawn = async (threadId) => {
      spawnedDuringAbort = threadId;
      controller.abort(new Error("disposed"));
    };

    await expect(host.server.check.pass(controller.signal)).rejects.toThrow("disposed");
    expect(spawnedDuringAbort).not.toBe("");
    // Pins `signal` into `spawnCrew`: no crew_roles row and no Tasks attach after abort.
    expect(host.server.store.crewRole(spawnedDuringAbort)).toBeNull();
    expect(host.tasks.taskThreads.some((row) => row.threadId === spawnedDuringAbort)).toBe(false);
    // Pins `advance`'s abort rethrow: abort is not swallowed into a "paused" warning.
    expect(host.logs().some((entry) => entry.message.includes("paused, next pass retries"))).toBe(
      false,
    );
    expect(storeFallbackCallsAfterAbort).toBe(0);
    expect(origFallback(failedId)?.newThreadId).toBeNull();
    expect(host.sent.filter((message) => message.threadId === captainId)).toEqual([]);
  });

  test("R2-6b: test-host defaults originPluginId to null on origin cli spawn", async () => {
    const host = await captainHost();
    const spawned = await host.bb.sdk.threads.spawn({
      projectId: "proj_plugins",
      environment: { type: "project-default" },
      origin: "cli",
      prompt: "hello",
    });
    expect(host.threads.get(spawned.id)?.originPluginId).toBeNull();
  });
});

describe("BBP-168 review round 3 regressions", () => {
  const TWO_RUNGS = {
    role: "implement" as const,
    rungs: [
      { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
      { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" },
    ],
  };

  async function dispatched(key = "BBPLUGINS-1", status = "todo") {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    const task = host.addTask(key, { title: "T", status });
    const res = await host.harness.behavior.runCli(
      ["dispatch", key, "--role", "Implement", "--json"],
      { threadId: captainId },
    );
    expect(res.exitCode).toBe(0);
    const crew1 = String(JSON.parse(res.stdout).results[0].thread);
    return { host, captainId, task, crew1 };
  }

  test("R3-A (M1): a crew thread detached in Tasks stays detached and dispatch starts a new one", async () => {
    const { host, captainId, task, crew1 } = await dispatched();
    host.tasks.taskThreads = host.tasks.taskThreads.filter((row) => row.threadId !== crew1);
    await host.server.check.pass();
    expect(
      host.tasks.taskThreads.some((row) => row.taskId === task.id && row.threadId === crew1),
    ).toBe(false);
    const again = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );
    expect(JSON.parse(again.stdout).results[0].state).toBe("started");
    expect(crewSpawns(host)).toHaveLength(2);
  });

  test("R3-B (M2): a task moved back to backlog while its crew thread idles stays in backlog", async () => {
    const { host, task, crew1 } = await dispatched();
    expect(task.status).toBe("in_progress");
    host.updateThread(crew1, { status: "idle" });
    task.status = "backlog";
    await host.server.check.pass();
    expect(task.status).toBe("backlog");
  });

  test("R3-C (M2): adopting an idle thread onto a todo task leaves the task todo", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    const task = host.addTask("BBPLUGINS-1", { title: "Adopt", status: "todo" });
    host.addThread({ id: "thr_loose", status: "idle", parentThreadId: null } as never);
    const res = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--thread", "thr_loose", "--json"],
      { threadId: captainId },
    );
    expect(res.exitCode).toBe(0);
    expect(task.status).toBe("todo");
    await host.server.check.pass();
    expect(task.status).toBe("todo");
  });

  test("R3-D (M3): a failed plugin-metadata read does not skip the Captain's pass", async () => {
    const { host } = await dispatched();
    host.harness.sdk.stub("threads.experimental_listPluginMetadata", async () => {
      throw new Error("metadata read timed out");
    });
    const result = await host.server.check.pass();
    expect(result.skipped).toEqual([]);
  });

  test("R3-E: a check pass inside threads.spawn (before dispatch attaches) converges to one thread and one row", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    const task = host.addTask("BBPLUGINS-1", { title: "Race", status: "todo" });
    let raced = false;
    host.spawn.onSpawn = async () => {
      if (raced) return;
      raced = true;
      await host.server.check.pass();
    };
    const res = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--base-branch", "feat/x", "--json"],
      { threadId: captainId },
    );
    const out = JSON.parse(res.stdout).results[0];
    expect(res.exitCode).toBe(0);
    expect(out.state).toBe("started");
    expect(crewSpawns(host)).toHaveLength(1);
    expect(host.tasks.taskThreads.filter((row) => row.taskId === task.id)).toHaveLength(1);
    expect(host.server.store.crewRole(out.thread)).toMatchObject({ rung: 1, baseBranch: "feat/x" });
    expect(task.status).toBe("in_progress");
  });

  test("R3-F (L6): reconcile does not advance a task that moved to a Tasks project outside captain.repos (attached path included)", async () => {
    // 1. Already-attached crew after dispatch.
    const { host, task } = await dispatched();
    host.tasks.projects.push({
      id: "tproj_other",
      name: "Other",
      prefix: "OTHER",
      linkedBbProjectId: "proj_other",
    });
    Object.assign(task, {
      projectId: "tproj_other",
      key: "OTHER-1",
      formerKeys: ["BBPLUGINS-1"],
      status: "todo",
    });
    await host.server.check.pass();
    expect(task.status).toBe("todo");

    // 2. Never-attached crew whose row already appeared in Tasks after the task moved to another project.
    const host2 = await captainHost({ tasksDeadlineMs: 50 });
    const captain2 = await newCaptain(host2);
    const task2 = host2.addTask("BBPLUGINS-1", { title: "Moved before reconcile", status: "todo" });
    host2.tasks.attachMode = "hang-unattached";
    const first = await host2.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captain2 },
    );
    expect(first.exitCode).toBe(1);
    const late = [...host2.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";
    host2.tasks.attachMode = "ok";
    host2.attach(task2.id, late, "Captain Implement · 1");
    host2.tasks.projects.push({
      id: "tproj_other",
      name: "Other",
      prefix: "OTHER",
      linkedBbProjectId: "proj_other",
    });
    Object.assign(task2, {
      projectId: "tproj_other",
      key: "OTHER-1",
      formerKeys: ["BBPLUGINS-1"],
      status: "todo",
    });
    await host2.server.check.pass();
    expect(task2.status).toBe("todo");
    expect(host2.server.store.crewRole(late)?.attachedAt).toBeNull();
  });

  test("R3-G (L5): after check.pass(signal) aborts, no fallback wake is steered and no store write follows", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    host.addTask("BBPLUGINS-1", { title: "One" });
    host.addTask("BBPLUGINS-2", { title: "Two" });
    await host.harness.behavior.callRpc("setLadder", TWO_RUNGS);
    const ids: string[] = [];
    for (const key of ["BBPLUGINS-1", "BBPLUGINS-2"]) {
      const res = await host.harness.behavior.runCli(
        ["dispatch", key, "--role", "Implement", "--json"],
        { threadId: captainId },
      );
      ids.push(String(JSON.parse(res.stdout).results[0].thread));
    }
    host.setNow(host.now() + 1_000);
    for (const id of ids) {
      host.updateThread(id, { status: "error", updatedAt: host.now() });
      host.events.set(id, [
        {
          type: "provider/error",
          createdAt: host.now(),
          data: { errorInfo: { category: "rate-limit", httpStatusCode: 429 } },
        },
      ]);
      host.retryDecisions.set(id, {
        requestId: `creq_${id}`,
        observedAt: host.now() + 50,
        availability: { kind: "blocked", retryAt: host.now() + 60_000 },
        decision: { kind: "decline", reason: "beyond-maximum-wait" },
      });
    }
    const controller = new AbortController();
    let n = 0;
    host.spawn.onSpawn = async () => {
      n += 1;
      if (n === 2) controller.abort(new Error("disposed"));
    };
    await expect(host.server.check.pass(controller.signal)).rejects.toThrow("disposed");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(host.sent.filter((message) => message.threadId === captainId)).toEqual([]);
    expect(host.server.store.fallback(ids[0] ?? "")?.wokeAt ?? null).toBeNull();
  });

  test("R3-M3: hung attaches stay inside reconcile's budget without skipping the Captain pass, and reconciled crew takes at most one crewSnapshot", async () => {
    const host = await captainHost({ tasksDeadlineMs: 400, captainDeadlineMs: 900 });
    const captainId = await newCaptain(host);
    host.addTask("BBPLUGINS-1", { title: "One" });
    host.addTask("BBPLUGINS-2", { title: "Two" });
    host.addTask("BBPLUGINS-3", { title: "Three" });
    host.tasks.failing.add("taskThreadsAttach");
    for (const key of ["BBPLUGINS-1", "BBPLUGINS-2", "BBPLUGINS-3"]) {
      await host.harness.behavior.runCli(["dispatch", key, "--role", "Implement", "--json"], {
        threadId: captainId,
      });
    }
    host.tasks.failing.delete("taskThreadsAttach");
    host.tasks.attachMode = "hang-unattached";

    const result = await host.server.check.pass();
    expect(result.skipped).toEqual([]);

    // Once reconciled, an idle crew pass uses 1 crewSnapshot and an active crew pass uses 0.
    host.tasks.attachMode = "ok";
    await host.server.check.pass();
    const firstCrew = [...host.threads.keys()].find((id) => id.startsWith("thr_crew")) ?? "";
    host.tasks.calls.length = 0;
    await host.server.check.pass();
    expect(host.tasks.calls.filter((call) => call.method === "crewSnapshot")).toHaveLength(0);

    host.updateThread(firstCrew, { status: "idle" });
    host.tasks.calls.length = 0;
    await host.server.check.pass();
    expect(host.tasks.calls.filter((call) => call.method === "crewSnapshot")).toHaveLength(1);
  });

  test("R3-L6: a fallback whose task was deleted closes and wakes the Captain once with task not found", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    const task = host.addTask("BBPLUGINS-1", { title: "Deleted before fallback" });
    await host.harness.behavior.callRpc("setLadder", TWO_RUNGS);
    host.tasks.failing.add("taskThreadsAttach");
    await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      {
        threadId: captainId,
      },
    );
    const crew1 = [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";
    host.tasks.failing.delete("taskThreadsAttach");

    // Delete the task and fail the unattached crew on 429.
    host.tasks.tasks = host.tasks.tasks.filter((entry) => entry.id !== task.id);
    host.setNow(host.now() + 1_000);
    host.updateThread(crew1, { status: "error", updatedAt: host.now() });
    host.events.set(crew1, [
      {
        type: "provider/error",
        createdAt: host.now(),
        data: { errorInfo: { category: "rate-limit", httpStatusCode: 429 } },
      },
    ]);
    host.retryDecisions.set(crew1, {
      requestId: "creq_del",
      observedAt: host.now() + 50,
      availability: { kind: "blocked", retryAt: host.now() + 60_000 },
      decision: { kind: "decline", reason: "beyond-maximum-wait" },
    });

    await host.server.check.pass();
    await host.server.check.pass();
    expect(host.server.store.fallback(crew1)).toMatchObject({
      toRung: null,
      skipped: ["task not found"],
    });
    expect(host.server.store.fallback(crew1)?.wokeAt).not.toBeNull();
    expect(host.server.store.openFallbacks(captainId)).toEqual([]);
    const wakes = host.sent.filter((message) => message.threadId === captainId);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.text).toContain("task not found");
  });

  test("R3-L7: adoption writes metadata before attaching, fails cleanly when metadata write fails, and rolls back metadata if attach fails", async () => {
    // 1. Metadata write fails: no attach, old binding intact, clear error.
    const host = await captainHost({ metadataDown: true });
    const captainId = await newCaptain(host);
    const task1 = host.addTask("BBPLUGINS-1", { title: "Original" });
    const task2 = host.addTask("BBPLUGINS-2", { title: "Target" });
    const first = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );
    const crew1 = String(JSON.parse(first.stdout).results[0].thread);
    const prevMeta = structuredClone(host.metadata.get(`${crew1} captain`));

    const failedMeta = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-2", "--role", "Review", "--thread", crew1, "--json"],
      { threadId: captainId },
    );
    expect(failedMeta.exitCode).toBe(1);
    expect(JSON.parse(failedMeta.stdout).results[0]).toMatchObject({
      state: "failed",
      blockers: [
        expect.objectContaining({
          reason: expect.stringContaining("could not update thread metadata"),
        }),
      ],
    });
    expect(host.metadata.get(`${crew1} captain`)).toEqual(prevMeta);
    expect(
      host.tasks.taskThreads.some((row) => row.taskId === task2.id && row.threadId === crew1),
    ).toBe(false);
    expect(
      host.tasks.taskThreads.some((row) => row.taskId === task1.id && row.threadId === crew1),
    ).toBe(true);

    // 2. Attach fails after metadata write: metadata rolls back to old binding.
    const host2 = await captainHost();
    const captain2 = await newCaptain(host2);
    const t1 = host2.addTask("BBPLUGINS-1", { title: "Original" });
    const t2 = host2.addTask("BBPLUGINS-2", { title: "Target" });
    const init2 = await host2.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captain2 },
    );
    const crew2 = String(JSON.parse(init2.stdout).results[0].thread);
    const prevMeta2 = structuredClone(host2.metadata.get(`${crew2} captain`));
    host2.tasks.failing.add("taskThreadsAttach");

    const failedAttach = await host2.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-2", "--role", "Review", "--thread", crew2, "--json"],
      { threadId: captain2 },
    );
    expect(failedAttach.exitCode).toBe(1);
    expect(host2.metadata.get(`${crew2} captain`)).toEqual(prevMeta2);
    expect(
      host2.tasks.taskThreads.some((row) => row.taskId === t2.id && row.threadId === crew2),
    ).toBe(false);
    expect(
      host2.tasks.taskThreads.some((row) => row.taskId === t1.id && row.threadId === crew2),
    ).toBe(true);
  });

  test("R3-L8: tampered pluginMetadata cannot override spawn-written crew_roles, inject taskKey text, or cross Captains", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    const task = host.addTask("BBPLUGINS-1", { title: "Tamper test" });
    await host.harness.behavior.callRpc("setLadder", TWO_RUNGS);
    const init = await host.harness.behavior.runCli(
      ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"],
      { threadId: captainId },
    );
    const crew1 = String(JSON.parse(init.stdout).results[0].thread);

    // Crew mutates its own metadata baseBranch and taskKey; spawn-written crew_roles has baseBranch: null.
    host.metadata.set(`${crew1} captain`, {
      crew: {
        captainId,
        taskId: task.id,
        taskKey: "BBPLUGINS-1 && evil",
        role: "implement",
        rung: 1,
        baseBranch: "evil/branch",
      },
    });
    // Also add an unattached child claiming another Captain's id -> must be ignored by reconcile.
    host.addThread({
      id: "thr_foreign_meta",
      status: "active",
      parentThreadId: captainId,
    } as never);
    host.metadata.set("thr_foreign_meta captain", {
      crew: {
        captainId: "thr_other_captain",
        taskId: task.id,
        taskKey: "BBPLUGINS-1",
        role: "implement",
        rung: 1,
        baseBranch: null,
      },
    });

    host.setNow(host.now() + 1_000);
    host.updateThread(crew1, { status: "error", updatedAt: host.now() });
    host.events.set(crew1, [
      {
        type: "provider/error",
        createdAt: host.now(),
        data: { errorInfo: { category: "rate-limit", httpStatusCode: 429 } },
      },
    ]);
    host.retryDecisions.set(crew1, {
      requestId: "creq_tamper",
      observedAt: host.now() + 50,
      availability: { kind: "blocked", retryAt: host.now() + 60_000 },
      decision: { kind: "decline", reason: "beyond-maximum-wait" },
    });

    await host.server.check.pass();
    // Restarted thread kept baseBranch: null (not "evil/branch") and tracker's key "BBPLUGINS-1".
    expect(host.server.store.fallback(crew1)).toMatchObject({
      taskKey: "BBPLUGINS-1",
      baseBranch: null,
      toRung: 2,
    });
    expect(host.tasks.taskThreads.some((row) => row.threadId === "thr_foreign_meta")).toBe(false);
    const wake = host.sent.find((message) => message.threadId === captainId)?.text ?? "";
    expect(wake).toContain("BBPLUGINS-1");
    expect(wake).not.toContain("evil");
  });
});
