import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { LadderRole, Rung } from "../contract/ladder.ts";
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

/** What bb's provider list says about one provider, as eligibility reads it. */
export type ProviderView = {
  available: boolean;
  permissionModes: readonly string[];
  reportsHealth: boolean;
};
/** Each provider bb lists on one machine, by id. */
export type ProviderViews = ReadonlyMap<string, ProviderView>;

/** What bb's server-wide provider catalog says about one provider. */
export type CatalogView = Pick<CatalogEntry, "enabled" | "pluginEnabled" | "pluginName">;
/** Each provider bb's catalog lists server-wide, by id. */
export type CatalogViews = ReadonlyMap<string, CatalogView>;

/** What bb's per-machine readiness probe says about one provider. */
export type ProviderStateView = Pick<
  ProviderState,
  "status" | "loginCommand" | "localLoginCommand" | "statusMessage"
>;

export type Refusal = { reason: string; fix: string };

/** What one rung is checked against. */
export type RungCheck = {
  /** A read this check needs failed or timed out: the presets, the machine list, the project, the machine's providers, or the provider's readiness. */
  unread: boolean;
  /** Why the rung's machine cannot take the thread, whatever its provider. */
  hostRefusal: Refusal | null;
  /** Server-wide provider catalog (enabled / pluginEnabled); null when not read. */
  catalog: CatalogViews | null;
  /** Providers on the machine the thread spawns on; null when that machine is unknown or unread. */
  providers: ProviderViews | null;
  /** Readiness/auth state for this rung's provider on `hostId`; null when not checked or unread. */
  providerState: ProviderStateView | null;
  /** The mode the role preset gives the rung's preset. */
  permissionMode: string | null;
  /** The role preset that mode comes from, such as `Implement`. */
  presetName: string;
  /** The machine the thread spawns on, when known. */
  hostId: string | null;
};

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
  const where = check.hostId === null ? "" : ` on ${check.hostId}`;
  const catalogEntry = check.catalog?.get(spec.providerId);
  if (catalogEntry !== undefined && (!catalogEntry.enabled || !catalogEntry.pluginEnabled)) {
    const fix = catalogEntry.pluginEnabled
      ? `enable ${spec.providerId} in Settings → Providers, or use another rung`
      : `enable ${spec.providerId} (plugin ${catalogEntry.pluginName}) in Settings → Providers, or use another rung`;
    return {
      reason: `${spec.providerId} is disabled${where}`,
      fix,
    };
  }
  if (check.providers === null) return null;
  const provider = check.providers.get(spec.providerId);
  if (provider === undefined || !provider.available) {
    return {
      reason: `${spec.providerId} is not available${where}`,
      fix: `install, enable or sign in to ${spec.providerId}${where}, or use another rung`,
    };
  }
  const mode = check.permissionMode;
  if (mode !== null && !provider.permissionModes.includes(mode)) {
    return {
      reason: `${spec.providerId} does not take permission mode ${mode}`,
      fix: `set the ${check.presetName} preset's permission to ${provider.permissionModes.join(" or ")}, or use another rung`,
    };
  }
  return check.providerState === null ? null : stateRefusal(spec, where, check.providerState);
}

const DEADLINE_MS = 5_000;
const HEALTH_DEADLINE_MS = 10_000;

type PresetFields = Pick<TasksPreset, "machineId" | "environmentKind" | "permissionMode">;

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

function needsHealthProbe(
  provider: ProviderView | undefined,
  permissionMode: string | null,
): boolean {
  if (provider === undefined || !provider.available || !provider.reportsHealth) return false;
  return permissionMode === null || provider.permissionModes.includes(permissionMode);
}

export type RungCheckInput = {
  role: LadderRole;
  rung: number;
  providerId: string;
  /** Tasks' presets, or null when they could not be read. */
  presets: readonly TasksPreset[] | null;
  /** The bb project the task's thread spawns in; null when not known. */
  bbProjectId: string | null;
  rungPresetName: (rung: number) => string;
};

/**
 * Reads what rung checks need, each at most once for the reader's life (one
 * dispatch call, or one background pass): the machine list, each project, the
 * server-wide provider catalog, each machine's providers, and each candidate
 * provider's readiness on that machine, every read with a deadline. A rung is
 * read only when asked, so a machine or provider no candidate rung uses is
 * never contacted.
 */
export function createCheckReader(bb: Pick<BbPluginApi, "sdk" | "log">) {
  let hosts: Promise<Hosts | null> | undefined;
  let catalogPromise: Promise<CatalogViews | null> | undefined;
  const projects = new Map<string, Promise<Project | null>>();
  const lists = new Map<string, Promise<ProviderViews | null>>();
  const states = new Map<string, Promise<ProviderStateView | null>>();

  const read = <T>(what: string, call: (signal: AbortSignal) => Promise<T>, ms = DEADLINE_MS) =>
    call(AbortSignal.timeout(ms)).catch((error: unknown) => {
      bb.log.warn(`${what} not read: ${(error as Error).message}`);
      return null;
    });
  const readUntimed = <T>(what: string, call: () => Promise<T>, ms = DEADLINE_MS) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = call();
    pending.catch(() => undefined);
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    });
    return Promise.race([pending, timeout])
      .catch((error: unknown) => {
        bb.log.warn(`${what} not read: ${(error as Error).message}`);
        return null;
      })
      .finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
  };
  const hostList = () =>
    (hosts ??= read("machine list", (signal) => bb.sdk.hosts.list({ signal })));
  const catalog = () =>
    (catalogPromise ??= readUntimed("provider catalog", async () => {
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
    }));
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
            statusMessage: found.statusMessage,
          };
        },
        HEALTH_DEADLINE_MS,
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

      const place = await spawnPlace(preset, input.bbProjectId, hostList, project);
      if (place.kind === "unread") return unread;
      if (place.kind === "refused") {
        return { ...base, unread: false, permissionMode, hostRefusal: place.refusal };
      }
      const hostId = place.kind === "host" ? place.hostId : null;
      const cat = await catalog();
      const catEntry = cat?.get(input.providerId);
      if (catEntry !== undefined && (!catEntry.enabled || !catEntry.pluginEnabled)) {
        return { ...base, unread: false, permissionMode, hostId, catalog: cat };
      }
      if (hostId === null) {
        return { ...base, unread: cat === null, permissionMode, catalog: cat };
      }
      const list = await providers(hostId);
      if (list === null) return { ...unread, hostId, catalog: cat };
      if (!needsHealthProbe(list.get(input.providerId), permissionMode)) {
        return { ...base, unread: false, permissionMode, hostId, catalog: cat, providers: list };
      }
      const state = await providerState(hostId, input.providerId);
      if (state === null) {
        return { ...unread, hostId, catalog: cat, providers: list };
      }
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
