/** What a machine offers to pick from: its providers, their models, and the modes it allows. */
import type { PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";
import type { PermissionMode } from "./permission-modes";

export type ModelsResult = Awaited<ReturnType<PluginBrowserBbSdk["providers"]["models"]>>;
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
