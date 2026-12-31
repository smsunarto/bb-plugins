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
// SDK releases before picker variants omit this optional field from their types.
export type CatalogProvider = ModelsResult["providers"][number] & { pickerParentId?: string };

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
      /** Read again after a failure. */
      retried?: true;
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

/** As in BB's picker, the selected variant takes the parent's place in Settings order. */
export function visibleProviderChoices<
  T extends Pick<CatalogProvider, "id" | "pickerParentId"> & { available?: boolean },
>(
  providers: readonly T[],
  selected: string | null,
  hasModels: (id: string) => boolean = () => true,
): readonly T[] {
  if (!providers.some((provider) => provider.pickerParentId)) return providers;
  const variants = new Map<string, T>();
  for (const provider of providers) {
    const parent = provider.pickerParentId;
    if (parent && (provider.id === selected || (provider.available && !variants.has(parent))))
      variants.set(parent, provider);
  }
  return providers.flatMap((provider) => {
    const parent = provider.pickerParentId;
    if (parent)
      return variants.get(parent) === provider && !providers.some((p) => p.id === parent)
        ? [provider]
        : [];
    const variant = variants.get(provider.id);
    if (
      variant &&
      (variant.id === selected ||
        (provider.id !== selected && (provider.available === false || !hasModels(provider.id))))
    )
      return [variant];
    return [provider];
  });
}

const PICKER_READ = { preferCached: true, retryErrors: true };
const LOADING: ProviderCatalog = { status: "loading", models: [] };
const STALE_AFTER_MS = 5 * 60_000;
const REQUEST_DEADLINE_MS = 15_000;
// Allow BB's 30s host command to finish and its answer to reach the picker.
const MODEL_DEADLINE_MS = 35_000;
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
  routing: CatalogRouting;
  seq: number;
  modelRevision: number;
  epoch: number;
  providers: readonly CatalogProvider[];
  /** The provider the latest read asked for, which the server lists even when it is hidden. */
  readProvider: string;
  /**
   * The server adds a read's own provider to its list when that one is enabled but otherwise
   * hidden (`includeRequestedRegisteredProvider`), so a read vouches for its own provider only
   * to a composer on that provider. Another provider's read in the epoch vouches for it to all.
   */
  requested: Map<string, { epoch: number; entry: CatalogProvider }>;
  /** Providers listed by a read of another provider, with that read's epoch. */
  vouched: Map<string, number>;
  /** What each selected provider's composer is offered, kept so a list keeps its reference. */
  views: Map<string, readonly CatalogProvider[]>;
}
/** At most this many machines' records, least recently used dropped first, unless mounted. */
const MAX_ROUTES = 32;
/** Insertion order is recency: `touchRoute` moves a record to the end. */
const eligibility = new Map<string, RouteEligibility>();

// workaround:devin-external-sessions
// The same relationship must hold before and after the first catalog read.
function compatibilityParent(id: string) {
  return id === "devin-cloud" ? "devin" : undefined;
}

function withPickerParent(provider: CatalogProvider): CatalogProvider {
  if (provider.pickerParentId) return provider;
  const parent = compatibilityParent(provider.id);
  return parent ? { ...provider, pickerParentId: parent } : provider;
}

/** Group membership belongs to the provider, independent of which machine listed it. */
export function pickerParentId(providerId: string | undefined): string | undefined {
  if (!providerId) return undefined;
  for (const record of eligibility.values()) {
    const provider = record.providers.find((entry) => entry.id === providerId);
    if (provider) return provider.pickerParentId;
  }
  // The popup reads saved preferences synchronously, even on a cold start with no catalog.
  return compatibilityParent(providerId);
}

/**
 * The read under way for each key. `superseded` marks one its machine's checkout host
 * connected again during, so what it lists may no longer hold (see `supersedeReads`).
 */
const inFlight = new Map<
  string,
  { routing: CatalogRouting; superseded: boolean; catalogChanged: boolean }
>();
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
  const read = inFlight.get(key);
  const route = read && eligibility.get(routingKey(read.routing));
  if (
    route?.providers.some(
      (p) => p.pickerParentId && catalogKey(route.routing, p.pickerParentId) === key,
    )
  )
    route.views.clear();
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
  preferCached?: boolean;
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
  const pending = inFlight.get(key);
  // A read its host's reconnect superseded answers no one, so one who joins it reads again.
  if (pending) {
    return queueRerun(key, pending.superseded ? { ...options, revalidate: true } : options);
  }
  const cached = catalogs.get(key);
  // A re-read behind a list already shown keeps its models. Behind a kept failure it is a full
  // read, so its success clears the failure.
  const background = Boolean(options.revalidate && !options.force && cached?.status === "ready");
  // A stale model list is due a full read anyway, which reads the limit too.
  const staleModels = cached?.status === "ready" && Date.now() - cached.fetchedAt >= STALE_AFTER_MS;
  const permissionsOnly = background && !staleModels;
  if (cached && cacheAnswers(cached, options)) return;
  const read = { routing, superseded: false, catalogChanged: false };
  inFlight.set(key, read);
  const seq = (readSeq += 1);
  const readEpoch = epoch;
  // A retry takes the failure down and keeps the models listed before it.
  if (cached?.status !== "ready")
    publish(key, {
      status: "loading",
      models: cached?.models ?? NO_MODELS,
      ...(cached && { retried: true }),
    });
  const failed = (message: string) => {
    publish(key, {
      status: "error",
      models: cached?.models ?? [],
      message,
      fetchedAt: Date.now(),
      failures: (cached?.status === "error" ? cached.failures : 0) + 1,
    });
  };
  const signal = AbortSignal.timeout(MODEL_DEADLINE_MS);
  Promise.resolve()
    .then(() =>
      sdk.providers.models({
        ...routingArgs(routing),
        providerId,
        ...(permissionsOnly || options.preferCached ? { preferCached: true } : {}),
        signal,
      }),
    )
    .then(async (result) => {
      // A read its host's reconnect superseded lists no providers.
      const entered =
        !read.superseded &&
        storeEligibility(
          routing,
          providerId,
          seq,
          readEpoch,
          result.providers.map(withPickerParent),
        );
      // Started before the machine's providers last changed: read again for a fresh list.
      if (readEpoch !== epoch && watched.has(key)) queueRerun(key, { revalidate: true });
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
      // Every failure is kept, and retried with backoff (see `useRetry`): a refresh may be the
      // one that would hide a provider disabled meanwhile.
      if (background) undoClamp(key);
      failed(message);
    })
    .finally(() => {
      inFlight.delete(key);
      // A read its host's reconnect superseded is never authoritative: the models it leaves are
      // shown but stale, so the next look (a composer watching, the picker opening) reads again,
      // as one that joined it while under way does (see `load`).
      const settled = catalogs.get(key);
      if (read.superseded && settled?.status === "ready") {
        catalogs.set(key, { ...settled, fetchedAt: 0 });
      }
      // A push can beat the older HTTP response. Let an open picker read
      // again only after this request has released its place.
      if (read.catalogChanged) {
        const record = eligibility.get(routingKey(routing));
        const provider = record?.providers.find((entry) => entry.id === providerId);
        if (record && provider && invalidateCatalog(record, provider)) notify();
        if (watched.has(key) && !rerun.has(key)) load(sdk, routing, providerId, PICKER_READ);
      }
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
    routing,
    seq: -1,
    modelRevision: 0,
    epoch: -1,
    providers: NO_PROVIDERS,
    readProvider: "",
    requested: new Map(),
    vouched: new Map(),
    views: new Map(),
  };
  touchRoute(route, record);
  const requestedChanged = storeRequested(record, providerId, readEpoch, listed);
  const vouchedChanged = storeVouched(record, providerId, readEpoch, listed);
  // An older read than the one shown vouches only as above.
  const before =
    seq < record.seq ? undefined : storeLatest(record, providerId, seq, readEpoch, listed);
  if (requestedChanged || vouchedChanged || before?.changed) {
    record.views.clear();
    notify();
  }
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
  return changed;
}

/** Notes the providers a read lists besides its own; true when that vouched for a new one. */
function storeVouched(
  record: RouteEligibility,
  providerId: string,
  readEpoch: number,
  listed: readonly CatalogProvider[],
): boolean {
  let changed = false;
  for (const entry of listed) {
    if (entry.id === providerId || (record.vouched.get(entry.id) ?? -1) >= readEpoch) continue;
    record.vouched.set(entry.id, readEpoch);
    changed = true;
  }
  return changed;
}

/** Makes a read the machine's latest; returns the list it replaced and whether anything changed. */
function storeLatest(
  record: RouteEligibility,
  providerId: string,
  seq: number,
  readEpoch: number,
  listed: readonly CatalogProvider[],
): { providers: readonly CatalogProvider[] | null; changed: boolean } {
  const providers = record.seq < 0 ? null : record.providers;
  let changed = record.epoch !== readEpoch || record.readProvider !== providerId;
  record.seq = seq;
  record.epoch = readEpoch;
  record.readProvider = providerId;
  // A provider's readiness or name can change with the same ids, so compare the whole list.
  if (JSON.stringify(providers) !== JSON.stringify(listed)) {
    record.providers = listed;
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

/**
 * The providers the machine last listed to a composer on `selectedProviderId`, in Settings'
 * order. They are only for show until `offersKnown`. A provider the server listed only because
 * a read asked for it reaches only a composer on that provider (see
 * `RouteEligibility.requested`).
 */
function lastProviders(
  routing: CatalogRouting,
  selectedProviderId: string | null,
): readonly CatalogProvider[] {
  const record = eligibility.get(routingKey(routing));
  if (!record) return NO_PROVIDERS;
  const view = selectedProviderId ?? "";
  const cached = record.views.get(view);
  if (cached) return cached;
  const shared = record.providers.filter(
    (entry) =>
      entry.id !== record.readProvider ||
      entry.id === selectedProviderId ||
      record.vouched.get(entry.id) === record.epoch,
  );
  const requested = selectedProviderId ? record.requested.get(selectedProviderId) : undefined;
  const offered =
    requested?.epoch === record.epoch && !shared.some((entry) => entry.id === selectedProviderId)
      ? [...shared, requested.entry]
      : shared.length === record.providers.length
        ? record.providers
        : shared;
  // T3 commits a provider only through a model. Keep the server model
  // reachable on a new draft even when the checkout has no local models.
  const visible = visibleProviderChoices(offered, selectedProviderId, (id) => {
    const local = catalogs.get(catalogKey(routing, id));
    return !local || local.status === "loading" || local.models.length > 0;
  });
  record.views.set(view, visible);
  return visible;
}

/**
 * Whether a read started since the machine's providers last changed has answered. Until then a
 * provider may have been disabled, so none is offered.
 */
const offersKnown = (routing: CatalogRouting) =>
  eligibility.get(routingKey(routing))?.epoch === epoch;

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
 * machine. A change to Settings → Providers (enabled providers, their order) or to the
 * installed providers makes every machine's list stale and re-reads them all, and so do a
 * realtime reconnect and the first watch after none, either of which may have missed one.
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
 * it is known every machine's change does, and each such change retries a failed lookup.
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

/**
 * A checkout host connected again, so what it offers may have changed while it was away, such
 * as a provider now listed only on request: forget which providers its older reads vouched
 * for, and keep the reads under way on it from listing anything.
 */
function supersedeReads(onHost: (routing: CatalogRouting) => boolean) {
  for (const read of inFlight.values()) {
    if (onHost(read.routing)) read.superseded = true;
  }
  let changed = false;
  for (const record of eligibility.values()) {
    if (!onHost(record.routing) || record.vouched.size === 0) continue;
    record.vouched.clear();
    record.views.clear();
    changed = true;
  }
  if (changed) notify();
}

/** Every machine's record is stale until a read started after this answers. */
function raiseEpoch() {
  epoch += 1;
  notify();
}

// BB signals the host, not a provider or checkout. Mark workspace lists and
// missing results stale without probing closed pickers or changing eligibility.
function invalidateCatalog(record: RouteEligibility, provider: CatalogProvider) {
  const key = catalogKey(record.routing, provider.id);
  const cached = catalogs.get(key);
  if (!cached) return false;
  if (inFlight.has(key)) return false;
  if (cached.status === "ready") {
    if (cached.models.length && provider.capabilities.modelCatalogScope !== "workspace")
      return false;
    catalogs.set(key, { ...cached, fetchedAt: 0 });
  }
  record.modelRevision++;
  return true;
}

function invalidateModels(onHost: (routing: CatalogRouting) => boolean) {
  for (const read of inFlight.values()) {
    if (onHost(read.routing)) read.catalogChanged = true;
  }
  let changed = false;
  for (const record of eligibility.values()) {
    if (!onHost(record.routing)) continue;
    for (const provider of record.providers) {
      if (invalidateCatalog(record, provider)) changed = true;
    }
  }
  if (changed) notify();
}

function watchChanges(sdk: PluginBrowserBbSdk) {
  if (stopWatchingChanges) return;
  const revalidate = (
    matches: (routing: CatalogRouting) => boolean,
    options: LoadOptions = { revalidate: true },
  ) => {
    for (const entry of watched.values()) {
      if (matches(entry.routing)) load(sdk, entry.routing, entry.providerId, options);
    }
  };
  const stopHosts = sdk.subscribe({
    event: "host:changed",
    callback: (event) => {
      const connected = event.changes.includes("host-connected");
      const catalogChanged = event.changes.includes("provider-model-catalog-changed");
      if (!connected && !catalogChanged) return;
      // A lookup that failed is retried here, so later changes on other machines skip it.
      for (const entry of watched.values()) resolveRoutingHost(sdk, entry.routing);
      const onHost = (routing: CatalogRouting) => {
        const hostId = routingHostId(routing);
        return hostId === null || event.id === undefined || hostId === event.id;
      };
      if (catalogChanged) invalidateModels(onHost);
      // Selected models can be on BB's fallback control with no open picker.
      if (!connected) return revalidate(onHost, PICKER_READ);
      supersedeReads(onHost);
      revalidate(onHost);
    },
  });
  const stale = () => {
    raiseEpoch();
    revalidate(() => true);
  };
  const stopSystem = sdk.subscribe({
    event: "system:changed",
    callback: (event) => {
      if (event.changes.some((change) => PROVIDER_LIST_CHANGES.has(change))) stale();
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
      // A change may have been missed while disconnected.
      stale();
    },
  });
  stopWatchingChanges = () => {
    stopHosts();
    stopSystem();
    stopConnection();
  };
  // Nothing listened before this, so a change may have been missed.
  stale();
}

/**
 * Stops listening once nothing is watched after the current commit, and marks every machine's
 * list unknown. A composer switching provider or machine unwatches and watches again in one
 * commit, which misses nothing.
 */
function stopWatchingWhenUnwatched() {
  queueMicrotask(() => {
    if (watched.size > 0 || !stopWatchingChanges) return;
    stopWatchingChanges();
    stopWatchingChanges = null;
    // Unheard from here on, every machine's list is unknown until read again: a composer that
    // mounts later, such as a restored draft's keyword, must not apply what it offered.
    raiseEpoch();
  });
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
    if (stopWatchingChanges) {
      // A settled read may have missed a change; one under way or none at all loads as usual.
      const settled =
        permissions.has(key) || (catalogs.get(key)?.status ?? "loading") !== "loading";
      load(sdk, routing, providerId, settled ? { revalidate: true } : {});
    } else {
      // Starting to listen re-reads every watched read, this one included.
      watchChanges(sdk);
    }
    resolveRoutingHost(sdk, routing);
  }
  return () => {
    const current = watched.get(key);
    if (!current) return;
    current.count -= 1;
    if (current.count > 0) return;
    watched.delete(key);
    if (watched.size === 0) stopWatchingWhenUnwatched();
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

/** Environment → machine, so a machine's change reaches the composers on it. */
const environmentHosts = new Map<string, string>();

/**
 * A thread composer reads the machine of the environment bb names in its scope, or bb's primary
 * machine while the thread has none. bb updates the scope when the thread gets an environment.
 */
function threadRouting(environmentId: string | null): CatalogRouting {
  return environmentId ? { kind: "environment", environmentId } : { kind: "primary" };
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

/** Resolves the composer's catalog routing. */
export function useCatalogRouting(composer: PluginComposerApi, enabled: boolean): CatalogRouting {
  const { scope } = composer;
  const routing =
    scope.kind === "new-thread" || !enabled
      ? newThreadRouting(composer.selection)
      : threadRouting(scope.environmentId);
  // Keyed by value, so a composer update that keeps the routing does not look like a change.
  const key = routingKey(routing);
  // oxlint-disable-next-line react/exhaustive-deps -- `key` identifies `routing` by value.
  return useMemo(() => routing, [key]);
}

export interface ModelCatalog {
  /**
   * The providers a pick may switch to, in the order bb's own picker shows them: the routed
   * machine's list, which leaves out providers disabled in Settings and follows Settings'
   * order. While that list is read again the last one stays, for show only (see
   * `providersKnown`). Empty before the first; another machine's list is never shown.
   */
  providers: readonly CatalogProvider[];
  /** Whether `providers` is the machine's current list; nothing is offered or applied until then. */
  providersKnown: boolean;
  /**
   * The models of `providerId` a pick may apply now: none unless the machine's current list
   * offers the provider, and none from another machine's list.
   */
  pickable(providerId: string): readonly CatalogModel[];
  /**
   * A provider's name and icon, listed or not: BB's selection keeps its trigger while the
   * machine's list is being read again.
   */
  describe(providerId: string | undefined): CatalogProvider | undefined;
  catalogFor(providerId: string): ProviderCatalog;
  /** Changes when the routing or provider list changes, so an open picker can load again. */
  revision: string;
  /** Loads the selected and every listed provider's models, and retries failures. */
  loadAll(): void;
  retry(providerId: string): void;
}

/** `enabled` is false where the composer has no pickers, so it reads nothing. */
export function useModelCatalog(composer: PluginComposerApi, enabled: boolean): ModelCatalog {
  const sdk = useSdk();
  const { providers: directory } = useProviders();
  const routing = useCatalogRouting(composer, enabled);
  const selectedProviderId = enabled ? (composer.selection?.providerId ?? null) : null;
  useSyncExternalStore(subscribe, () => version);
  const route = routingKey(routing);
  const modelRevision = eligibility.get(route)?.modelRevision ?? 0;
  const providersKnown = offersKnown(routing);
  const providers = lastProviders(routing, selectedProviderId);
  const offered = providersKnown ? providers : NO_PROVIDERS;

  // The selected provider's read carries the machine's provider list, watched for changes.
  useEffect(
    () => (selectedProviderId ? watchRead(sdk, routing, selectedProviderId) : undefined),
    [sdk, routing, selectedProviderId],
  );

  useRetry(sdk, routing, selectedProviderId);

  return {
    providers,
    providersKnown,
    pickable: (providerId) =>
      offered.some((provider) => provider.id === providerId)
        ? pickableModels(catalogs.get(catalogKey(routing, providerId)) ?? LOADING)
        : NO_MODELS,
    describe: (providerId) =>
      providers.find((provider) => provider.id === providerId) ??
      directory.find((provider) => provider.id === providerId),
    catalogFor: (providerId) => {
      const own = catalogs.get(catalogKey(routing, providerId));
      if (own && (own.status !== "loading" || own.models.length || own.retried)) return own;
      // Until this machine's list arrives, draw the pickers from the provider's last list, so a
      // composer that just opened, such as a thread's after the new-thread page sends, keeps
      // them. That list may be another machine's, so it is only shown: `borrowed` keeps the
      // pickers from offering its models until this machine answers.
      const borrowed = lastListed.get(providerId);
      return borrowed ? { status: "loading", models: borrowed, borrowed: true } : LOADING;
    },
    revision: `${route}|${epoch}|${modelRevision}|${offered.map((p) => p.id).join(",")}`,
    retry: (providerId) => {
      if (enabled) load(sdk, routing, providerId, { force: true });
    },
    loadAll: () => {
      if (!enabled) return;
      // The selected provider's read also lists the machine's providers, offered or not yet.
      const ids = new Set(offered.map((provider) => provider.id));
      if (selectedProviderId) ids.add(selectedProviderId);
      for (const providerId of ids) {
        load(sdk, routing, providerId, PICKER_READ);
      }
    },
  };
}

/**
 * A failed read leaves BB's picker in place of these, and only these offer Retry, so retry
 * it here, spaced out and only while the page is visible, until the machine answers. That
 * includes a refresh after the machine's providers changed, which nothing else retries.
 */
function useRetry(
  sdk: PluginBrowserBbSdk,
  routing: CatalogRouting,
  selectedProviderId: string | null,
) {
  const selectedCatalog = selectedProviderId
    ? catalogs.get(catalogKey(routing, selectedProviderId))
    : undefined;
  const nextRetryAt =
    selectedCatalog?.status === "error"
      ? retryAt(selectedCatalog.fetchedAt, selectedCatalog.failures)
      : null;
  useEffect(() => {
    if (nextRetryAt === null) return;
    const retry = () => {
      if (selectedProviderId) load(sdk, routing, selectedProviderId, { retryErrors: true });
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
  }, [sdk, routing, selectedProviderId, nextRetryAt]);
}

/**
 * The providers a composer may switch to, without reading anything: what `useModelCatalog`
 * offers once its pickers have read the machine, or null until then and while that list is
 * stale. The list keeps its reference while its content is unchanged.
 */
export function useListedProviders(composer: PluginComposerApi): readonly CatalogProvider[] | null {
  const routing = useCatalogRouting(composer, true);
  useSyncExternalStore(subscribe, () => version);
  return offersKnown(routing)
    ? lastProviders(routing, composer.selection?.providerId ?? null)
    : null;
}

/**
 * The routed machine's permission ceiling and the provider's modes, loading them when missing
 * and re-reading them when the machine's limit may have changed (see `watchRead`).
 * Undefined until the machine first answers, and null once that read has failed.
 */
export function usePermissionInfo(
  routing: CatalogRouting | null,
  providerId: string | null,
): PermissionInfo | null | undefined {
  const sdk = useSdk();
  useSyncExternalStore(subscribe, () => version);
  useEffect(
    () => (routing && providerId ? watchRead(sdk, routing, providerId) : undefined),
    [sdk, routing, providerId],
  );
  if (!routing || !providerId) return undefined;
  const key = catalogKey(routing, providerId);
  const entry = catalogs.get(key);
  const failed = entry?.status === "error" || (entry?.status === "loading" && entry.retried);
  return permissions.get(key) ?? (failed ? null : undefined);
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
  inFlight.clear();
  rerun.clear();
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
