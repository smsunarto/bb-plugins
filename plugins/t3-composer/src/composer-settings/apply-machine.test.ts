import { describe, expect, it, vi } from "vite-plus/test";
import type { ComposerSelection } from "@get-bb/plugin-sdk/app";
import type { EnvironmentProvider, Project } from "../machine-picker/machine-options";
import { applyMachine } from "./apply-machine";

const machine = { id: "host_pc", name: "dev-pc", connected: true };

function provider(id: string, availability?: "unavailable"): EnvironmentProvider {
  return {
    id,
    displayName: id,
    machineProviderId: null,
    machineAvailability: availability
      ? { host_pc: { status: availability, message: "Not here." } }
      : {},
    requires: { gitCheckout: false, gitRemote: false, projectCheckout: false, projectless: false },
  } as unknown as EnvironmentProvider;
}

const project = { kind: "standard", gitRemoteUrl: null, sources: [] } as unknown as Project;

function fakeSdk(providers: EnvironmentProvider[]) {
  return {
    environments: { listProviders: vi.fn(async () => providers) },
    projects: { get: vi.fn(async () => project) },
  } as unknown as Parameters<typeof applyMachine>[0];
}

function landedOn(hostId: string, providerId: string): ComposerSelection {
  return {
    projectId: "proj_web",
    environment: {
      type: "provider",
      environmentProviderId: providerId,
      inputs: null,
      machine: { type: "existing", hostId },
    },
  };
}

const onMac = landedOn("host_mac", "worktree");

describe("applyMachine", () => {
  it("reports a refused environment even when the machine landed", async () => {
    const result = await applyMachine(
      fakeSdk([provider("worktree")]),
      { setSelection: async () => landedOn("host_pc", "local") },
      onMac,
      machine,
    );
    expect(result.error).toBe("BB kept the current environment.");
  });

  it("changes nothing once the composer has gone while the environments were read", async () => {
    let live = true;
    const sdk = fakeSdk([provider("worktree")]);
    vi.mocked(sdk.environments.listProviders).mockImplementation(async () => {
      live = false;
      return [provider("worktree")];
    });
    const setSelection = vi.fn(async () => landedOn("host_pc", "worktree"));
    const result = await applyMachine(sdk, { setSelection }, onMac, machine, () => live);
    expect(setSelection).not.toHaveBeenCalled();
    expect(result).toEqual({ applied: null, error: null });
  });

  it("keeps the chosen environment when the machine offers it", async () => {
    const setSelection = vi.fn(async () => landedOn("host_pc", "worktree"));
    const result = await applyMachine(
      fakeSdk([provider("local"), provider("worktree")]),
      { setSelection },
      onMac,
      machine,
    );
    expect(setSelection).toHaveBeenCalledWith({
      environment: landedOn("host_pc", "worktree").environment,
    });
    expect(result.error).toBeNull();
  });

  it("falls back to the machine's first usable environment", async () => {
    const setSelection = vi.fn(async () => landedOn("host_pc", "local"));
    await applyMachine(
      fakeSdk([provider("worktree", "unavailable"), provider("local")]),
      { setSelection },
      onMac,
      machine,
    );
    expect(setSelection).toHaveBeenCalledWith({
      environment: landedOn("host_pc", "local").environment,
    });
  });

  it("reads the environments of the project the pick starts from", async () => {
    const sdk = fakeSdk([provider("local")]);
    await applyMachine(
      sdk,
      { setSelection: async () => landedOn("host_pc", "local") },
      {
        ...onMac,
        projectId: "proj_api",
      },
      machine,
    );
    expect(sdk.environments.listProviders).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "proj_api" }),
    );
  });

  it("explains a machine with no environment for the project, without asking BB", async () => {
    const setSelection = vi.fn();
    expect(
      await applyMachine(
        fakeSdk([provider("local", "unavailable")]),
        { setSelection },
        onMac,
        machine,
      ),
    ).toEqual({ applied: null, error: "This project has no environment on dev-pc." });
    expect(setSelection).not.toHaveBeenCalled();
  });

  it("needs a project and reports BB keeping another machine", async () => {
    expect(await applyMachine(fakeSdk([]), { setSelection: vi.fn() }, null, machine)).toEqual({
      applied: null,
      error: "Pick a project before a machine.",
    });
    expect(
      await applyMachine(
        fakeSdk([provider("worktree")]),
        { setSelection: async () => onMac },
        onMac,
        machine,
      ),
    ).toEqual({ applied: onMac, error: "BB kept the current machine." });
  });

  it("turns a failed read into a message", async () => {
    const sdk = fakeSdk([]);
    vi.mocked(sdk.projects.get).mockRejectedValueOnce(new Error("Project not found."));
    expect(await applyMachine(sdk, { setSelection: vi.fn() }, onMac, machine)).toEqual({
      applied: null,
      error: "Project not found.",
    });
  });
});
