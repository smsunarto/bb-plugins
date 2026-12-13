import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { LadderRole } from "../contract/ladder.ts";
import { withDeadline } from "./deadline.ts";
import {
  permissionModeSchema,
  type RoleSource,
  resolveRoleDefaults,
  type RoleExecutionDefaults,
} from "./roles.ts";

/**
 * What bb would refuse when a rung's thread starts, read before Captain spawns
 * it: the machine the thread spawns on must be connected, and the provider
 * must be enabled in Settings → Providers, available and signed in on that
 * machine, and take the permission mode its role defaults give it. ACP agents
 * such as Antigravity take `full` and `accept-edits`, not `auto`. The Account
 * Pooler check lives in `ladder.ts`.
 */

type Project = Awaited<ReturnType<BbPluginApi["sdk"]["projects"]["get"]>>;
type Hosts = Awaited<ReturnType<BbPluginApi["sdk"]["hosts"]["list"]>>;
type CatalogEntry = Awaited<ReturnType<BbPluginApi["sdk"]["providers"]["catalog"]>>[number];
type ProviderState = Awaited<
  ReturnType<BbPluginApi["sdk"]["system"]["providerStates"]>
>["providers"][number];

type ProviderView = {
  available: boolean;
  permissionModes: readonly string[];
  reportsHealth: boolean;
};
type ProviderViews = ReadonlyMap<string, ProviderView>;

type CatalogView = Pick<CatalogEntry, "enabled" | "pluginEnabled" | "pluginName">;
export type CatalogViews = ReadonlyMap<string, CatalogView>;

type ProviderStateView = Pick<ProviderState, "status" | "loginCommand" | "localLoginCommand">;

type Refusal = { reason: string; fix: string };

/** What one rung check produces: whether a required read failed/timed out, and any bb refusal. */
export type RungCheck = {
  /** A read this check needs failed or timed out: the presets, the machine list, the project, or the machine's providers. */
  unread: boolean;
  /** Why bb would refuse to start this rung's thread, or null when nothing stops it or it is unread. */
  refusal: Refusal | null;
};

/**
 * Why bb would refuse a provider as disabled server-wide, or null when enabled
 * or unread. Shared by dispatch, rate-limit fallback, and `bb captain tell`.
 */
export function disabledProviderRefusal(
  providerId: string,
  catalog: CatalogViews | null,
): Refusal | null {
  const entry = catalog?.get(providerId);
  if (entry === undefined || (entry.enabled && entry.pluginEnabled)) return null;
  const fix = entry.pluginEnabled
    ? `enable ${providerId} in Settings → Providers, or use another rung`
    : `enable ${providerId} (plugin ${entry.pluginName}) in Settings → Providers, or use another rung`;
  return { reason: `${providerId} is disabled`, fix };
}

function listRefusal(
  providerId: string,
  providers: ProviderViews,
  hostId: string,
  { permissionMode, presetName, localRole }: RoleExecutionDefaults,
): Refusal | null {
  const provider = providers.get(providerId);
  const where = ` on ${hostId}`;
  if (provider === undefined || !provider.available) {
    return {
      reason: `${providerId} is not available${where}`,
      fix: `install, enable or sign in to ${providerId}${where}, or use another rung`,
    };
  }
  if (!provider.permissionModes.includes(permissionMode)) {
    const fixes =
      localRole === undefined
        ? [`set the ${presetName} preset's permission to ${provider.permissionModes.join(" or ")}`]
        : provider.permissionModes
            .filter((mode) => permissionModeSchema.safeParse(mode).success)
            .map((mode) => `bb captain role set ${localRole} --permission-mode ${mode}`);
    return {
      reason: `${providerId} does not take permission mode ${permissionMode}`,
      fix: fixes.length ? `${fixes.join(" or ")}, or use another rung` : "use another rung",
    };
  }
  return null;
}

function stateRefusal(providerId: string, where: string, state: ProviderStateView): Refusal | null {
  switch (state.status) {
    case "unauthenticated":
    case "expired": {
      const cmd = (state.loginCommand ?? state.localLoginCommand)?.trim() || null;
      const suffix = state.status === "expired" ? " (session expired)" : "";
      return {
        reason: `${providerId} is not signed in${where}${suffix}`,
        fix:
          cmd === null
            ? `sign in to ${providerId}${where}, or use another rung`
            : `sign in to ${providerId}${where} (run \`${cmd}\`), or use another rung`,
      };
    }
    case "not_installed":
      return {
        reason: `${providerId} is not installed${where}`,
        fix: `install ${providerId}${where}, or use another rung`,
      };
    case "unsupported_version":
      return {
        reason: `${providerId} is an unsupported version${where}`,
        fix: `update ${providerId}${where}, or use another rung`,
      };
    case "ready":
    case "unknown":
      return null;
    default: {
      const _exhaustive: never = state.status;
      return _exhaustive;
    }
  }
}

const DEADLINE_MS = 5_000;
/**
 * Default deadline for one `system.providerStates` probe during dispatch:
 * live host probes take ~2.4–4.5 s, so 10 s lets slow signed-out probes finish.
 */
export const HEALTH_DEADLINE_MS = 10_000;
/**
 * Total wall-clock budget for all rung-check reads in one fallback pass,
 * leaving headroom inside `check.ts`'s 20 s `CAPTAIN_DEADLINE_MS`.
 */
export const FALLBACK_CHECK_BUDGET_MS = 12_000;

type PresetFields = Pick<RoleExecutionDefaults, "machineId" | "environmentKind" | "permissionMode">;

type RungCheckInput = {
  role: LadderRole;
  rung: number;
  providerId: string;
  /** Role settings, or null when they could not be read. */
  presets: readonly RoleSource[] | null;
  /** The bb project the task's thread spawns in; null when not known. */
  bbProjectId: string | null;
  rungPresetName: (rung: number) => string;
};

export type CheckReaderOptions = {
  signal?: AbortSignal;
  deadlineMs?: number;
  healthDeadlineMs?: number;
  /** Cap total wall-clock time across every read this reader starts. */
  totalBudgetMs?: number;
};

/** Read bb's server-wide provider catalog with a deadline, returning null if unread. */
export function readProviderCatalog(
  bb: Pick<BbPluginApi, "sdk" | "log">,
  options: { deadlineMs?: number; signal?: AbortSignal } = {},
): Promise<CatalogViews | null> {
  return withDeadline(
    async () => {
      const listed = await bb.sdk.providers.catalog();
      return new Map(
        listed.map((entry) => [
          entry.id,
          {
            enabled: entry.enabled,
            pluginEnabled: entry.pluginEnabled,
            pluginName: entry.pluginName,
          },
        ]),
      ) as CatalogViews;
    },
    options.deadlineMs ?? DEADLINE_MS,
    options.signal,
  ).catch((error: unknown) => {
    bb.log.warn(`provider catalog not read: ${(error as Error).message}`);
    return null;
  });
}

function memoMap<V>(load: (key: string) => Promise<V>): (key: string) => Promise<V> {
  const cache = new Map<string, Promise<V>>();
  return (key: string) => {
    let entry = cache.get(key);
    if (entry === undefined) {
      entry = load(key);
      cache.set(key, entry);
    }
    return entry;
  };
}

/**
 * Reads what rung checks need, each at most once for the reader's life (one
 * dispatch call, or one background pass): the machine list, each project, the
 * server-wide provider catalog, each machine's providers, and each candidate
 * provider's readiness on that machine, every read with a deadline. A rung is
 * read only when asked, so a machine or provider no candidate rung uses is
 * never contacted.
 */
export function createCheckReader(
  bb: Pick<BbPluginApi, "sdk" | "log">,
  options: CheckReaderOptions = {},
) {
  const deadlineMs = options.deadlineMs ?? DEADLINE_MS;
  const healthDeadlineMs = options.healthDeadlineMs ?? HEALTH_DEADLINE_MS;
  const budgetEndsAt =
    options.totalBudgetMs === undefined ? null : Date.now() + options.totalBudgetMs;
  let hosts: Promise<Hosts | null> | undefined;
  let catalogPromise: Promise<CatalogViews | null> | undefined;

  const budgetFor = (maxMs: number): number => {
    if (options.signal?.aborted) return 0;
    return budgetEndsAt === null ? maxMs : Math.min(maxMs, Math.max(0, budgetEndsAt - Date.now()));
  };
  const read = <T>(
    what: string,
    call: (signal: AbortSignal) => Promise<T>,
    maxMs = deadlineMs,
  ): Promise<T | null> => {
    const ms = budgetFor(maxMs);
    if (ms <= 0) {
      bb.log.warn(`${what} not read: check budget exhausted`);
      return Promise.resolve(null);
    }
    return withDeadline(call, ms, options.signal).catch((error: unknown) => {
      bb.log.warn(`${what} not read: ${(error as Error).message}`);
      return null;
    });
  };
  const hostList = () =>
    (hosts ??= read("machine list", (signal) => bb.sdk.hosts.list({ signal })));
  const catalog = () =>
    (catalogPromise ??= (() => {
      const ms = budgetFor(deadlineMs);
      if (ms <= 0) {
        bb.log.warn("provider catalog not read: check budget exhausted");
        return Promise.resolve(null);
      }
      return readProviderCatalog(bb, { deadlineMs: ms, signal: options.signal });
    })());
  const project = memoMap((projectId) =>
    read(`project ${projectId}`, (signal) => bb.sdk.projects.get({ projectId, signal })),
  );
  const providers = memoMap((hostId) =>
    read(`provider list on ${hostId}`, async (signal) => {
      const listed = await bb.sdk.providers.list({ hostId, signal });
      return new Map(
        listed.map((provider) => [
          provider.id,
          {
            available: provider.available,
            permissionModes: [...provider.capabilities.permissionModes],
            reportsHealth: provider.maintenance?.health !== false,
          },
        ]),
      ) as ProviderViews;
    }),
  );
  const providerStateByKey = memoMap((key) => {
    const [hostId, providerId] = key.split("\0") as [string, string];
    return read(
      `provider state for ${providerId} on ${hostId}`,
      async (signal) => {
        const listed = await bb.sdk.system.providerStates({ hostId, providerId, signal });
        const found = listed.providers.find((candidate) => candidate.providerId === providerId);
        return found === undefined
          ? null
          : {
              status: found.status,
              loginCommand: found.loginCommand,
              localLoginCommand: found.localLoginCommand,
            };
      },
      healthDeadlineMs,
    );
  });

  return {
    hostList,
    project,
    /** One rung's check, using the same `resolveRoleDefaults` as `spawnCrew`. */
    async rungCheck(input: RungCheckInput): Promise<RungCheck> {
      if (input.presets === null) return { unread: true, refusal: null };
      const defaults = resolveRoleDefaults(
        input.role,
        input.presets,
        input.rungPresetName(input.rung),
      );
      const [place, cat] = await Promise.all([
        spawnPlace(defaults, input.bbProjectId, hostList, project),
        catalog(),
      ]);
      if (place.kind === "unread") return { unread: true, refusal: null };
      if (place.kind === "refused") return { unread: false, refusal: place.refusal };
      const disabled = disabledProviderRefusal(input.providerId, cat);
      if (disabled !== null) return { unread: false, refusal: disabled };
      // Unknown spawn machine (e.g. personal project): fail open, unread: false.
      if (place.kind === "unknown") return { unread: false, refusal: null };
      const list = await providers(place.hostId);
      if (list === null) return { unread: true, refusal: null };
      const listed = listRefusal(input.providerId, list, place.hostId, defaults);
      if (listed !== null) return { unread: false, refusal: listed };
      if (list.get(input.providerId)?.reportsHealth === false) {
        return { unread: false, refusal: null };
      }
      // Probe error, timeout, or missing row fails open (treated as unknown, unread: false).
      const state = await providerStateByKey(`${place.hostId}\0${input.providerId}`);
      return {
        unread: false,
        refusal:
          state === null ? null : stateRefusal(input.providerId, ` on ${place.hostId}`, state),
      };
    },
  };
}
export type CheckReader = ReturnType<typeof createCheckReader>;

/** Default source folder of `project` on a connected host, else its first connected source. */
export function findConnectedSource(
  project: Pick<Project, "sources">,
  hosts: readonly Pick<Hosts[number], "id" | "status">[],
): Project["sources"][number] | undefined {
  const connected = new Set(
    hosts.filter((host) => host.status === "connected").map((host) => host.id),
  );
  const sources = project.sources.filter((source) => connected.has(source.hostId));
  return sources.find((candidate) => candidate.isDefault) ?? sources[0];
}

type Place =
  | { kind: "host"; hostId: string }
  | { kind: "refused"; refusal: Refusal }
  | { kind: "unread" }
  /** Captain cannot tell, such as a personal project's own checkout: nothing is refused. */
  | { kind: "unknown" };

/**
 * The machine Captain spawns a rung's thread on, matching
 * `presetSpawnEnvironment`: the role default's pinned machine, else the linked
 * project's default source folder on a connected machine, else its first. A
 * known machine that is not connected, or a project with no connected source,
 * is refused: spawn would refuse it.
 */
async function spawnPlace(
  preset: PresetFields,
  bbProjectId: string | null,
  hostList: () => Promise<Hosts | null>,
  project: (projectId: string) => Promise<Project | null>,
): Promise<Place> {
  const machineId = preset.machineId ?? null;
  if (machineId === null && bbProjectId === null) return { kind: "unknown" };
  const hosts = await hostList();
  if (hosts === null) return { kind: "unread" };
  if (machineId !== null) {
    return hosts.some((host) => host.id === machineId && host.status === "connected")
      ? { kind: "host", hostId: machineId }
      : {
          kind: "refused",
          refusal: {
            reason: `${machineId} is not connected`,
            fix: `reconnect ${machineId}, or use another rung`,
          },
        };
  }
  const found = await project(bbProjectId as string);
  if (found === null) return { kind: "unread" };
  if (preset.environmentKind === "project-default" && found.kind === "personal") {
    return { kind: "unknown" };
  }
  const source = findConnectedSource(found, hosts);
  if (source !== undefined) return { kind: "host", hostId: source.hostId };
  return {
    kind: "refused",
    refusal: {
      reason: `no connected machine holds ${found.name}`,
      fix: `connect a machine with ${found.name}'s checkout`,
    },
  };
}
