import type { PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";
import {
  findCatalogModel,
  type CatalogModel,
  type CatalogProvider,
  type CatalogRouting,
  type ModelsResult,
  type PermissionInfo,
  type ProviderCatalog,
} from "../../core/catalog";
import { catalogKey, routingArgs, routingKey } from "../../core/catalog-routing";
import {
  isPermissionModeAbove,
  permissionModeBelow,
  type PermissionMode,
} from "../../core/permission-modes";
import { Store } from "../store";
import { MachineOffers, type ReadTurn } from "./machine-offers";
import { RoutingHosts } from "./routing-hosts";

/** What a picker that opens asks for. */
export const PICKER_READ: LoadOptions = { preferCached: true, retryErrors: true };
const LOADING: ProviderCatalog = { status: "loading", models: [] };
const NO_MODELS: readonly CatalogModel[] = [];
const STALE_AFTER_MS = 5 * 60_000;
// Allow BB's 30s host command to finish and its answer to reach the picker.
const MODEL_DEADLINE_MS = 35_000;

/** The system changes that can change the providers a machine lists: BB's picker re-reads on these. */
const PROVIDER_LIST_CHANGES = new Set<string>([
  "config-changed",
  "plugins-changed",
  "provider-registrations-changed",
]);

export interface LoadOptions {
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

/** One provider's models on one machine. */
interface Target {
  routing: CatalogRouting;
  providerId: string;
}

interface Read {
  routing: CatalogRouting;
  /** Its checkout host connected again during it, so what it lists may no longer hold. */
  superseded: boolean;
  /** Its models may have changed during it. */
  catalogChanged: boolean;
}

type OnHost = (routing: CatalogRouting) => boolean;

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

const isFresh = (cached: ProviderCatalog) =>
  cached.status === "ready" && Date.now() - cached.fetchedAt < STALE_AFTER_MS;

/** Whether what is cached answers a plain read: one under way, a kept failure, or fresh models. */
function cacheAnswers(cached: ProviderCatalog, options: LoadOptions) {
  if (options.force || options.revalidate) return false;
  if (cached.status === "error") return !options.retryErrors;
  return cached.status === "loading" || isFresh(cached);
}

/**
 * Each provider's models and permission limit on each machine, shared by every mounted composer,
 * so two composers on the same machine share one request per provider.
 *
 * What a mounted picker shows is watched. BB reports a machine's changed permission limit as that
 * machine connecting again, so that event re-reads the lists on that machine. A change to Settings
 * → Providers (enabled providers, their order) or to the installed providers makes every machine's
 * list stale and re-reads them all, and so do a realtime reconnect and the first watch after none,
 * either of which may have missed one.
 */
export class CatalogStore extends Store {
  readonly #offers = new MachineOffers();
  readonly #hosts = new RoutingHosts();
  readonly #catalogs = new Map<string, ProviderCatalog>();
  readonly #permissions = new Map<string, PermissionInfo>();
  /** The limit each refusal's clamp replaced, until a read confirms or undoes the clamp. */
  readonly #clamps = new Map<string, PermissionMode>();
  /** Each provider's most recently listed models, from any machine. */
  readonly #lastListed = new Map<string, readonly CatalogModel[]>();
  readonly #inFlight = new Map<string, Read>();
  /** A read asked for while the same one was under way, run once that one ends. */
  readonly #rerun = new Map<string, LoadOptions>();
  readonly #watched = new Map<string, Target & { count: number }>();
  #stopWatching: (() => void) | null = null;
  #version = 0;

  /** Changes with everything below. */
  readonly version = (): number => this.#version;

  /** How many machines' provider lists are kept. */
  get machineCount(): number {
    return this.#offers.size;
  }

  /**
   * The providers the machine last listed to a composer on `selected`, for show only until
   * `providersKnown`.
   */
  providers(routing: CatalogRouting, selected: string | null): readonly CatalogProvider[] {
    return this.#offers.list(routing, selected, (providerId) => {
      const own = this.#catalogs.get(catalogKey(routing, providerId));
      return !own || own.status === "loading" || own.models.length > 0;
    });
  }

  providersKnown(routing: CatalogRouting): boolean {
    return this.#offers.isKnown(routing);
  }

  /** Changes when an open picker has something to load again. */
  revision(routing: CatalogRouting): string {
    return this.#offers.revision(routing);
  }

  /** The provider `providerId` is a variant of, if it is one. */
  parentOf(providerId: string | undefined): string | undefined {
    return this.#offers.parentOf(providerId);
  }

  /** The machine's own list of a provider's models. */
  models(routing: CatalogRouting, providerId: string): ProviderCatalog {
    return this.#catalogs.get(catalogKey(routing, providerId)) ?? LOADING;
  }

  /**
   * The list to draw a picker from. Until this machine's list arrives it is the provider's last
   * one, so a composer that just opened, such as a thread's after the new-thread page sends, keeps
   * its pickers. That list may be another machine's, so it is only shown: `borrowed` keeps the
   * pickers from offering its models until this machine answers.
   */
  shownModels(routing: CatalogRouting, providerId: string): ProviderCatalog {
    const own = this.models(routing, providerId);
    if (own.status !== "loading" || own.models.length || own.retried) return own;
    const borrowed = this.#lastListed.get(providerId);
    return borrowed ? { status: "loading", models: borrowed, borrowed: true } : LOADING;
  }

  /** A model's display name from its provider's most recent list, once BB has listed it. */
  listedName(providerId: string, model: string): string | undefined {
    return findCatalogModel(this.#lastListed.get(providerId) ?? [], model)?.displayName;
  }

  /**
   * The machine's permission limit and the provider's modes. Undefined until the machine first
   * answers, and null once that read has failed.
   */
  permissions(routing: CatalogRouting, providerId: string): PermissionInfo | null | undefined {
    const known = this.#permissions.get(catalogKey(routing, providerId));
    if (known) return known;
    const entry = this.models(routing, providerId);
    const hasFailed = entry.status === "error" || (entry.status === "loading" && entry.retried);
    return hasFailed ? null : undefined;
  }

  /**
   * Watches one read for as long as a picker shows it. A read nobody watched may have missed a
   * change, such as while Settings → Machines replaced the thread, so it is read again, showing
   * what is cached until the machine answers.
   */
  watch(sdk: PluginBrowserBbSdk, routing: CatalogRouting, providerId: string): () => void {
    const key = catalogKey(routing, providerId);
    const entry = this.#watched.get(key);
    if (entry) entry.count += 1;
    else {
      this.#watched.set(key, { routing, providerId, count: 1 });
      if (this.#stopWatching) {
        // A settled read may have missed a change; one under way or none at all loads as usual.
        const isSettled =
          this.#permissions.has(key) || this.models(routing, providerId).status !== "loading";
        this.load(sdk, routing, providerId, isSettled ? { revalidate: true } : {});
      } else {
        // Starting to listen re-reads every watched read, this one included.
        this.#watchChanges(sdk);
      }
      this.#hosts.resolve(sdk, routing);
    }
    return () => {
      const current = this.#watched.get(key);
      if (!current) return;
      current.count -= 1;
      if (current.count > 0) return;
      this.#watched.delete(key);
      if (this.#watched.size === 0) this.#stopWhenUnwatched();
    };
  }

  /**
   * BB applied `applied`, or nothing, for a pick of `requested`. BB's composer checks the pick
   * against its own copy of the machine's limit, so a lower mode most likely means the limit
   * dropped: the refused mode turns disabled at once, and the machine is read again, which
   * enables it again if something other than the limit refused it.
   */
  noteRefused(
    sdk: PluginBrowserBbSdk,
    routing: CatalogRouting,
    providerId: string,
    requested: PermissionMode,
    applied: PermissionMode | null,
  ): void {
    const key = catalogKey(routing, providerId);
    const info = this.#permissions.get(key);
    const below = permissionModeBelow(requested);
    if (
      info &&
      below !== null &&
      applied !== null &&
      isPermissionModeAbove(requested, applied) &&
      !isPermissionModeAbove(requested, info.ceiling)
    ) {
      if (!this.#clamps.has(key)) this.#clamps.set(key, info.ceiling);
      this.#permissions.set(key, { ...info, ceiling: below });
      this.#notify();
    }
    this.load(sdk, routing, providerId, { revalidate: true });
  }

  /** Reads a provider's models and permission limit, unless what is cached or under way will do. */
  load(
    sdk: PluginBrowserBbSdk,
    routing: CatalogRouting,
    providerId: string,
    options: LoadOptions = {},
  ): void {
    const key = catalogKey(routing, providerId);
    const pending = this.#inFlight.get(key);
    // A read its host's reconnect superseded answers no one, so one who joins it reads again.
    if (pending) {
      return this.#queueRerun(key, pending.superseded ? { ...options, revalidate: true } : options);
    }
    const cached = this.#catalogs.get(key);
    if (cached && cacheAnswers(cached, options)) return;
    // A re-read behind a list already shown keeps its models. Behind a kept failure it is a full
    // read, so its success clears the failure.
    const isBackground = Boolean(
      options.revalidate && !options.force && cached?.status === "ready",
    );
    // A stale model list is due a full read anyway, which reads the limit too.
    const isLimitOnly = isBackground && cached !== undefined && isFresh(cached);
    const read: Read = { routing, superseded: false, catalogChanged: false };
    this.#inFlight.set(key, read);
    const turn = this.#offers.startRead();
    // A retry takes the failure down and keeps the models listed before it.
    if (cached?.status !== "ready")
      this.#publish(routing, providerId, {
        status: "loading",
        models: cached?.models ?? NO_MODELS,
        ...(cached && { retried: true }),
      });
    const fail = (message: string) =>
      this.#publish(routing, providerId, {
        status: "error",
        models: cached?.models ?? NO_MODELS,
        message,
        fetchedAt: Date.now(),
        failures: (cached?.status === "error" ? cached.failures : 0) + 1,
      });
    const signal = AbortSignal.timeout(MODEL_DEADLINE_MS);
    Promise.resolve()
      .then(() =>
        sdk.providers.models({
          ...routingArgs(routing),
          providerId,
          ...(isLimitOnly || options.preferCached ? { preferCached: true } : {}),
          signal,
        }),
      )
      .then(async (result) => {
        // A read its host's reconnect superseded lists no providers.
        const hasJoined =
          !read.superseded && this.#storeOffers(routing, providerId, turn, result.providers);
        // Started before the machine's providers last changed: read again for a fresh list.
        if (this.#offers.isOutdated(turn) && this.#watched.has(key))
          this.#queueRerun(key, { revalidate: true });
        const ceiling = await this.#answeredCeiling(sdk, routing, key, result, signal);
        const hasNewLimit = this.#storeLimit(key, providerId, ceiling, result);
        const message = errorMessage(result);
        const isEmpty = result.models.length === 0;
        // Enabled again: what was read while it was disabled is not its list, so read it in full.
        if (hasJoined && isLimitOnly) this.#queueRerun(key, { force: true });
        if (isLimitOnly || (isBackground && message && isEmpty)) {
          if (hasNewLimit) this.#notify();
          return;
        }
        if (message && isEmpty) return fail(message);
        this.#lastListed.set(providerId, result.models);
        this.#publish(routing, providerId, {
          status: "ready",
          models: result.models,
          fetchedAt: Date.now(),
        });
      })
      .catch((error: unknown) => {
        // Every failure is kept, and retried with backoff (see `useRetry`): a refresh may be the
        // one that would hide a provider disabled meanwhile.
        if (isBackground) this.#undoClamp(key);
        fail(error instanceof Error ? error.message : "Could not load models.");
      })
      .finally(() => this.#endRead(sdk, routing, providerId, read));
  }

  #endRead(sdk: PluginBrowserBbSdk, routing: CatalogRouting, providerId: string, read: Read) {
    const key = catalogKey(routing, providerId);
    this.#inFlight.delete(key);
    // A read its host's reconnect superseded is never authoritative: the models it leaves are
    // shown but stale, so the next look (a composer watching, the picker opening) reads again,
    // as one that joined it while under way does (see `load`).
    const settled = this.#catalogs.get(key);
    if (read.superseded && settled?.status === "ready") {
      this.#catalogs.set(key, { ...settled, fetchedAt: 0 });
    }
    // A push can beat the older HTTP response. Let an open picker read
    // again only after this request has released its place.
    if (read.catalogChanged) {
      const provider = this.#offers.listed(routing).find(({ id }) => id === providerId);
      if (provider && this.#staleModels(routing, provider)) this.#notify();
      if (this.#watched.has(key) && !this.#rerun.has(key))
        this.load(sdk, routing, providerId, PICKER_READ);
    }
    const next = this.#rerun.get(key);
    if (!next) return;
    this.#rerun.delete(key);
    this.load(sdk, routing, providerId, next);
  }

  /** The read under way may have started before the change asked about: read again after it. */
  #queueRerun(key: string, options: LoadOptions) {
    if (!options.force && !options.revalidate) return;
    const queued = this.#rerun.get(key);
    this.#rerun.set(key, {
      force: Boolean(queued?.force || options.force),
      retryErrors: Boolean(queued?.retryErrors || options.retryErrors),
      revalidate: Boolean(queued?.revalidate || options.revalidate),
    });
  }

  /**
   * The limit from a machine's answer. BB answers for a machine it cannot reach with a model
   * load error and Full Access, whatever its limit, so an answer with a load error that would
   * raise the limit is checked against the machine's own record. Without that record, a known
   * limit stays.
   */
  async #answeredCeiling(
    sdk: PluginBrowserBbSdk,
    routing: CatalogRouting,
    key: string,
    result: ModelsResult,
    signal: AbortSignal,
  ): Promise<PermissionMode> {
    const known = this.#permissions.get(key)?.ceiling;
    const answered = result.permissionCeiling;
    if (!result.modelLoadError || (known && !isPermissionModeAbove(answered, known))) {
      return answered;
    }
    const hostId = this.#hosts.get(routing);
    if (hostId) {
      try {
        return (await sdk.hosts.get({ hostId, signal })).maxPermissionMode;
      } catch {
        // Fall through to what is known.
      }
    }
    return known ?? answered;
  }

  /** Stores a machine's answer; false when it matches what is stored, so nothing re-renders. */
  #storeLimit(key: string, providerId: string, ceiling: PermissionMode, result: ModelsResult) {
    const stored = this.#permissions.get(key);
    // A read queued behind this one has the newer limit, unless there is none to keep.
    if (stored && this.#rerun.has(key)) return false;
    this.#clamps.delete(key);
    const listed = result.providers.find(({ id }) => id === providerId);
    const provider = listed
      ? { name: listed.displayName, modes: listed.capabilities.permissionModes }
      : null;
    if (
      stored?.ceiling === ceiling &&
      stored.provider?.name === provider?.name &&
      stored.provider?.modes.join() === provider?.modes.join()
    )
      return false;
    this.#permissions.set(key, { ceiling, provider });
    return true;
  }

  /** The re-read that was to confirm a refusal's clamp failed: take the clamp back. */
  #undoClamp(key: string) {
    const before = this.#clamps.get(key);
    const info = this.#permissions.get(key);
    if (!before || !info || this.#rerun.has(key)) return;
    this.#clamps.delete(key);
    this.#permissions.set(key, { ...info, ceiling: before });
    this.#notify();
  }

  /**
   * Stores the providers a read lists. A provider that joined the machine's list drops its models
   * cached for this machine, read while it was disabled, so its next read lists them afresh.
   * Returns whether the read's own provider joined.
   */
  #storeOffers(
    routing: CatalogRouting,
    providerId: string,
    turn: ReadTurn,
    listed: readonly CatalogProvider[],
  ): boolean {
    const { changed, joined } = this.#offers.store(routing, providerId, turn, listed);
    const mounted = new Set([...this.#watched.values()].map((entry) => routingKey(entry.routing)));
    for (const route of this.#offers.trim((candidate) => mounted.has(candidate)))
      this.#forgetMachine(route);
    for (const id of joined) {
      const other = catalogKey(routing, id);
      if (id !== providerId && !this.#inFlight.has(other)) this.#catalogs.delete(other);
    }
    if (changed) this.#notify();
    return joined.has(providerId);
  }

  /** Drops what one machine's reads left behind, except reads still under way. */
  #forgetMachine(route: string) {
    for (const key of [...this.#catalogs.keys(), ...this.#permissions.keys()]) {
      if (!key.startsWith(`${route}|`) || this.#inFlight.has(key)) continue;
      this.#catalogs.delete(key);
      this.#permissions.delete(key);
      this.#clamps.delete(key);
    }
  }

  /**
   * Has a provider's models on a machine read again on the next look. BB signals the host, not a
   * provider or checkout, so only workspace lists and missing results turn stale, without probing
   * closed pickers or changing what is offered. Returns whether any did.
   */
  #staleModels(routing: CatalogRouting, provider: CatalogProvider): boolean {
    const key = catalogKey(routing, provider.id);
    const cached = this.#catalogs.get(key);
    if (!cached || this.#inFlight.has(key)) return false;
    if (cached.status === "ready") {
      if (cached.models.length && provider.capabilities.modelCatalogScope !== "workspace")
        return false;
      this.#catalogs.set(key, { ...cached, fetchedAt: 0 });
    }
    this.#offers.noteStaleModels(routing);
    return true;
  }

  #modelsChanged(onHost: OnHost) {
    for (const read of this.#inFlight.values()) {
      if (onHost(read.routing)) read.catalogChanged = true;
    }
    let changed = false;
    for (const routing of this.#offers.machines(onHost)) {
      for (const provider of this.#offers.listed(routing)) {
        if (this.#staleModels(routing, provider)) changed = true;
      }
    }
    if (changed) this.#notify();
  }

  /**
   * A checkout host connected again, so what it offers may have changed while it was away, such
   * as a provider now listed only on request: forget which providers its older reads vouched
   * for, and keep the reads under way on it from listing anything.
   */
  #supersedeReads(onHost: OnHost) {
    for (const read of this.#inFlight.values()) {
      if (onHost(read.routing)) read.superseded = true;
    }
    if (this.#offers.forgetVouched(onHost)) this.#notify();
  }

  #watchChanges(sdk: PluginBrowserBbSdk) {
    const reload = (onHost: OnHost, options: LoadOptions = { revalidate: true }) => {
      for (const { routing, providerId } of this.#watched.values()) {
        if (onHost(routing)) this.load(sdk, routing, providerId, options);
      }
    };
    const reloadAll = () => {
      this.#outdateOffers();
      reload(() => true);
    };
    const stopHosts = sdk.subscribe({
      event: "host:changed",
      callback: (event) => {
        const hasConnected = event.changes.includes("host-connected");
        const hasNewModels = event.changes.includes("provider-model-catalog-changed");
        if (!hasConnected && !hasNewModels) return;
        // A lookup that failed is retried here, so later changes on other machines skip it.
        for (const { routing } of this.#watched.values()) this.#hosts.resolve(sdk, routing);
        const onHost: OnHost = (routing) => {
          const hostId = this.#hosts.get(routing);
          return hostId === null || event.id === undefined || hostId === event.id;
        };
        if (hasNewModels) this.#modelsChanged(onHost);
        // Selected models can be on BB's fallback control with no open picker.
        if (!hasConnected) return reload(onHost, PICKER_READ);
        this.#supersedeReads(onHost);
        reload(onHost);
      },
    });
    const stopSystem = sdk.subscribe({
      event: "system:changed",
      callback: (event) => {
        if (event.changes.some((change) => PROVIDER_LIST_CHANGES.has(change))) reloadAll();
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
        reloadAll();
      },
    });
    this.#stopWatching = () => {
      stopHosts();
      stopSystem();
      stopConnection();
    };
    // Nothing listened before this, so a change may have been missed.
    reloadAll();
  }

  /**
   * Stops listening once nothing is watched after the current commit, and marks every machine's
   * list unknown. A composer switching provider or machine unwatches and watches again in one
   * commit, which misses nothing.
   */
  #stopWhenUnwatched() {
    queueMicrotask(() => {
      if (this.#watched.size > 0 || !this.#stopWatching) return;
      this.#stopWatching();
      this.#stopWatching = null;
      // Unheard from here on, every machine's list is unknown until read again: a composer that
      // mounts later, such as a restored draft's keyword, must not apply what it offered.
      this.#outdateOffers();
    });
  }

  #outdateOffers() {
    this.#offers.outdate();
    this.#notify();
  }

  #publish(routing: CatalogRouting, providerId: string, catalog: ProviderCatalog) {
    this.#offers.noteModels(routing, providerId);
    this.#catalogs.set(catalogKey(routing, providerId), catalog);
    this.#notify();
  }

  #notify() {
    this.#version += 1;
    this.changed();
  }
}
