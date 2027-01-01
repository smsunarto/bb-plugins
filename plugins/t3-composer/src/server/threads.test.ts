import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { NewThreadRequest } from "@get-bb/plugin-sdk";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import plugin from "./server";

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
});
