import { Effect } from "effect";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { LadderRole } from "../core/ladder.ts";
import { httpStatus } from "../core/errors.ts";
import { call, readOnce, within, type Work } from "./effects.ts";
import {
  permissionModeSchema,
  type RoleSource,
  resolveRoleDefaults,
  type RoleExecutionDefaults,
} from "../core/roles.ts";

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
  /** A read this check needs failed or timed out: the machine list, the project, or the machine's providers. */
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
  role: LadderRole,
  { permissionMode }: RoleExecutionDefaults,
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
    const fixes = provider.permissionModes
      .filter((mode) => permissionModeSchema.safeParse(mode).success)
      .map((mode) => `bb captain role set ${role} --permission-mode ${mode}`);
    return {
      reason: `${providerId} does not take permission mode ${permissionMode}`,
      fix: fixes.length ? `${fixes.join(" or ")}, or use another rung` : "use another rung",
    };
  }
  return null;
}

function stateRefusal(providerId: string, where: string, state: ProviderStateView): Refusal | null {
  const orOther = `${where}, or use another rung`;
  switch (state.status) {
    case "unauthenticated":
    case "expired": {
      const cmd = (state.loginCommand ?? state.localLoginCommand)?.trim() || null;
      const suffix = state.status === "expired" ? " (session expired)" : "";
      return {
        reason: `${providerId} is not signed in${where}${suffix}`,
        fix: `sign in to ${providerId}${where}${cmd === null ? "" : ` (run \`${cmd}\`)`}, or use another rung`,
      };
    }
    case "not_installed":
      return {
        reason: `${providerId} is not installed${where}`,
        fix: `install ${providerId}${orOther}`,
      };
    case "unsupported_version":
      return {
        reason: `${providerId} is an unsupported version${where}`,
        fix: `update ${providerId}${orOther}`,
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

type SpawnFields = Pick<RoleExecutionDefaults, "machineId" | "environmentKind" | "permissionMode">;

type RungCheckInput = {
  role: LadderRole;
  providerId: string;
  /** The crew settings saved in Captain. */
  settings: readonly RoleSource[];
  /** The bb project the task's thread spawns in; null when not known. */
  bbProjectId: string | null;
};

export type CheckReaderOptions = {
  deadlineMs?: number;
  healthDeadlineMs?: number;
  /** Cap total wall-clock time across every read this reader starts. */
  totalBudgetMs?: number;
};

const fetchProviderCatalog = Effect.fnUntraced(function* (bb: Pick<BbPluginApi, "sdk">) {
  const listed = yield* call(() => bb.sdk.providers.catalog());
  return new Map(
    listed.map(({ id, enabled, pluginEnabled, pluginName }) => [
      id,
      { enabled, pluginEnabled, pluginName },
    ]),
  );
});

/** Read bb's server-wide provider catalog with a deadline, returning null if unread. */
export const readProviderCatalog = (
  bb: Pick<BbPluginApi, "sdk" | "log">,
  options: { deadlineMs?: number } = {},
): Effect.Effect<CatalogViews | null> =>
  fetchProviderCatalog(bb).pipe(
    within(options.deadlineMs ?? DEADLINE_MS),
    orUnread(bb, "provider catalog"),
  );

/** A read that fails is logged and answers null, so what it checks stays open. */
const orUnread =
  (bb: Pick<BbPluginApi, "log">, what: string) =>
  <A, E extends Error>(self: Effect.Effect<A, E>): Effect.Effect<A | null> =>
    self.pipe(
      Effect.tapError((error) =>
        Effect.sync(() => bb.log.warn(`${what} not read: ${error.message}`)),
      ),
      Effect.orElseSucceed(() => null),
    );

/** Each key's read, made once and shared. */
function readOncePerKey<A, E>(read: (key: string) => Effect.Effect<A, E>) {
  const reads = new Map<string, Effect.Effect<A, E>>();
  return (key: string): Effect.Effect<A, E> => {
    const known = reads.get(key) ?? readOnce(read(key));
    reads.set(key, known);
    return known;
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
  /** One read within what is left of the budget when it starts. */
  const read = <A>(what: string, work: Work<A>, maxMs = deadlineMs): Effect.Effect<A | null> =>
    Effect.suspend(() => {
      const ms = budgetEndsAt === null ? maxMs : Math.min(maxMs, budgetEndsAt - Date.now());
      if (ms > 0) return work.pipe(within(ms), orUnread(bb, what));
      bb.log.warn(`${what} not read: check budget exhausted`);
      return Effect.succeed(null);
    });
  const hostList = readOnce(
    read(
      "machine list",
      call((signal) => bb.sdk.hosts.list({ signal })),
    ),
  );
  const catalog = readOnce(read("provider catalog", fetchProviderCatalog(bb)));
  const deleted = new Set<string>();
  const project = readOncePerKey((projectId) =>
    read(
      `project ${projectId}`,
      call((signal) => bb.sdk.projects.get({ projectId, signal })).pipe(
        Effect.tapError((error) =>
          Effect.sync(() => httpStatus(error) === 404 && deleted.add(projectId)),
        ),
      ),
    ),
  );
  const providers = readOncePerKey((hostId) =>
    read(
      `provider list on ${hostId}`,
      call((signal) => bb.sdk.providers.list({ hostId, signal })).pipe(
        Effect.map(
          (listed): ProviderViews =>
            new Map(
              listed.map((provider) => [
                provider.id,
                {
                  available: provider.available,
                  permissionModes: [...provider.capabilities.permissionModes],
                  reportsHealth: provider.maintenance?.health !== false,
                },
              ]),
            ),
        ),
      ),
    ),
  );
  const providerStateByKey = readOncePerKey((key) => {
    const [hostId, providerId] = key.split("\0") as [string, string];
    return read(
      `provider state for ${providerId} on ${hostId}`,
      call((signal) => bb.sdk.system.providerStates({ hostId, providerId, signal })).pipe(
        Effect.map((listed): ProviderStateView | null => {
          const found = listed.providers.find((candidate) => candidate.providerId === providerId);
          return found === undefined
            ? null
            : {
                status: found.status,
                loginCommand: found.loginCommand,
                localLoginCommand: found.localLoginCommand,
              };
        }),
      ),
      healthDeadlineMs,
    );
  });

  const UNREAD: RungCheck = { unread: true, refusal: null };
  const result = (refusal: Refusal | null = null): RungCheck => ({ unread: false, refusal });
  return {
    hostList,
    project,
    /** Whether bb answers that the project is gone; false when it could not be read. */
    projectDeleted: (projectId: string) =>
      Effect.map(project(projectId), () => deleted.has(projectId)),
    /** One rung's check, using the same `resolveRoleDefaults` as `spawnCrew`. */
    rungCheck: Effect.fnUntraced(function* (input: RungCheckInput) {
      const defaults = resolveRoleDefaults(input.role, input.settings);
      const [place, cat] = yield* Effect.all(
        [spawnPlace(defaults, input.bbProjectId, hostList, project), catalog],
        { concurrency: "unbounded" },
      );
      if (place.kind === "unread") return UNREAD;
      if (place.kind === "refused") return result(place.refusal);
      const disabled = disabledProviderRefusal(input.providerId, cat);
      if (disabled !== null) return result(disabled);
      // Unknown spawn machine (e.g. personal project): fail open, unread: false.
      if (place.kind === "unknown") return result();
      const list = yield* providers(place.hostId);
      if (list === null) return UNREAD;
      const listed = listRefusal(input.providerId, list, place.hostId, input.role, defaults);
      if (listed !== null) return result(listed);
      if (list.get(input.providerId)?.reportsHealth === false) return result();
      // Probe error, timeout, or missing row fails open (treated as unknown, unread: false).
      const state = yield* providerStateByKey(`${place.hostId}\0${input.providerId}`);
      return result(
        state === null ? null : stateRefusal(input.providerId, ` on ${place.hostId}`, state),
      );
    }),
  };
}
export type CheckReader = ReturnType<typeof createCheckReader>;

/** Default source folder of `project` on a connected host, else its first connected source. */
export function findConnectedSource(
  project: Pick<Project, "sources">,
  hosts: readonly Pick<Hosts[number], "id" | "status">[],
): Project["sources"][number] | undefined {
  const connected = new Set(hosts.filter((h) => h.status === "connected").map((h) => h.id));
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
const spawnPlace = Effect.fnUntraced(function* (
  preset: SpawnFields,
  bbProjectId: string | null,
  hostList: Effect.Effect<Hosts | null>,
  project: (projectId: string) => Effect.Effect<Project | null>,
): Effect.fn.Return<Place> {
  const refused = (reason: string, fix: string): Place => ({
    kind: "refused",
    refusal: { reason, fix },
  });
  const machineId = preset.machineId ?? null;
  if (machineId === null && bbProjectId === null) return { kind: "unknown" };
  const hosts = yield* hostList;
  if (hosts === null) return { kind: "unread" };
  if (machineId !== null) {
    return hosts.some((host) => host.id === machineId && host.status === "connected")
      ? { kind: "host", hostId: machineId }
      : refused(`${machineId} is not connected`, `reconnect ${machineId}, or use another rung`);
  }
  const found = yield* project(bbProjectId as string);
  if (found === null) return { kind: "unread" };
  if (preset.environmentKind === "project-default" && found.kind === "personal")
    return { kind: "unknown" };
  const source = findConnectedSource(found, hosts);
  return source !== undefined
    ? { kind: "host", hostId: source.hostId }
    : refused(
        `no connected machine holds ${found.name}`,
        `connect a machine with ${found.name}'s checkout`,
      );
});
