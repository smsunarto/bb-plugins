import type { BbPluginApi, NewThreadRequest } from "@get-bb/plugin-sdk";
import type {
  FanoutTargetInput,
  StartThreadsRequest,
  StartThreadsResult,
  StartThreadsResultItem,
} from "../new-thread/contract";

type SpawnEnvironment = NewThreadRequest["environment"];
type WorktreeBaseBranch = { kind: "default" } | { kind: "named"; name: string };

const ISOLATED_ENVIRONMENT_PROVIDERS = new Set(["git-worktree", "personal-workspace"]);

function extractBaseBranch(environment: SpawnEnvironment): WorktreeBaseBranch {
  if (environment.type === "host" && environment.workspace.type === "unmanaged") {
    const branch = environment.workspace.branch;
    if (branch?.kind === "existing" && branch.name.trim().length > 0) {
      return { kind: "named", name: branch.name };
    }
    if (branch?.kind === "new" && branch.baseBranch.trim().length > 0) {
      return { kind: "named", name: branch.baseBranch };
    }
  }
  if (
    environment.type === "provider" &&
    environment.inputs !== null &&
    typeof environment.inputs === "object" &&
    !Array.isArray(environment.inputs)
  ) {
    const inputs = environment.inputs as Record<string, unknown>;
    const candidate =
      typeof inputs.baseBranch === "string"
        ? inputs.baseBranch
        : typeof inputs.branch === "string"
          ? inputs.branch
          : null;
    if (candidate && candidate.trim().length > 0) {
      return { kind: "named", name: candidate.trim() };
    }
  }
  return { kind: "default" };
}

function alreadyIsolated(environment: SpawnEnvironment): boolean {
  if (environment.type === "host") {
    return (
      environment.workspace.type === "managed-worktree" || environment.workspace.type === "personal"
    );
  }
  if (environment.type === "provider") {
    // Only `project-checkout` shares the live checkout directory across parallel runs.
    return (
      ISOLATED_ENVIRONMENT_PROVIDERS.has(environment.environmentProviderId) ||
      environment.environmentProviderId !== "project-checkout"
    );
  }
  return false;
}

function explicitHostId(environment: SpawnEnvironment): string | undefined {
  if (environment.type === "host") return environment.hostId;
  if (environment.type === "provider" && environment.machine?.type === "existing") {
    return environment.machine.hostId;
  }
  return undefined;
}

async function probeProjectMetadata(
  bb: BbPluginApi,
  projectId: string,
  hostIdHint: string | undefined,
): Promise<{ personal: boolean; hasRemote: boolean; hostId: string | undefined }> {
  if (typeof bb.sdk.projects?.get !== "function") {
    return { personal: false, hasRemote: false, hostId: hostIdHint };
  }
  try {
    const project = await bb.sdk.projects.get({ projectId });
    const defaultSource = project.sources.find((source) => source.isDefault) ?? project.sources[0];
    return {
      personal: project.kind === "personal",
      hasRemote: project.gitRemoteUrl !== null,
      hostId: hostIdHint ?? defaultSource?.hostId,
    };
  } catch {
    return { personal: false, hasRemote: false, hostId: hostIdHint };
  }
}

async function resolveFallbackHostId(
  bb: BbPluginApi,
  hostId: string | undefined,
): Promise<string | undefined> {
  if (hostId || typeof bb.sdk.system?.config !== "function") return hostId;
  try {
    return (await bb.sdk.system.config()).primaryHostId ?? undefined;
  } catch {
    return undefined;
  }
}

async function probeGitBranches(
  bb: BbPluginApi,
  projectId: string,
  hostId: string | undefined,
): Promise<boolean | null> {
  if (!hostId || typeof bb.sdk.projects?.branches !== "function") return null;
  try {
    const branches = await bb.sdk.projects.branches({ projectId, hostId, limit: 1 });
    return (
      branches.defaultWorktreeBaseBranch !== null ||
      branches.defaultBranch !== null ||
      branches.branches.length > 0 ||
      branches.checkout.kind !== "unknown"
    );
  } catch {
    return null;
  }
}

async function isGitProject(
  bb: BbPluginApi,
  projectId: string,
  hostIdHint: string | undefined,
): Promise<{ isGit: boolean | null; hostId: string | undefined }> {
  const metadata = await probeProjectMetadata(bb, projectId, hostIdHint);
  if (metadata.personal) return { isGit: false, hostId: metadata.hostId };
  if (metadata.hasRemote) return { isGit: true, hostId: metadata.hostId };

  const hostId = await resolveFallbackHostId(bb, metadata.hostId);
  const isGit = await probeGitBranches(bb, projectId, hostId);
  return { isGit, hostId };
}

/**
 * Forces isolated git worktrees when fanning out across multiple models in a Git
 * project so parallel agents never clobber each other's working tree.
 */
export async function resolveFanoutEnvironment(
  bb: BbPluginApi,
  request: NewThreadRequest,
  targetCount: number,
): Promise<SpawnEnvironment> {
  if (targetCount <= 1 || alreadyIsolated(request.environment)) {
    return request.environment;
  }

  const hostHint = explicitHostId(request.environment);
  const { isGit, hostId } = await isGitProject(bb, request.projectId, hostHint);
  // An unavailable host cannot confirm that a shared path is safe. Let the
  // owning host create a worktree or refuse the launch when it reconnects.
  if (isGit === false) {
    return request.environment;
  }

  return {
    type: "host",
    ...(hostId ? { hostId } : {}),
    workspace: {
      type: "managed-worktree",
      baseBranch: extractBaseBranch(request.environment),
    },
  };
}

function buildTargetSpawnRequest(
  request: NewThreadRequest,
  environment: SpawnEnvironment,
  target: FanoutTargetInput,
): NewThreadRequest & { visibility: "visible" } {
  const sameProvider = target.providerId === request.providerId;
  const baseSources =
    request.executionInputSources && typeof request.executionInputSources === "object"
      ? { ...request.executionInputSources }
      : {};
  if (!sameProvider) {
    delete baseSources.serviceTier;
  }
  return {
    ...request,
    environment,
    providerId: target.providerId,
    model: target.model,
    reasoningLevel: target.reasoningLevel,
    ...(sameProvider ? {} : { serviceTier: undefined, sessionOptions: undefined }),
    executionInputSources: {
      ...baseSources,
      providerId: "explicit",
      model: "explicit",
      reasoningLevel: "explicit",
      // workaround:t3-composer/popup-permission-mode begin
      permissionMode: "explicit",
      // workaround:t3-composer/popup-permission-mode end
    },
    visibility: "visible",
  };
}

export async function startThreadsFanout(
  bb: BbPluginApi,
  input: StartThreadsRequest,
): Promise<StartThreadsResult> {
  const { request, targets } = input;
  const environment = await resolveFanoutEnvironment(bb, request, targets.length);

  const settled = await Promise.allSettled(
    targets.map(async (target): Promise<StartThreadsResultItem> => {
      const thread = await bb.sdk.threads.spawn(
        buildTargetSpawnRequest(request, environment, target),
      );
      return {
        model: target.model,
        providerId: target.providerId,
        threadId: thread.id,
      };
    }),
  );

  const results: StartThreadsResultItem[] = settled.map((outcome, index) => {
    const target = targets[index]!;
    if (outcome.status === "fulfilled") {
      return outcome.value;
    }
    const reason = outcome.reason;
    const error =
      reason instanceof Error && reason.message.trim().length > 0
        ? reason.message
        : typeof reason === "string" && reason.trim().length > 0
          ? reason
          : "Failed to start thread.";
    return {
      model: target.model,
      providerId: target.providerId,
      error,
    };
  });

  return { results };
}
