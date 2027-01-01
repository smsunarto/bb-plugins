import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { NewThreadRequest } from "@get-bb/plugin-sdk";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import plugin from "./server";
import type { StartThreadsRequest } from "../contract/new-thread";

function baseRequest(overrides: Partial<NewThreadRequest> = {}): NewThreadRequest {
  return {
    projectId: "proj_git",
    providerId: "anthropic",
    model: "claude-opus-4-6",
    reasoningLevel: "high",
    permissionMode: "auto",
    serviceTier: "fast",
    sessionOptions: { daybreak: true },
    executionInputSources: {
      providerId: "explicit",
      model: "explicit",
      reasoningLevel: "explicit",
      serviceTier: "explicit",
    },
    environment: {
      type: "host",
      hostId: "host_1",
      workspace: {
        type: "unmanaged",
        path: null,
        branch: { kind: "existing", name: "release/v2" },
      },
    },
    input: [{ type: "text", text: "Implement caching", mentions: [] }],
    ...overrides,
  };
}

describe("startThreads batch RPC", () => {
  it("keeps startThread intact alongside startThreads", async () => {
    const spawn = vi.fn().mockResolvedValue({ id: "thr_single" });
    const { bb, harness } = createFakePluginHost({
      pluginId: "t3-composer",
      sdk: { threads: { spawn } },
    });
    onTestFinished(() => harness.lifecycle.dispose());
    await plugin(bb);

    const result = await harness.behavior.callRpc("startThread", baseRequest());
    expect(result).toEqual({ threadId: "thr_single" });
    expect(spawn).toHaveBeenCalledOnce();
  });

  // bb starts a thread in "auto" when the mode has no source and the project remembers another provider.
  it("starts every thread in the permission mode the composer showed, picked by hand or not", async () => {
    const spawn = vi.fn().mockResolvedValue({ id: "thr_mode" });
    const { bb, harness } = createFakePluginHost({
      pluginId: "t3-composer",
      sdk: { threads: { spawn } },
    });
    onTestFinished(() => harness.lifecycle.dispose());
    await plugin(bb);
    const request = baseRequest({
      permissionMode: "full",
      executionInputSources: { providerId: "explicit" },
      environment: { type: "host", hostId: "host_1", workspace: { type: "personal" } },
    });

    await harness.behavior.callRpc("startThread", request);
    await harness.behavior.callRpc("startThreads", {
      request,
      targets: [
        { providerId: "anthropic", model: "claude-opus-4-6", reasoningLevel: "high" },
        { providerId: "openai", model: "gpt-5.4", reasoningLevel: "medium" },
      ],
    });

    expect(spawn).toHaveBeenCalledTimes(3);
    for (const [spawned] of spawn.mock.calls) {
      expect(spawned).toMatchObject({
        permissionMode: "full",
        executionInputSources: { providerId: "explicit", permissionMode: "explicit" },
      });
    }
  });

  it("spawns all selected models in parallel and forces isolated worktrees for Git projects", async () => {
    let counter = 0;
    const spawn = vi.fn().mockImplementation(async () => ({ id: `thr_fan_${++counter}` }));
    const getProject = vi.fn().mockResolvedValue({
      id: "proj_git",
      kind: "standard",
      name: "Repo",
      gitRemoteUrl: "git@github.com:org/repo.git",
      sources: [{ id: "src_1", hostId: "host_1", isDefault: true, path: "/repo" }],
      createdAt: 0,
      updatedAt: 0,
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "t3-composer",
      sdk: {
        threads: { spawn },
        projects: { get: getProject },
      },
    });
    onTestFinished(() => harness.lifecycle.dispose());
    await plugin(bb);

    const payload: StartThreadsRequest = {
      request: baseRequest(),
      targets: [
        { providerId: "anthropic", model: "claude-opus-4-6", reasoningLevel: "high" },
        { providerId: "openai", model: "gpt-5.4", reasoningLevel: "medium" },
      ],
    };

    const response = await harness.behavior.callRpc("startThreads", payload);
    expect(response).toEqual({
      results: [
        { providerId: "anthropic", model: "claude-opus-4-6", threadId: "thr_fan_1" },
        { providerId: "openai", model: "gpt-5.4", threadId: "thr_fan_2" },
      ],
    });
    expect(spawn).toHaveBeenCalledTimes(2);

    // First target: forced managed-worktree preserving hostId and base branch, keeps same-provider serviceTier
    expect(spawn).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        providerId: "anthropic",
        model: "claude-opus-4-6",
        reasoningLevel: "high",
        serviceTier: "fast",
        environment: {
          type: "host",
          hostId: "host_1",
          workspace: {
            type: "managed-worktree",
            baseBranch: { kind: "named", name: "release/v2" },
          },
        },
        visibility: "visible",
      }),
    );

    // Second target: forced managed-worktree, strips source-provider-only serviceTier & sessionOptions
    const secondCall = spawn.mock.calls[1]![0] as Record<string, unknown>;
    expect(secondCall.providerId).toBe("openai");
    expect(secondCall.model).toBe("gpt-5.4");
    expect(secondCall.reasoningLevel).toBe("medium");
    expect(secondCall.serviceTier).toBeUndefined();
    expect(secondCall.sessionOptions).toBeUndefined();
    expect(secondCall.environment).toEqual({
      type: "host",
      hostId: "host_1",
      workspace: {
        type: "managed-worktree",
        baseBranch: { kind: "named", name: "release/v2" },
      },
    });
  });

  it("forces managed-worktree for provider project-checkout and local-only Git repos", async () => {
    const spawn = vi.fn().mockResolvedValue({ id: "thr_local_git" });
    const getProject = vi.fn().mockResolvedValue({
      id: "proj_local_git",
      kind: "standard",
      name: "Local Git Repo",
      gitRemoteUrl: null,
      sources: [{ id: "src_1", hostId: "host_local", isDefault: true, path: "/local" }],
      createdAt: 0,
      updatedAt: 0,
    });
    const branches = vi.fn().mockResolvedValue({
      branches: ["main"],
      branchesTruncated: false,
      checkout: { kind: "branch", branchName: "main", headSha: "abc123" },
      defaultBranch: "main",
      defaultBranchRelation: null,
      defaultWorktreeBaseBranch: "main",
      hasUncommittedChanges: false,
      isWorktree: false,
      operation: { kind: "none" },
      originDefaultBranch: null,
      remoteBranches: [],
      remoteBranchesTruncated: false,
      selectedBranch: null,
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "t3-composer",
      sdk: {
        threads: { spawn },
        projects: { get: getProject, branches },
      },
    });
    onTestFinished(() => harness.lifecycle.dispose());
    await plugin(bb);

    await harness.behavior.callRpc("startThreads", {
      request: baseRequest({
        projectId: "proj_local_git",
        environment: {
          type: "provider",
          environmentProviderId: "project-checkout",
          inputs: { baseBranch: "develop" },
          machine: { type: "existing", hostId: "host_local" },
        },
      }),
      targets: [
        { providerId: "anthropic", model: "claude-opus-4-6", reasoningLevel: "high" },
        { providerId: "openai", model: "gpt-5.4", reasoningLevel: "high" },
      ],
    });

    expect(branches).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        environment: {
          type: "host",
          hostId: "host_local",
          workspace: {
            type: "managed-worktree",
            baseBranch: { kind: "named", name: "develop" },
          },
        },
      }),
    );
  });

  it("requests isolation when project and branch metadata are unavailable", async () => {
    const spawn = vi.fn().mockResolvedValue({ id: "thr_1" });
    const offline = vi.fn().mockRejectedValue(new Error("offline"));
    const { bb, harness } = createFakePluginHost({
      pluginId: "t3-composer",
      sdk: { threads: { spawn }, projects: { get: offline, branches: offline } },
    });
    onTestFinished(() => harness.lifecycle.dispose());
    await plugin(bb);
    await harness.behavior.callRpc("startThreads", {
      request: baseRequest(),
      targets: [
        { providerId: "anthropic", model: "alpha", reasoningLevel: "high" },
        { providerId: "openai", model: "beta", reasoningLevel: "medium" },
      ],
    });
    expect(spawn).toHaveBeenCalledTimes(2);
    for (const [request] of spawn.mock.calls) {
      expect(request.environment).toMatchObject({
        hostId: "host_1",
        workspace: {
          type: "managed-worktree",
          baseBranch: { kind: "named", name: "release/v2" },
        },
      });
    }
  });

  it("leaves personal projects and single-model spawns untouched", async () => {
    const spawn = vi.fn().mockResolvedValue({ id: "thr_personal" });
    const getProject = vi.fn().mockResolvedValue({
      id: "proj_personal",
      kind: "personal",
      name: "Personal",
      gitRemoteUrl: null,
      sources: [],
      createdAt: 0,
      updatedAt: 0,
    });
    const { bb, harness } = createFakePluginHost({
      pluginId: "t3-composer",
      sdk: {
        threads: { spawn },
        projects: { get: getProject },
      },
    });
    onTestFinished(() => harness.lifecycle.dispose());
    await plugin(bb);

    const personalEnv = { type: "project-default" as const };
    await harness.behavior.callRpc("startThreads", {
      request: baseRequest({ projectId: "proj_personal", environment: personalEnv }),
      targets: [
        { providerId: "anthropic", model: "claude-opus-4-6", reasoningLevel: "high" },
        { providerId: "openai", model: "gpt-5.4", reasoningLevel: "medium" },
      ],
    });

    expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ environment: personalEnv }));
  });

  it("reports partial failures via Promise.allSettled without failing successful spawns", async () => {
    const spawn = vi
      .fn()
      .mockResolvedValueOnce({ id: "thr_ok_1" })
      .mockRejectedValueOnce(new Error("Rate limit exceeded"))
      .mockResolvedValueOnce({ id: "thr_ok_3" });
    const getProject = vi.fn().mockResolvedValue({
      id: "proj_git",
      kind: "standard",
      name: "Repo",
      gitRemoteUrl: "git@github.com:org/repo.git",
      sources: [{ id: "src_1", hostId: "host_1", isDefault: true, path: "/repo" }],
      createdAt: 0,
      updatedAt: 0,
    });

    const { bb, harness } = createFakePluginHost({
      pluginId: "t3-composer",
      sdk: {
        threads: { spawn },
        projects: { get: getProject },
      },
    });
    onTestFinished(() => harness.lifecycle.dispose());
    await plugin(bb);

    const result = await harness.behavior.callRpc("startThreads", {
      request: baseRequest(),
      targets: [
        { providerId: "anthropic", model: "claude-opus-4-6", reasoningLevel: "high" },
        { providerId: "openai", model: "gpt-5.4", reasoningLevel: "medium" },
        { providerId: "google", model: "gemini-3-pro", reasoningLevel: "high" },
      ],
    });

    expect(result).toEqual({
      results: [
        { providerId: "anthropic", model: "claude-opus-4-6", threadId: "thr_ok_1" },
        { providerId: "openai", model: "gpt-5.4", error: "Rate limit exceeded" },
        { providerId: "google", model: "gemini-3-pro", threadId: "thr_ok_3" },
      ],
    });
  });

  it("answers in the picked order and lets slow starts finish after another is refused", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const spawn = vi.fn(async ({ model }: { model: string }) => {
      if (model === "refused") throw new Error("No quota");
      if (model === "slow") await held;
      return { id: `thr_${model}` };
    });
    const { bb, harness } = createFakePluginHost({
      pluginId: "t3-composer",
      sdk: { threads: { spawn: spawn as never } },
    });
    onTestFinished(() => harness.lifecycle.dispose());
    await plugin(bb);

    const answer = harness.behavior.callRpc("startThreads", {
      request: baseRequest({
        environment: { type: "host", hostId: "host_1", workspace: { type: "personal" } },
      }),
      targets: ["slow", "refused", "quick"].map((model) => ({
        providerId: "anthropic",
        model,
        reasoningLevel: "high",
      })),
    });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(3));
    release();

    expect(await answer).toEqual({
      results: [
        { model: "slow", providerId: "anthropic", threadId: "thr_slow" },
        { model: "refused", providerId: "anthropic", error: "No quota" },
        { model: "quick", providerId: "anthropic", threadId: "thr_quick" },
      ],
    });
  });

  it("refuses a single thread in bb's own words", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "t3-composer",
      sdk: { threads: { spawn: vi.fn().mockRejectedValue(new Error("Project not found")) } },
    });
    onTestFinished(() => harness.lifecycle.dispose());
    await plugin(bb);
    await expect(harness.behavior.callRpc("startThread", baseRequest())).rejects.toThrow(
      /^Project not found$/u,
    );
  });
});
