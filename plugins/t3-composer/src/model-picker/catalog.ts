import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  experimental_useProviders as useProviders,
  useSdk,
  type ComposerSelection,
  type PluginBrowserBbSdk,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import {
  isPermissionModeAbove,
  permissionModeBelow,
  type PermissionMode,
} from "../permission-modes";

type ModelsResult = Awaited<ReturnType<PluginBrowserBbSdk["providers"]["models"]>>;
export type CatalogModel = ModelsResult["models"][number];
export type CatalogProvider = ModelsResult["providers"][number];

/** Where a provider's model list is read: the thread's environment, a chosen machine, or bb's primary one. */
export type CatalogRouting =
  | { kind: "environment"; environmentId: string }
  | { kind: "host"; hostId: string; projectId?: string }
  | { kind: "primary"; projectId?: string };

export type ProviderCatalog =
  | {
      status: "loading";
      models: readonly CatalogModel[];
      /** Another machine's list, shown until this one answers; none of it can be picked. */
      borrowed?: true;
    }
  | { status: "ready"; models: readonly CatalogModel[]; fetchedAt: number }
  | {
      status: "error";
      models: readonly CatalogModel[];
      message: string;
      fetchedAt: number;
      /** Consecutive failed loads, which space out the automatic retries. */
      failures: number;
    };

const LOADING: ProviderCatalog = { status: "loading", models: [] };
const STALE_AFTER_MS = 5 * 60_000;
const REQUEST_DEADLINE_MS = 15_000;
const FIRST_RETRY_MS = 5_000;
const MAX_RETRY_MS = 2 * 60_000;

/** When a read that failed `failures` times in a row, last at `failedAt`, is tried again. */
function retryAt(failedAt: number, failures: number) {
  return failedAt + Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS);
}

/**
 * One app-wide cache shared by every mounted composer, keyed by routing and
 * provider, so two composers on the same machine share one request per provider.
 */
const catalogs = new Map<string, ProviderCatalog>();
/**
 * What the machine allows a provider, from the same reads as its models: BB's own picker
 * reads it from that response too. Kept apart from the models, since a provider that cannot
 * list models still answers with its permission modes.
 */
export interface PermissionInfo {
  ceiling: PermissionMode;
  /** Null when the machine does not offer the provider. */
  provider: { name: string; modes: readonly PermissionMode[] } | null;
}
const permissions = new Map<string, PermissionInfo>();
/** Each provider's most recently listed models, from any routing. */
const lastListed = new Map<string, readonly CatalogModel[]>();
const NO_PROVIDERS: readonly CatalogProvider[] = [];
const NO_MODELS: readonly CatalogModel[] = [];
/**
 * Raised by every change that can change which providers a machine offers (see
 * `PROVIDER_LIST_CHANGES`). A read that started before the latest raise is not fresh.
 */
let epoch = 0;
/** Orders reads by when they started, so a slow older read cannot replace a newer list. */
let readSeq = 0;

/**
 * Which providers one machine offers, as bb's own picker lists them: providers disabled in
 * Settings left out, the rest in Settings' order. One record per machine, from its latest read,
 * shared by every provider's tab on it, and never borrowed from another machine.
 */
interface RouteEligibility {
  seq: number;
  epoch: number;
  providers: readonly CatalogProvider[];
  /**
   * The server also lists a read's own provider when that one is enabled but otherwise
   * hidden. Another provider's read cannot tell hidden from disabled, so only the provider's
   * own read in the current epoch vouches for it.
   */
  requested: Map<string, { epoch: number; entry: CatalogProvider }>;
  /** `providers` plus one requested provider, kept so a list keeps its reference. */
  withRequested: Map<string, readonly CatalogProvider[]>;
}
/** At most this many machines' records, least recently used dropped first, unless mounted. */
const MAX_ROUTES = 32;
/** Insertion order is recency: `touchRoute` moves a record to the end. */
const eligibility = new Map<string, RouteEligibility>();
const inFlight = new Set<string>();
/** The limit each refusal's clamp replaced, until a read confirms or undoes the clamp. */
const clamps = new Map<string, PermissionMode>();
/** A read asked for while the same one was under way, run once that one ends. */
const rerun = new Map<string, LoadOptions>();
const listeners = new Set<() => void>();
let version = 0;

function notify() {
  version += 1;
  for (const listener of listeners) listener();
}

function publish(key: string, catalog: ProviderCatalog) {
  catalogs.set(key, catalog);
  notify();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function routingKey(routing: CatalogRouting): string {
  switch (routing.kind) {
    case "environment":
      return `env:${routing.environmentId}`;
    case "host":
      return `host:${routing.hostId}:${routing.projectId ?? ""}`;
    case "primary":
      return `primary:${routing.projectId ?? ""}`;
  }
}

function catalogKey(routing: CatalogRouting, providerId: string) {
  return `${routingKey(routing)}|${providerId}`;
}

function routingArgs(routing: CatalogRouting) {
  switch (routing.kind) {
    case "environment":
      return { environmentId: routing.environmentId };
    case "host":
      return {
        hostId: routing.hostId,
        ...(routing.projectId ? { projectId: routing.projectId } : {}),
      };
    case "primary":
      return routing.projectId ? { projectId: routing.projectId } : {};
  }
}

function errorMessage(result: ModelsResult): string | null {
  const error = result.modelLoadError;
  if (!error) return null;
  if (error.detail) return error.detail;
  switch (error.code) {
    case "auth_required":
      return "Sign in to this provider to list its models.";
    case "missing_executable":
      return "This provider's CLI is not installed on the machine.";
    case "timeout":
      return "The provider took too long to list its models.";
    default:
      return "The provider could not list its models.";
  }
}

interface LoadOptions {
  /** Refetch even fresh models (the Retry action). */
  force?: boolean;
  /** Retry a failed load. Only an explicit ask (opening the picker, Retry) does, which bounds retries. */
  retryErrors?: boolean;
  /**
   * Re-read what the machine allows after a sign it changed. BB's cached model list will do,
   * as BB's own picker reads it, and a failure keeps what is shown.
   */
  revalidate?: boolean;
}

/** The read under way may have started before the change asked about: read again after it. */
function queueRerun(key: string, options: LoadOptions) {
  if (!options.force && !options.revalidate) return;
  const queued = rerun.get(key);
  rerun.set(key, {
    force: Boolean(queued?.force || options.force),
    retryErrors: Boolean(queued?.retryErrors || options.retryErrors),
    revalidate: Boolean(queued?.revalidate || options.revalidate),
  });
}

/** Whether what is cached answers a plain read: one under way, a kept failure, or fresh models. */
function cacheAnswers(cached: ProviderCatalog, options: LoadOptions) {
  if (options.force || options.revalidate) return false;
  switch (cached.status) {
    case "loading":
      return true;
    case "error":
      return !options.retryErrors;
    case "ready":
      return Date.now() - cached.fetchedAt < STALE_AFTER_MS;
  }
}

/** The re-read that was to confirm a refusal's clamp failed: take the clamp back. */
function undoClamp(key: string) {
  const before = clamps.get(key);
  const info = permissions.get(key);
  if (!before || !info || rerun.has(key)) return;
  clamps.delete(key);
  permissions.set(key, { ...info, ceiling: before });
  notify();
}

function load(
  sdk: PluginBrowserBbSdk,
  routing: CatalogRouting,
  providerId: string,
  options: LoadOptions = {},
) {
  const key = catalogKey(routing, providerId);
  if (inFlight.has(key)) return queueRerun(key, options);
  const cached = catalogs.get(key);
  // A re-read behind a list already shown: whatever goes wrong, the list stays as it is.
  const background = Boolean(
    options.revalidate && !options.force && cached && cached.status !== "loading",
  );
  // A stale model list is due a full read anyway, which reads the limit too.
  const staleModels = cached?.status === "ready" && Date.now() - cached.fetchedAt >= STALE_AFTER_MS;
  const permissionsOnly = background && !staleModels;
  if (cached && cacheAnswers(cached, options)) return;
  inFlight.add(key);
  const seq = (readSeq += 1);
  const readEpoch = epoch;
  // A refresh keeps the models already shown; only a cold miss shows loading.
  if (!cached) publish(key, LOADING);
  const failed = (message: string) => {
    const previous = catalogs.get(key);
    publish(key, {
      status: "error",
      models: previous?.models ?? [],
      message,
      fetchedAt: Date.now(),
      failures: (previous?.status === "error" ? previous.failures : 0) + 1,
    });
  };
  const signal = AbortSignal.timeout(REQUEST_DEADLINE_MS);
  Promise.resolve()
    .then(() =>
      sdk.providers.models({
        ...routingArgs(routing),
        providerId,
        ...(permissionsOnly ? { preferCached: true } : {}),
        signal,
      }),
    )
    .then(async (result) => {
      const entered = storeEligibility(routing, providerId, seq, readEpoch, result.providers);
      const provider = result.providers.find((entry) => entry.id === providerId);
      const ceiling = await answeredCeiling(sdk, routing, key, result, signal);
      // A read queued behind this one has the newer limit, unless there is none to keep.
      const current = !rerun.has(key) || !permissions.has(key);
      if (current) clamps.delete(key);
      const changed =
        current &&
        storePermissions(key, {
          ceiling,
          provider: provider
            ? { name: provider.displayName, modes: provider.capabilities.permissionModes }
            : null,
        });
      const message = errorMessage(result);
      // Enabled again: what was read while it was disabled is not its list, so read it in full.
      if (entered && permissionsOnly) queueRerun(key, { force: true });
      if (permissionsOnly || (background && message && result.models.length === 0)) {
        if (changed) notify();
        return;
      }
      if (message && result.models.length === 0) return failed(message);
      lastListed.set(providerId, result.models);
      return publish(key, { status: "ready", models: result.models, fetchedAt: Date.now() });
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "Could not load models.";
      // A refresh after the machine's providers changed must succeed before anything on it can
      // be picked again, so its failure is kept, and retried, like a cold one.
      if (background && isRouteFresh(routing)) return undoClamp(key);
      if (background) undoClamp(key);
      failed(message);
    })
    .finally(() => {
      inFlight.delete(key);
      const next = rerun.get(key);
      if (!next) return;
      rerun.delete(key);
      load(sdk, routing, providerId, next);
    });
}

/**
 * The limit from a machine's answer. BB answers for a machine it cannot reach with a model
 * load error and Full Access, whatever its limit, so an answer with a load error that would
 * raise the limit is checked against the machine's own record. Without that record, a known
 * limit stays.
 */
async function answeredCeiling(
  sdk: PluginBrowserBbSdk,
  routing: CatalogRouting,
  key: string,
  result: ModelsResult,
  signal: AbortSignal,
): Promise<PermissionMode> {
  const known = permissions.get(key)?.ceiling;
  const answered = result.permissionCeiling;
  if (!result.modelLoadError || (known && !isPermissionModeAbove(answered, known))) {
    return answered;
  }
  const hostId = routingHostId(routing);
  if (hostId) {
    try {
      return (await sdk.hosts.get({ hostId, signal })).maxPermissionMode;
    } catch {
      // Fall through to what is known.
    }
  }
  return known ?? answered;
}

/** Marks a machine's record most recently used, and drops the least recently used beyond the cap. */
function touchRoute(route: string, record: RouteEligibility) {
  eligibility.delete(route);
  eligibility.set(route, record);
  if (eligibility.size <= MAX_ROUTES) return;
  const mounted = new Set([...watched.values()].map((entry) => routingKey(entry.routing)));
  for (const candidate of eligibility.keys()) {
    if (eligibility.size <= MAX_ROUTES) break;
    if (candidate === route || mounted.has(candidate)) continue;
    forgetRoute(candidate);
  }
}

/** Drops what one machine's reads left behind, except reads still under way. */
function forgetRoute(route: string) {
  eligibility.delete(route);
  const prefix = `${route}|`;
  for (const key of [...catalogs.keys(), ...permissions.keys()]) {
    if (!key.startsWith(prefix) || inFlight.has(key)) continue;
    catalogs.delete(key);
    permissions.delete(key);
    clamps.delete(key);
  }
}

/**
 * Stores the providers a read lists in its machine's record, unless a newer read already
 * answered. A provider that joined the list drops its models cached for this machine, read
 * while it was disabled, so its next read lists them afresh. Returns whether the read's own
 * provider joined the list.
 */
function storeEligibility(
  routing: CatalogRouting,
  providerId: string,
  seq: number,
  readEpoch: number,
  listed: readonly CatalogProvider[],
): boolean {
  const route = routingKey(routing);
  const record: RouteEligibility = eligibility.get(route) ?? {
    seq: -1,
    epoch: -1,
    providers: NO_PROVIDERS,
    requested: new Map(),
    withRequested: new Map(),
  };
  touchRoute(route, record);
  const requestedChanged = storeRequested(record, providerId, readEpoch, listed);
  // An older read than the one shown vouches only for its own provider.
  const before = seq < record.seq ? undefined : storeLatest(record, seq, readEpoch, listed);
  if (requestedChanged || before?.changed) notify();
  if (!before?.providers) return false;
  return dropJoinedModels(routing, providerId, before.providers, listed);
}

/** Stores whether a read listed its own provider; true when that changed what is offered. */
function storeRequested(
  record: RouteEligibility,
  providerId: string,
  readEpoch: number,
  listed: readonly CatalogProvider[],
): boolean {
  const own = listed.find((entry) => entry.id === providerId);
  const stored = record.requested.get(providerId);
  const changed =
    stored?.epoch !== (own ? readEpoch : undefined) ||
    JSON.stringify(stored?.entry) !== JSON.stringify(own);
  if (own) record.requested.set(providerId, { epoch: readEpoch, entry: own });
  else record.requested.delete(providerId);
  if (changed) record.withRequested.clear();
  return changed;
}

/** Makes a read the machine's latest; returns the list it replaced and whether anything changed. */
function storeLatest(
  record: RouteEligibility,
  seq: number,
  readEpoch: number,
  listed: readonly CatalogProvider[],
): { providers: readonly CatalogProvider[] | null; changed: boolean } {
  const providers = record.seq < 0 ? null : record.providers;
  let changed = record.epoch !== readEpoch;
  record.seq = seq;
  record.epoch = readEpoch;
  // A provider's readiness or name can change with the same ids, so compare the whole list.
  if (JSON.stringify(providers) !== JSON.stringify(listed)) {
    record.providers = listed;
    record.withRequested.clear();
    changed = true;
  }
  return { providers, changed };
}

/**
 * Drops the models cached for providers that joined the list, read while they were disabled.
 * Returns whether the read's own provider joined.
 */
function dropJoinedModels(
  routing: CatalogRouting,
  providerId: string,
  before: readonly CatalogProvider[],
  listed: readonly CatalogProvider[],
): boolean {
  const had = new Set(before.map((entry) => entry.id));
  for (const entry of listed) {
    if (had.has(entry.id) || entry.id === providerId) continue;
    const other = catalogKey(routing, entry.id);
    if (!inFlight.has(other)) catalogs.delete(other);
  }
  return !had.has(providerId) && listed.some((entry) => entry.id === providerId);
}

/** Whether the machine's record was read since the latest change to its providers. */
function isRouteFresh(routing: CatalogRouting): boolean {
  return eligibility.get(routingKey(routing))?.epoch === epoch;
}

/**
 * The providers the machine offers to a composer on `selectedProviderId`, or null before the
 * machine has answered. The selected provider is added when its own read in this epoch listed
 * it though the latest read did not (see `RouteEligibility.requested`).
 */
function listedProviders(
  routing: CatalogRouting | null,
  selectedProviderId: string | null,
): readonly CatalogProvider[] | null {
  const record = routing ? eligibility.get(routingKey(routing)) : undefined;
  if (!record) return null;
  if (!selectedProviderId || record.providers.some((entry) => entry.id === selectedProviderId)) {
    return record.providers;
  }
  const requested = record.requested.get(selectedProviderId);
  if (requested?.epoch !== epoch) return record.providers;
  const cached = record.withRequested.get(selectedProviderId);
  if (cached) return cached;
  const combined = [...record.providers, requested.entry];
  record.withRequested.set(selectedProviderId, combined);
  return combined;
}

/** Stores a machine's answer; false when it matches what is stored, so nothing re-renders. */
function storePermissions(key: string, info: PermissionInfo): boolean {
  const stored = permissions.get(key);
  const same =
    stored?.ceiling === info.ceiling &&
    stored.provider?.name === info.provider?.name &&
    stored.provider?.modes.join() === info.provider?.modes.join();
  if (same) return false;
  permissions.set(key, info);
  return true;
}

/**
 * The reads a mounted picker shows. BB reports a machine's changed permission limit as that
 * machine connecting again, so while any is watched, that event re-reads the ones on that
 * machine; a change to Settings → Providers (enabled providers, their order) or to the
 * installed providers re-reads them all, and so does a realtime reconnect, which may have
 * missed either.
 */
const watched = new Map<string, { routing: CatalogRouting; providerId: string; count: number }>();
let stopWatchingChanges: (() => void) | null = null;

/** The machine a routing reads, or null when this page does not know it. */
function routingHostId(routing: CatalogRouting): string | null {
  switch (routing.kind) {
    case "host":
      return routing.hostId;
    case "environment":
      return environmentHosts.get(routing.environmentId) ?? null;
    case "primary":
      return primaryHost.hostId;
  }
}

/** BB's primary machine, which a routing without a machine or environment reads. */
const primaryHost = { hostId: null as string | null, pending: false };
const pendingEnvironments = new Set<string>();

/**
 * Learns the machine a routing reads, once, so only that machine's changes re-read it. Until
 * it is known, or if the lookup fails, every machine's change does.
 */
function resolveRoutingHost(sdk: PluginBrowserBbSdk, routing: CatalogRouting) {
  if (routingHostId(routing) !== null) return;
  const signal = AbortSignal.timeout(REQUEST_DEADLINE_MS);
  if (routing.kind === "primary") {
    if (primaryHost.pending) return;
    primaryHost.pending = true;
    Promise.resolve()
      .then(() => sdk.system.config({ signal }))
      .then((config) => (primaryHost.hostId = config.primaryHostId))
      .catch(() => undefined)
      .finally(() => (primaryHost.pending = false));
    return;
  }
  if (routing.kind !== "environment") return;
  const { environmentId } = routing;
  if (pendingEnvironments.has(environmentId)) return;
  pendingEnvironments.add(environmentId);
  Promise.resolve()
    .then(() => sdk.environments.get({ environmentId, signal }))
    .then((environment) => environmentHosts.set(environmentId, environment.hostId))
    .catch(() => undefined)
    .finally(() => pendingEnvironments.delete(environmentId));
}

/** The system changes that can change the providers a machine lists: BB's picker re-reads on these. */
const PROVIDER_LIST_CHANGES = new Set<string>([
  "config-changed",
  "plugins-changed",
  "provider-registrations-changed",
]);

/** Every machine's record is stale until a read started after this answers. */
function raiseEpoch() {
  epoch += 1;
  notify();
}

function watchChanges(sdk: PluginBrowserBbSdk) {
  if (stopWatchingChanges) return;
  const revalidate = (matches: (routing: CatalogRouting) => boolean) => {
    for (const entry of watched.values()) {
      if (matches(entry.routing)) load(sdk, entry.routing, entry.providerId, { revalidate: true });
    }
  };
  const stopHosts = sdk.subscribe({
    event: "host:changed",
    callback: (event) => {
      if (!event.changes.includes("host-connected")) return;
      revalidate((routing) => {
        const hostId = routingHostId(routing);
        return hostId === null || event.id === undefined || hostId === event.id;
      });
    },
  });
  const stopSystem = sdk.subscribe({
    event: "system:changed",
    callback: (event) => {
      if (!event.changes.some((change) => PROVIDER_LIST_CHANGES.has(change))) return;
      raiseEpoch();
      revalidate(() => true);
    },
  });
  // BB replays its last connection state to a new listener, so only a drop seen here counts.
  let dropped = false;
  const stopConnection = sdk.subscribe({
    event: "realtime:connection",
    callback: (event) => {
      if (event.state !== "connected") {
        dropped = true;
        return;
      }
      if (!dropped) return;
      dropped = false;
      // Re-read in case a change was missed; what is shown stays usable meanwhile.
      revalidate(() => true);
    },
  });
  stopWatchingChanges = () => {
    stopHosts();
    stopSystem();
    stopConnection();
  };
}

/**
 * Watches one read for as long as a picker shows it. A read nobody watched may have missed a
 * change, such as while Settings → Machines replaced the thread, so it is read again, showing
 * what is cached until the machine answers.
 */
function watchRead(
  sdk: PluginBrowserBbSdk,
  routing: CatalogRouting,
  providerId: string,
): () => void {
  const key = catalogKey(routing, providerId);
  const entry = watched.get(key);
  if (entry) entry.count += 1;
  else {
    watched.set(key, { routing, providerId, count: 1 });
    // A settled read may have missed a change; one under way or none at all loads as usual.
    const settled = permissions.has(key) || (catalogs.get(key)?.status ?? "loading") !== "loading";
    load(sdk, routing, providerId, settled ? { revalidate: true } : {});
    resolveRoutingHost(sdk, routing);
  }
  watchChanges(sdk);
  return () => {
    const current = watched.get(key);
    if (!current) return;
    current.count -= 1;
    if (current.count > 0) return;
    watched.delete(key);
    if (watched.size > 0) return;
    stopWatchingChanges?.();
    stopWatchingChanges = null;
  };
}

/**
 * BB applied `applied`, or nothing, for a pick of `requested`. BB's composer checks the pick
 * against its own copy of the machine's limit, so a lower mode most likely means the limit
 * dropped: the refused mode turns disabled at once, and the machine is read again, which
 * enables it again if something other than the limit refused it.
 */
export function notePermissionRefused(
  sdk: PluginBrowserBbSdk,
  routing: CatalogRouting,
  providerId: string,
  requested: PermissionMode,
  applied: PermissionMode | null,
): void {
  const key = catalogKey(routing, providerId);
  const info = permissions.get(key);
  const below = permissionModeBelow(requested);
  if (
    info &&
    below !== null &&
    applied !== null &&
    isPermissionModeAbove(requested, applied) &&
    !isPermissionModeAbove(requested, info.ceiling)
  ) {
    if (!clamps.has(key)) clamps.set(key, info.ceiling);
    permissions.set(key, { ...info, ceiling: below });
    notify();
  }
  load(sdk, routing, providerId, { revalidate: true });
}

type ThreadLookup =
  | { status: "pending" }
  | { status: "failed"; failedAt: number; failures: number }
  | { status: "ready"; environmentId: string | null; providerId: string | null };

/**
 * Thread → environment and the thread's own provider. A failed read is retried on the next ask
 * instead of guessing a machine.
 */
const threadLookups = new Map<string, ThreadLookup>();
/** Environment → machine, from the thread lookups, so a machine's change reaches its threads. */
const environmentHosts = new Map<string, string>();

/** Threads being read again while what was read before stays in use. */
const rereading = new Set<string>();

/**
 * Reads a thread's environment and provider. `refresh` re-reads a thread that had no
 * environment yet, which it may get once provisioned; `force` re-reads it whatever it had.
 */
function resolveThread(
  sdk: PluginBrowserBbSdk,
  threadId: string,
  options: { refresh?: boolean; force?: boolean } = {},
) {
  const current = threadLookups.get(threadId);
  if (current?.status === "pending" || rereading.has(threadId)) return;
  if (
    current?.status === "ready" &&
    !options.force &&
    (current.environmentId !== null || !options.refresh)
  ) {
    return;
  }
  const failures = current?.status === "failed" ? current.failures : 0;
  if (current?.status !== "ready") threadLookups.set(threadId, { status: "pending" });
  else rereading.add(threadId);
  Promise.resolve()
    .then(() =>
      sdk.threads.get({
        threadId,
        include: "environment",
        signal: AbortSignal.timeout(REQUEST_DEADLINE_MS),
      }),
    )
    .then((thread) => {
      const hostId = "environment" in thread ? thread.environment?.hostId : undefined;
      if (thread.environmentId && hostId) environmentHosts.set(thread.environmentId, hostId);
      threadLookups.set(threadId, {
        status: "ready",
        environmentId: thread.environmentId ?? null,
        providerId: thread.providerId ?? null,
      });
      return notify();
    })
    .catch(() => {
      if (threadLookups.get(threadId)?.status === "pending") {
        threadLookups.set(threadId, {
          status: "failed",
          failedAt: Date.now(),
          failures: failures + 1,
        });
      }
      notify();
    })
    .finally(() => rereading.delete(threadId));
}

/** A thread's own model, from its latest turn: undefined until read, null when it has none. */
const threadModels = new Map<string, string | null>();
const pendingThreadModels = new Set<string>();

/** Reads the model the thread's own turns ran with, which BB's composer may not be showing. */
function resolveThreadModel(sdk: PluginBrowserBbSdk, threadId: string) {
  if (pendingThreadModels.has(threadId)) return;
  pendingThreadModels.add(threadId);
  Promise.resolve()
    .then(() =>
      sdk.threads.defaultExecutionOptions({
        threadId,
        signal: AbortSignal.timeout(REQUEST_DEADLINE_MS),
      }),
    )
    .then((options) => {
      threadModels.set(threadId, options?.model || null);
      return notify();
    })
    .catch(() => undefined)
    .finally(() => pendingThreadModels.delete(threadId));
}

function threadRouting(threadId: string): CatalogRouting | null {
  const lookup = threadLookups.get(threadId);
  if (lookup?.status !== "ready") return null;
  return lookup.environmentId
    ? { kind: "environment", environmentId: lookup.environmentId }
    : { kind: "primary" };
}

function newThreadRouting(selection: ComposerSelection | null): CatalogRouting {
  const environment = selection?.environment;
  const projectId = selection?.projectId;
  const withProject = projectId ? { projectId } : {};
  switch (environment?.type) {
    case "reuse":
      return { kind: "environment", environmentId: environment.environmentId };
    case "host":
      return environment.hostId
        ? { kind: "host", hostId: environment.hostId, ...withProject }
        : { kind: "primary", ...withProject };
    case "provider":
      return environment.machine?.type === "existing"
        ? { kind: "host", hostId: environment.machine.hostId, ...withProject }
        : { kind: "primary", ...withProject };
    default:
      return { kind: "primary", ...withProject };
  }
}

/** Resolves the composer's catalog routing; null while a thread's environment is unknown. */
export function useCatalogRouting(
  composer: PluginComposerApi,
  enabled: boolean,
): CatalogRouting | null {
  const sdk = useSdk();
  const threadId =
    composer.scope.kind === "new-thread" || !enabled ? null : composer.scope.threadId;
  useSyncExternalStore(subscribe, () => version);
  useEffect(() => {
    if (threadId !== null) resolveThread(sdk, threadId);
  }, [sdk, threadId]);
  const routing =
    threadId === null ? newThreadRouting(composer.selection) : threadRouting(threadId);
  // Keyed by value, so unrelated store updates do not look like a routing change.
  const key = routing ? routingKey(routing) : null;
  // oxlint-disable-next-line react/exhaustive-deps -- `key` identifies `routing` by value.
  return useMemo(() => routing, [key]);
}

/** A thread's own provider and model. */
export interface ThreadIdentity {
  providerId: string;
  /** Null when the thread runs on its agent's default model. */
  model: string | null;
}

export interface ModelCatalog {
  /**
   * The providers a pick may switch to, in the order bb's own picker shows them: the routed
   * machine's list, which leaves out providers disabled in Settings and follows Settings'
   * order. Empty until the machine answers; another machine's list is never shown.
   */
  providers: readonly CatalogProvider[];
  /** False until the routed machine has listed its providers. */
  providersKnown: boolean;
  /** Whether the machine's providers were read since they last changed; nothing applies until then. */
  fresh: boolean;
  /**
   * The models of `providerId` a pick may apply now: none unless the machine's providers were
   * read since they last changed and still offer it, and none from another machine's list.
   */
  pickable(providerId: string): readonly CatalogModel[];
  /**
   * An existing thread's own provider and model while BB's composer shows another provider in
   * their place, because the machine no longer offers the thread's (disabled in Settings).
   */
  threadIdentity: ThreadIdentity | null;
  /**
   * A provider's name and icon, listed or not: the selected provider keeps its trigger after
   * it is disabled, though `providers` no longer offers it.
   */
  describe(providerId: string | undefined): CatalogProvider | undefined;
  catalogFor(providerId: string): ProviderCatalog;
  /** Changes when the routing or provider list changes, so an open picker can load again. */
  revision: string;
  /** Loads every listed provider's models and retries failures; the selected provider loads on mount. */
  loadAll(options?: { force?: boolean }): void;
}

/** `enabled` is false where the composer has no pickers, so it reads nothing. */
export function useModelCatalog(composer: PluginComposerApi, enabled: boolean): ModelCatalog {
  const sdk = useSdk();
  const { providers: directory } = useProviders();
  const routing = useCatalogRouting(composer, enabled);
  const selectedProviderId = enabled ? (composer.selection?.providerId ?? null) : null;
  const threadId = composer.scope.kind === "new-thread" ? null : composer.scope.threadId;
  useSyncExternalStore(subscribe, () => version);
  const known = listedProviders(routing, selectedProviderId);
  const providers = known ?? NO_PROVIDERS;
  const fresh = routing !== null && known !== null && isRouteFresh(routing);

  // The selected provider's read carries the machine's provider list, watched for changes.
  useEffect(
    () => (routing && selectedProviderId ? watchRead(sdk, routing, selectedProviderId) : undefined),
    [sdk, routing, selectedProviderId],
  );

  // Only a failed read leaves the machine unknown; while it is pending, the machine is coming.
  const lookup = threadId === null ? undefined : threadLookups.get(threadId);
  const lookupFailed = lookup?.status === "failed";

  const threadIdentity = useThreadIdentity(
    sdk,
    enabled && fresh ? routing : null,
    threadId,
    selectedProviderId,
  );
  useRetry(sdk, enabled ? routing : null, enabled ? threadId : null, selectedProviderId);

  return {
    providers,
    providersKnown: known !== null,
    fresh,
    pickable: (providerId) =>
      fresh && routing && providers.some((provider) => provider.id === providerId)
        ? pickableModels(catalogs.get(catalogKey(routing, providerId)) ?? LOADING)
        : NO_MODELS,
    threadIdentity,
    describe: (providerId) =>
      providers.find((provider) => provider.id === providerId) ??
      directory.find((provider) => provider.id === providerId),
    catalogFor: (providerId) => {
      const own = routing ? catalogs.get(catalogKey(routing, providerId)) : undefined;
      if ((own && own.status !== "loading") || lookupFailed) return own ?? LOADING;
      // Until this machine's list arrives, draw the pickers from the provider's last list, so a
      // composer that just opened, such as a thread's after the new-thread page sends, keeps
      // them. That list may be another machine's, so it is only shown: `borrowed` keeps the
      // pickers from offering its models until this machine answers.
      const borrowed = lastListed.get(providerId);
      return borrowed ? { status: "loading", models: borrowed, borrowed: true } : LOADING;
    },
    revision: `${routing ? routingKey(routing) : "pending"}|${epoch}|${providers.map((p) => p.id).join(",")}`,
    loadAll: (options) => {
      if (!enabled) return;
      if (threadId !== null) resolveThread(sdk, threadId, { refresh: true });
      if (!routing) return;
      for (const provider of providers) {
        load(sdk, routing, provider.id, { force: options?.force, retryErrors: true });
      }
    },
  };
}

/**
 * An existing thread's own provider and model while BB's composer shows another provider:
 * BB's composer puts its first enabled provider in place of a thread's disabled one. Only on
 * a machine whose providers are fresh (`routing` null otherwise), whose list leaves the
 * thread's provider out.
 */
function useThreadIdentity(
  sdk: PluginBrowserBbSdk,
  routing: CatalogRouting | null,
  threadId: string | null,
  selectedProviderId: string | null,
): ThreadIdentity | null {
  const lookup = threadId === null ? undefined : threadLookups.get(threadId);
  const providerId = lookup?.status === "ready" ? lookup.providerId : null;
  const offered = providerId ? (listedProviders(routing, providerId) ?? []) : [];
  const displaced =
    routing !== null &&
    providerId !== null &&
    selectedProviderId !== null &&
    selectedProviderId !== providerId &&
    !offered.some((provider) => provider.id === providerId);
  useEffect(() => {
    if (!displaced || threadId === null) return;
    // A hand-off may have moved the thread to another provider since it was read.
    resolveThread(sdk, threadId, { force: true });
    resolveThreadModel(sdk, threadId);
  }, [sdk, displaced, threadId]);
  if (!displaced || providerId === null || threadId === null) return null;
  return { providerId, model: threadModels.get(threadId) ?? null };
}

/**
 * A failed read leaves BB's picker in place of these, and only these offer Retry, so retry
 * it here, spaced out and only while the page is visible, until the machine answers. That
 * includes a refresh after the machine's providers changed, which nothing else retries.
 */
function useRetry(
  sdk: PluginBrowserBbSdk,
  routing: CatalogRouting | null,
  threadId: string | null,
  selectedProviderId: string | null,
) {
  const lookup = threadId === null ? undefined : threadLookups.get(threadId);
  const selectedCatalog =
    routing && selectedProviderId
      ? catalogs.get(catalogKey(routing, selectedProviderId))
      : undefined;
  const nextRetryAt =
    lookup?.status === "failed"
      ? retryAt(lookup.failedAt, lookup.failures)
      : selectedCatalog?.status === "error"
        ? retryAt(selectedCatalog.fetchedAt, selectedCatalog.failures)
        : null;
  useEffect(() => {
    if (nextRetryAt === null) return;
    const retry = () => {
      if (threadId !== null && threadLookups.get(threadId)?.status === "failed") {
        resolveThread(sdk, threadId);
      } else if (routing && selectedProviderId) {
        load(sdk, routing, selectedProviderId, { retryErrors: true });
      }
    };
    let visibilityListener: (() => void) | null = null;
    const timer = setTimeout(() => {
      if (document.visibilityState === "visible") return retry();
      visibilityListener = () => {
        if (document.visibilityState !== "visible") return;
        document.removeEventListener("visibilitychange", visibilityListener!);
        retry();
      };
      document.addEventListener("visibilitychange", visibilityListener);
    }, nextRetryAt - Date.now());
    return () => {
      clearTimeout(timer);
      if (visibilityListener) document.removeEventListener("visibilitychange", visibilityListener);
    };
  }, [sdk, routing, selectedProviderId, threadId, nextRetryAt]);
}

/**
 * The providers a composer may switch to, without reading anything: what `useModelCatalog`
 * offers once its pickers have read the machine, or null until then and while that list is
 * stale. The list keeps its reference while its content is unchanged.
 */
export function useListedProviders(composer: PluginComposerApi): readonly CatalogProvider[] | null {
  const routing = useCatalogRouting(composer, true);
  useSyncExternalStore(subscribe, () => version);
  if (!routing || !isRouteFresh(routing)) return null;
  return listedProviders(routing, composer.selection?.providerId ?? null);
}

/**
 * The routed machine's permission ceiling and the provider's modes, loading them when missing
 * and re-reading them when the machine's limit may have changed (see `watchRead`).
 * Undefined until the machine answers, so a picker shows its value read-only.
 */
export function usePermissionInfo(
  routing: CatalogRouting | null,
  providerId: string | null,
): PermissionInfo | undefined {
  const sdk = useSdk();
  useSyncExternalStore(subscribe, () => version);
  useEffect(
    () => (routing && providerId ? watchRead(sdk, routing, providerId) : undefined),
    [sdk, routing, providerId],
  );
  return routing && providerId ? permissions.get(catalogKey(routing, providerId)) : undefined;
}

/** A model's display name from its provider's most recent list, once BB has listed it. */
export function listedModelName(providerId: string, model: string): string | undefined {
  return findCatalogModel(lastListed.get(providerId) ?? [], model)?.displayName;
}

/**
 * The models a pick may name: none while the list is another machine's, which this machine
 * may not run. The list stays on screen; nothing in it can be applied.
 */
export function pickableModels(entry: ProviderCatalog): readonly CatalogModel[] {
  return entry.status === "loading" && entry.borrowed ? [] : entry.models;
}

export function findCatalogModel(models: readonly CatalogModel[], model: string | undefined) {
  if (!model) return undefined;
  return models.find((candidate) => candidate.model === model || candidate.id === model);
}

/** For tests: forgets every read and lookup. */
export function forgetCatalogs(): void {
  catalogs.clear();
  permissions.clear();
  lastListed.clear();
  eligibility.clear();
  epoch = 0;
  readSeq = 0;
  threadModels.clear();
  pendingThreadModels.clear();
  rereading.clear();
  inFlight.clear();
  rerun.clear();
  threadLookups.clear();
  environmentHosts.clear();
  pendingEnvironments.clear();
  primaryHost.hostId = null;
  primaryHost.pending = false;
  clamps.clear();
  watched.clear();
  stopWatchingChanges?.();
  stopWatchingChanges = null;
}

/** For tests: one read of a provider's models on a machine, settled. */
export async function readForTest(
  sdk: PluginBrowserBbSdk,
  routing: CatalogRouting,
  providerId: string,
): Promise<void> {
  load(sdk, routing, providerId);
  const key = catalogKey(routing, providerId);
  while (inFlight.has(key)) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** For tests: how many machines' provider lists the page keeps. */
export function catalogSizesForTest(): { routes: number } {
  return { routes: eligibility.size };
}
