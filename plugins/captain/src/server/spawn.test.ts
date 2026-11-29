import { describe, expect, test } from "vitest";
import { buildSeedPrompt, crewThreadTitle, displayWidth, presetSpawnEnvironment } from "./spawn.ts";
import { captainHost, MAC_HOST, newCaptain, SERVER_HOST } from "./test-host.ts";

describe("crew seed prompt and title", () => {
  test("buildSeedPrompt matches scott-tasks delegate seed prompt format", () => {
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

      You are working on task TASK-1. Use the bb tasks CLI: comment substantive updates (bb tasks comment TASK-1 --body ...), attach result artifacts, set status when done (bb tasks update TASK-1 --status in_review) or explain blockage in a comment. Your thread is already attached to the task.

      ## Preset instructions

      Prefer focused changes.

      ## Additional instructions

      Run the backend gates.
      "
    `);
  });

  test.each([
    {
      name: "keeps the built-in report-back contract by default",
      extra: {},
      contract: "set status when done (bb tasks update CRW-1 --status in_review)",
    },
    {
      name: "replaces the report-back contract with the dispatch's own",
      extra: {
        parentNotifications: "stuck" as const,
        reportContract:
          "Report with bb tasks comment CRW-1 --notify-parent; start with Final: or Blocked:.",
      },
      contract:
        "Report with bb tasks comment CRW-1 --notify-parent; start with Final: or Blocked:.",
    },
    {
      name: "omits the report-back contract for a stuck dispatch without one",
      extra: { parentNotifications: "stuck" as const },
      contract: null,
    },
  ])("$name", ({ extra, contract }) => {
    const prompt = buildSeedPrompt({
      task: { key: "CRW-1", title: "Crew task", description: "" },
      project: { name: "Crew", linkedBbProjectId: "proj_demo" },
      subtasks: [],
      attachments: [],
      recentComments: [],
      presetInstructions: "",
      extraInstructions: "Follow crew.md.",
      ...extra,
    });
    const sections = prompt.split(/^## /mu).map((section) => section.trim());
    const reportSections = sections.filter((section) => section.startsWith("Report-back contract"));
    expect(reportSections).toEqual(contract === null ? [] : [expect.stringContaining(contract)]);
    expect(sections.at(-1)).toBe("Additional instructions\n\nFollow crew.md.");
  });

  test("bounds crew thread titles by display width", () => {
    const title = crewThreadTitle({ key: "TASK-1", title: "调".repeat(100) });
    expect(title).toBe(`TASK-1 · ${"调".repeat(55)}`);
    expect(displayWidth(title)).toBeLessThanOrEqual(120);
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

    const crewSpawn = host.harness.inspection.sdk
      .callsTo("threads.spawn")
      .map(([args]) => args as Record<string, unknown>)
      .find((args) => args["parentThreadId"] === captainId);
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
    expect(prompt).toContain("spec.md · 01JATT00000000000000000001");
    expect(prompt).toContain("diagram.png · 01JATT00000000000000000002");
    expect(prompt.match(/01JATT00000000000000000001/gu)).toHaveLength(2); // list line + fetch line, deduplicated once
    expect(prompt).not.toContain("Comment 1");
    expect(prompt).toContain("### Worker · agent · 2026-07-15T17:02:00.000Z\n\nComment 2");
    expect(prompt).toContain("### Worker · agent · 2026-07-15T17:06:00.000Z\n\nComment 6");
    expect(prompt).toContain("## Report-back contract");
    expect(prompt).toContain("--notify-parent");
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

  test("maps spawn target errors to friendly messages while passing 400 invalid_request through", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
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
          reason: `Could not create a worktree on ${SERVER_HOST} from the default branch: Host is not connected`,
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
    const spawnsBefore = host.harness.inspection.sdk.callsTo("threads.spawn").length;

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
    expect(host.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(spawnsBefore);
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
    const crewSpawn = host.harness.inspection.sdk
      .callsTo("threads.spawn")
      .map(([args]) => args as Record<string, unknown>)
      .find((args) => args["parentThreadId"] === captainId);
    expect(crewSpawn).toMatchObject({
      providerId: "claude-code",
      model: "claude-opus-5-5",
      reasoningLevel: "high",
      permissionMode: "full",
    });
  });
});
