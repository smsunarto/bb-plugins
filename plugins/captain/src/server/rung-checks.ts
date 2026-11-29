import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { LadderRole, Rung } from "../contract/ladder.ts";
import { withDeadline } from "./deadline.ts";
import { ROLE_SPECS } from "./roles.ts";
import type { TasksPreset } from "./tasks-client.ts";

/**
 * What bb would refuse when a rung's thread starts, read before Captain asks
 * Tasks to start it: the machine the thread spawns on must be connected, and
 * the provider must be enabled in Settings → Providers, available and signed
 * in on that machine, and take the permission mode its preset gives it. ACP
 * agents such as Antigravity take `full` and `accept-edits`, not `auto`. The
 * Account Pooler check lives in `ladder.ts`.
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

/** What one rung is checked against. */
export type RungCheck = {
  /** A read this check needs failed or timed out: the presets, the machine list, the project, or the machine's providers. */
  unread: boolean;
  /** Why the rung's machine cannot take the thread, whatever its provider. */
  hostRefusal: Refusal | null;
  /** Server-wide provider catalog (enabled / pluginEnabled); null when not read. */
  catalog: CatalogViews | null;
  /** Providers on the machine the thread spawns on; null when that machine is unknown or unread. */
  providers: ProviderViews | null;
  /** Readiness/auth state for this rung's provider on `hostId`; null when not checked or unknown. */
  providerState: ProviderStateView | null;
  /** The mode the role preset gives the rung's preset. */
  permissionMode: string | null;
  /** The role preset that mode comes from, such as `Implement`. */
  presetName: string;
  /** The machine the thread spawns on, when known. */
  hostId: string | null;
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
  providers: ProviderViews | null,
  hostId: string | null,
  permissionMode: string | null,
  presetName: string,
): Refusal | null {
  if (providers === null) return null;
  const provider = providers.get(providerId);
  const where = hostId === null ? "" : ` on ${hostId}`;
  if (provider === undefined || !provider.available) {
    return {
      reason: `${providerId} is not available${where}`,
      fix: `install, enable or sign in to ${providerId}${where}, or use another rung`,
    };
  }
  if (permissionMode !== null && !provider.permissionModes.includes(permissionMode)) {
    return {
      reason: `${providerId} does not take permission mode ${permissionMode}`,
      fix: `set the ${presetName} preset's permission to ${provider.permissionModes.join(" or ")}, or use another rung`,
    };
  }
  return null;
}

function stateRefusal(spec: Rung, where: string, state: ProviderStateView): Refusal | null {
  switch (state.status) {
    case "unauthenticated":
    case "expired": {
      const cmd = (state.loginCommand ?? state.localLoginCommand)?.trim() || null;
      const suffix = state.status === "expired" ? " (session expired)" : "";
      return {
        reason: `${spec.providerId} is not signed in${where}${suffix}`,
        fix:
          cmd === null
            ? `sign in to ${spec.providerId}${where}, or use another rung`
            : `sign in to ${spec.providerId}${where} (run \`${cmd}\`), or use another rung`,
      };
    }
    case "not_installed":
      return {
        reason: `${spec.providerId} is not installed${where}`,
        fix: `install ${spec.providerId}${where}, or use another rung`,
      };
    case "unsupported_version":
      return {
        reason: `${spec.providerId} is an unsupported version${where}`,
        fix: `update ${spec.providerId}${where}, or use another rung`,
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

/** Why bb would refuse to start this rung's thread, or null when nothing stops it or it is unread. */
export function rungRefusal(spec: Rung, check: RungCheck): Refusal | null {
  if (check.hostRefusal !== null) return check.hostRefusal;
  const disabled = disabledProviderRefusal(spec.providerId, check.catalog);
  if (disabled !== null) return disabled;
  const listed = listRefusal(
    spec.providerId,
    check.providers,
    check.hostId,
    check.permissionMode,
    check.presetName,
  );
  if (listed !== null) return listed;
  const where = check.hostId === null ? "" : ` on ${check.hostId}`;
  return check.providerState === null ? null : stateRefusal(spec, where, check.providerState);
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

type PresetFields = Pick<TasksPreset, "machineId" | "environmentKind" | "permissionMode">;

type RungCheckInput = {
  role: LadderRole;
  rung: number;
  providerId: string;
  /** Tasks' presets, or null when they could not be read. */
  presets: readonly TasksPreset[] | null;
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

function resolvePresetFields(input: RungCheckInput): {
  presetName: string;
  preset: PresetFields;
  permissionMode: string | null;
} {
  const spec = ROLE_SPECS[input.role].preset;
  const presetName = spec?.name ?? "";
  const named = (name: string) =>
    input.presets?.find((preset) => preset.name.toLowerCase() === name.toLowerCase());
  const template: PresetFields = named(presetName) ?? {
    machineId: null,
    environmentKind: spec?.environmentKind,
    permissionMode: spec?.permissionMode,
  };
  const preset: PresetFields = named(input.rungPresetName(input.rung)) ?? template;
  const permissionMode = template.permissionMode ?? spec?.permissionMode ?? null;
  return { presetName, preset, permissionMode };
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
  const projects = new Map<string, Promise<Project | null>>();
  const lists = new Map<string, Promise<ProviderViews | null>>();
  const states = new Map<string, Promise<ProviderStateView | null>>();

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
  const project = (projectId: string) => {
    let entry = projects.get(projectId);
    if (entry === undefined) {
      entry = read(`project ${projectId}`, (signal) => bb.sdk.projects.get({ projectId, signal }));
      projects.set(projectId, entry);
    }
    return entry;
  };
  const providers = (hostId: string) => {
    let entry = lists.get(hostId);
    if (entry === undefined) {
      entry = read(`provider list on ${hostId}`, async (signal) => {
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
      });
      lists.set(hostId, entry);
    }
    return entry;
  };
  const providerState = (hostId: string, providerId: string) => {
    const key = `${hostId}\0${providerId}`;
    let entry = states.get(key);
    if (entry === undefined) {
      entry = read(
        `provider state for ${providerId} on ${hostId}`,
        async (signal) => {
          const listed = await bb.sdk.system.providerStates({ hostId, providerId, signal });
          const found = listed.providers.find((candidate) => candidate.providerId === providerId);
          if (found === undefined) return null;
          return {
            status: found.status,
            loginCommand: found.loginCommand,
            localLoginCommand: found.localLoginCommand,
          };
        },
        healthDeadlineMs,
      );
      states.set(key, entry);
    }
    return entry;
  };

  return {
    /**
     * One rung's check. Its preset is its own `Captain <Role> · <N>` when
     * that exists, else the one `ensureRungPreset` would copy from the role
     * preset, or from Captain's role spec when that preset is gone. Its mode
     * is the role preset's, which `ensureRungPreset` keeps rung presets on.
     */
    async rungCheck(input: RungCheckInput): Promise<RungCheck> {
      const { presetName, preset, permissionMode } = resolvePresetFields(input);
      const base = {
        presetName,
        hostId: null,
        catalog: null,
        providers: null,
        providerState: null,
        hostRefusal: null,
      };
      if (input.presets === null) return { ...base, unread: true, permissionMode: null };
      const unread: RungCheck = { ...base, unread: true, permissionMode };

      const [place, cat] = await Promise.all([
        spawnPlace(preset, input.bbProjectId, hostList, project),
        catalog(),
      ]);
      if (place.kind === "unread") return unread;
      if (place.kind === "refused") {
        return { ...base, unread: false, permissionMode, hostRefusal: place.refusal };
      }
      const hostId = place.kind === "host" ? place.hostId : null;
      if (disabledProviderRefusal(input.providerId, cat) !== null) {
        return { ...base, unread: false, permissionMode, hostId, catalog: cat };
      }
      if (hostId === null) {
        // Unknown spawn machine (e.g. personal project): fail open, unread: false as on main.
        return { ...base, unread: false, permissionMode, catalog: cat };
      }
      const list = await providers(hostId);
      if (list === null) return { ...unread, hostId, catalog: cat };
      if (
        listRefusal(input.providerId, list, hostId, permissionMode, presetName) !== null ||
        list.get(input.providerId)?.reportsHealth === false
      ) {
        return { ...base, unread: false, permissionMode, hostId, catalog: cat, providers: list };
      }
      // Probe error, timeout, or missing row fails open (treated as unknown, unread: false).
      const state = await providerState(hostId, input.providerId);
      return {
        ...base,
        unread: false,
        permissionMode,
        hostId,
        catalog: cat,
        providers: list,
        providerState: state,
      };
    },
  };
}
export type CheckReader = ReturnType<typeof createCheckReader>;

type Place =
  | { kind: "host"; hostId: string }
  | { kind: "refused"; refusal: Refusal }
  | { kind: "unread" }
  /** Captain cannot tell, such as a personal project's own checkout: nothing is refused. */
  | { kind: "unknown" };

/**
 * The machine Tasks spawns a preset's thread on, as its delegate decides it:
 * the preset's machine, else the linked project's default source folder on a
 * connected machine, else its first. A known machine that is not connected,
 * or a project with no connected source, is refused: Tasks would refuse it.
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
  const connected = new Set(
    hosts.filter((host) => host.status === "connected").map((host) => host.id),
  );
  if (machineId !== null) {
    return connected.has(machineId)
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
  const sources = found.sources.filter((source) => connected.has(source.hostId));
  const source = sources.find((candidate) => candidate.isDefault) ?? sources[0];
  if (source !== undefined) return { kind: "host", hostId: source.hostId };
  return {
    kind: "refused",
    refusal: {
      reason: `no connected machine holds ${found.name}`,
      fix: `connect a machine with ${found.name}'s checkout`,
    },
  };
}
