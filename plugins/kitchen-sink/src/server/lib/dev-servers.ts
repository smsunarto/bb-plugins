import type { BbPluginApi, ExperimentalHostClient } from "@get-bb/plugin-sdk";
import type { ProjectScript } from "../../shared/thread-details.ts";
import {
  MAX_DEV_SERVERS,
  type DevServer,
  type StopDevServerInput,
  type StopDevServerOutput,
  type ThreadDevServersInput,
  type ThreadDevServersOutput,
} from "../../shared/worktree-lifecycle.ts";
import {
  kitchenSinkHostContract,
  type KitchenSinkHostContract,
} from "../../shared/worktree-lifecycle-host.ts";
import { readResolvedProjectScripts } from "./project-scripts.ts";

const SDK_TIMEOUT_MS = 3_000;
const HOST_PROBE_TIMEOUT_MS = 4_000;
const HOST_STOP_TIMEOUT_MS = 5_000;

export type DevServersHostClient = Pick<ExperimentalHostClient<KitchenSinkHostContract>, "call">;

export function createDevServersHostClient(bb: BbPluginApi): DevServersHostClient | null {
  try {
    return bb.hosts?.experimental_client?.({ contract: kitchenSinkHostContract }) ?? null;
  } catch {
    return null;
  }
}

function safeSdk(bb: BbPluginApi): BbPluginApi["sdk"] | null {
  try {
    return bb.sdk ?? null;
  } catch {
    return null;
  }
}

interface ThreadCheckoutTarget {
  hostId: string;
  projectId: string | null;
  paths: string[];
}

function addCleanPath(target: Set<string>, raw: string | null | undefined): void {
  if (!raw) return;
  const cleaned = raw.trim().replace(/[\\/]+$/, "");
  if (!cleaned || cleaned === "/" || cleaned === "\\") return;
  target.add(cleaned);
}

async function readThreadTargetIdentity(
  sdk: BbPluginApi["sdk"],
  args: { threadId: string; environmentId?: string },
): Promise<{ projectId: string | null; environmentId: string | null }> {
  let projectId: string | null = null;
  let environmentId: string | null = args.environmentId ?? null;
  if (!sdk.threads?.get) return { projectId, environmentId };
  try {
    const thread = await sdk.threads.get({
      threadId: args.threadId,
      signal: AbortSignal.timeout(SDK_TIMEOUT_MS),
    });
    projectId = thread.projectId;
    environmentId ??= thread.environmentId ?? thread.workEnvironmentIds[0] ?? null;
  } catch {
    // Fall through if caller supplied environmentId directly.
  }
  return { projectId, environmentId };
}

async function readEnvironmentHostPath(
  sdk: BbPluginApi["sdk"],
  environmentId: string | null,
): Promise<{ hostId: string | null; path: string | null; unread?: true }> {
  if (!environmentId || !sdk.environments?.get) return { hostId: null, path: null };
  try {
    const env = await sdk.environments.get({
      environmentId,
      signal: AbortSignal.timeout(SDK_TIMEOUT_MS),
    });
    if (env.status === "destroyed" || !env.hostId) return { hostId: null, path: null };
    return { hostId: env.hostId, path: env.path };
  } catch {
    return { hostId: null, path: null, unread: true };
  }
}

async function readActiveTerminalCwds(
  sdk: BbPluginApi["sdk"],
  threadId: string,
  preferredHostId: string | null,
): Promise<{ hostId: string | null; cwds: string[] }> {
  if (!sdk.terminals?.list) return { hostId: preferredHostId, cwds: [] };
  let hostId = preferredHostId;
  const cwds: string[] = [];
  try {
    const listed = await sdk.terminals.list({
      scope: { kind: "thread", threadId },
      signal: AbortSignal.timeout(SDK_TIMEOUT_MS),
    });
    for (const session of listed.sessions) {
      if (session.status !== "running" && session.status !== "starting") continue;
      hostId ??= session.hostId;
      if (session.hostId === hostId) cwds.push(session.initialCwd);
    }
  } catch {
    // Best-effort enrichment from active thread terminals.
  }
  return { hostId, cwds };
}

/** Where to look for a thread's servers: null when it has no checkout, "unread" when bb could not say. */
async function resolveThreadCheckoutTarget(
  bb: BbPluginApi,
  args: { threadId: string; environmentId?: string },
): Promise<ThreadCheckoutTarget | "unread" | null> {
  const sdk = safeSdk(bb);
  if (!sdk) return null;

  const { projectId, environmentId } = await readThreadTargetIdentity(sdk, args);
  const envTarget = await readEnvironmentHostPath(sdk, environmentId);
  // The terminals below cannot stand in for it: they would list only part of the servers.
  if (envTarget.unread) return "unread";
  const terminalTarget = await readActiveTerminalCwds(sdk, args.threadId, envTarget.hostId);
  const hostId = terminalTarget.hostId;

  const paths = new Set<string>();
  addCleanPath(paths, envTarget.path);
  for (const cwd of terminalTarget.cwds) addCleanPath(paths, cwd);

  if (!hostId || paths.size === 0) return null;
  return {
    hostId,
    projectId,
    paths: [...paths].slice(0, 16),
  };
}

function previewUrlByPort(scripts: readonly ProjectScript[]): Map<number, string> {
  const byPort = new Map<number, string>();
  for (const script of scripts) {
    if (!script.previewUrl) continue;
    try {
      const parsed = new URL(script.previewUrl);
      const host = parsed.hostname.toLowerCase();
      if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "[::1]") {
        continue;
      }
      const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
      if (Number.isInteger(port) && port >= 1 && port <= 65535 && !byPort.has(port)) {
        byPort.set(port, script.previewUrl);
      }
    } catch {
      // Ignore unparseable URLs.
    }
  }
  return byPort;
}

/**
 * Probe listening localhost dev servers for a thread's checkout host and terminals.
 * Returns `{ servers: [], hostOffline: true }` instead of failing when the checkout
 * could not be read or its host is offline, so that callers keep the servers they know.
 */
export async function listThreadDevServers(
  bb: BbPluginApi,
  input: ThreadDevServersInput,
  hostClient: DevServersHostClient | null = createDevServersHostClient(bb),
): Promise<ThreadDevServersOutput> {
  if (!hostClient) return { servers: [] };

  const target = await resolveThreadCheckoutTarget(bb, input);
  if (target === "unread") return { servers: [], hostOffline: true };
  if (!target) return { servers: [] };

  let probed: DevServer[];
  try {
    const response = await hostClient.call(
      "probeDevServers",
      { paths: target.paths },
      { hostId: target.hostId, timeoutMs: HOST_PROBE_TIMEOUT_MS },
    );
    probed = response.servers.slice(0, MAX_DEV_SERVERS);
  } catch (error) {
    bb.log?.debug?.(
      `[dev-servers] probe skipped on host ${target.hostId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { servers: [], hostOffline: true };
  }

  if (probed.length === 0 || !target.projectId) {
    return { servers: probed };
  }

  const scripts = await readResolvedProjectScripts(bb, target.projectId, {
    checkout: { hostId: target.hostId, rootPath: target.paths[0]! },
    timeoutMs: 1_500,
  }).catch(() => [] as ProjectScript[]);
  const previews = previewUrlByPort(scripts);

  const servers: DevServer[] = [];
  for (const server of probed) {
    const configuredUrl = previews.get(server.port);
    servers.push(
      configuredUrl
        ? { port: server.port, url: configuredUrl, pid: server.pid, command: server.command }
        : server,
    );
  }
  return { servers };
}

/**
 * Stop a listening dev server owned by a process inside the thread's checkout or terminals.
 */
export async function stopThreadDevServer(
  bb: BbPluginApi,
  input: StopDevServerInput,
  hostClient: DevServersHostClient | null = createDevServersHostClient(bb),
): Promise<StopDevServerOutput> {
  if (!hostClient) {
    throw new Error("Host probe is unavailable on this server.");
  }

  const target = await resolveThreadCheckoutTarget(bb, input);
  if (target === "unread") throw new Error("Could not read the thread's checkout.");
  if (!target) {
    return { stopped: false, port: input.port };
  }

  return await hostClient.call(
    "stopDevServer",
    {
      paths: target.paths,
      port: input.port,
      ...(input.pid !== undefined ? { pid: input.pid } : {}),
    },
    { hostId: target.hostId, timeoutMs: HOST_STOP_TIMEOUT_MS },
  );
}
