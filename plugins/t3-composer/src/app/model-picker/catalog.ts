import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  experimental_useProviders as useProviders,
  useSdk,
  type PluginBrowserBbSdk,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import {
  type CatalogModel,
  type CatalogProvider,
  type CatalogRouting,
  type PermissionInfo,
  pickableModels,
  type ProviderCatalog,
} from "../../core/catalog";
import { newThreadRouting, routingKey, threadRouting } from "../../core/catalog-routing";
import type { PermissionMode } from "../../core/permission-modes";
import { shared } from "../window";
import { PICKER_READ, type CatalogStore } from "./catalog-store";

const FIRST_RETRY_MS = 5_000;
const MAX_RETRY_MS = 2 * 60_000;
const NO_PROVIDERS: readonly CatalogProvider[] = [];
const NO_MODELS: readonly CatalogModel[] = [];

/** When a read that failed `failures` times in a row, last at `failedAt`, is tried again. */
function retryAt(failedAt: number, failures: number) {
  return failedAt + Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS);
}

/** Re-renders with every change of what has been read. */
function useCatalogStore(): CatalogStore {
  const { catalog } = shared;
  useSyncExternalStore(catalog.subscribe, catalog.version);
  return catalog;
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
  const catalog = useCatalogStore();
  const providersKnown = catalog.providersKnown(routing);
  const providers = catalog.providers(routing, selectedProviderId);
  const offered = providersKnown ? providers : NO_PROVIDERS;

  // The selected provider's read carries the machine's provider list, watched for changes.
  useEffect(
    () => (selectedProviderId ? catalog.watch(sdk, routing, selectedProviderId) : undefined),
    [catalog, sdk, routing, selectedProviderId],
  );

  useRetry(sdk, catalog, routing, selectedProviderId);

  return {
    providers,
    providersKnown,
    pickable: (providerId) =>
      offered.some((provider) => provider.id === providerId)
        ? pickableModels(catalog.models(routing, providerId))
        : NO_MODELS,
    describe: (providerId) =>
      providers.find((provider) => provider.id === providerId) ??
      directory.find((provider) => provider.id === providerId),
    catalogFor: (providerId) => catalog.shownModels(routing, providerId),
    revision: `${catalog.revision(routing)}|${offered.map((p) => p.id).join(",")}`,
    retry: (providerId) => {
      if (enabled) catalog.load(sdk, routing, providerId, { force: true });
    },
    loadAll: () => {
      if (!enabled) return;
      // The selected provider's read also lists the machine's providers, offered or not yet.
      const ids = new Set(offered.map((provider) => provider.id));
      if (selectedProviderId) ids.add(selectedProviderId);
      for (const providerId of ids) catalog.load(sdk, routing, providerId, PICKER_READ);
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
  catalog: CatalogStore,
  routing: CatalogRouting,
  selectedProviderId: string | null,
) {
  const selected = selectedProviderId ? catalog.models(routing, selectedProviderId) : undefined;
  const nextRetryAt =
    selected?.status === "error" ? retryAt(selected.fetchedAt, selected.failures) : null;
  useEffect(() => {
    if (nextRetryAt === null || !selectedProviderId) return;
    const retry = () => catalog.load(sdk, routing, selectedProviderId, { retryErrors: true });
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", onVisible);
      retry();
    };
    const timer = setTimeout(() => {
      if (document.visibilityState === "visible") return retry();
      document.addEventListener("visibilitychange", onVisible);
    }, nextRetryAt - Date.now());
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [sdk, catalog, routing, selectedProviderId, nextRetryAt]);
}

/**
 * The providers a composer may switch to, without reading anything: what `useModelCatalog`
 * offers once its pickers have read the machine, or null until then and while that list is
 * stale. The list keeps its reference while its content is unchanged.
 */
export function useListedProviders(composer: PluginComposerApi): readonly CatalogProvider[] | null {
  const routing = useCatalogRouting(composer, true);
  const catalog = useCatalogStore();
  return catalog.providersKnown(routing)
    ? catalog.providers(routing, composer.selection?.providerId ?? null)
    : null;
}

/**
 * The routed machine's permission limit and the provider's modes, loading them when missing
 * and re-reading them when the machine's limit may have changed (see `CatalogStore.permissions`).
 */
export function usePermissionInfo(
  routing: CatalogRouting | null,
  providerId: string | null,
): PermissionInfo | null | undefined {
  const sdk = useSdk();
  const catalog = useCatalogStore();
  useEffect(
    () => (routing && providerId ? catalog.watch(sdk, routing, providerId) : undefined),
    [catalog, sdk, routing, providerId],
  );
  return routing && providerId ? catalog.permissions(routing, providerId) : undefined;
}

/** See `CatalogStore.noteRefused`. */
export function notePermissionRefused(
  sdk: PluginBrowserBbSdk,
  routing: CatalogRouting,
  providerId: string,
  requested: PermissionMode,
  applied: PermissionMode | null,
): void {
  shared.catalog.noteRefused(sdk, routing, providerId, requested, applied);
}
