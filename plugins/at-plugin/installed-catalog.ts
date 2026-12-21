import type { BbPluginApi, PluginMentionItem } from "@get-bb/plugin-sdk";
import { parsePluginQuery } from "./mention-query";
import { installedIconName } from "./plugin-icon";

import {
  MAX_ITEM_SUBTITLE_BYTES,
  MAX_ITEM_TITLE_BYTES,
  boundUntrustedText,
  encodeInstalledItemId,
  normalizeStableIdentity,
  normalizeUntrustedText,
} from "./mention-context";

export type InstalledPluginRecord = Awaited<
  ReturnType<BbPluginApi["sdk"]["plugins"]["list"]>
>["plugins"][number];

interface InstalledCandidate {
  plugin: InstalledPluginRecord;
  pluginId: string;
  displayName: string;
  description: string;
  normalizedName: string;
  tier: number;
}

const RESULT_LIMIT = 6;

/** Words of a display name, so "#git" finds "The Git Helper" ahead of an id prefix. */
function nameWords(name: string): string[] {
  return name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/**
 * Exact names and ids come first. A visible name prefix or word prefix beats
 * an id prefix. Descriptions only fill the remaining slots.
 */
function matchTier(
  term: string,
  normalizedName: string,
  pluginId: string,
  description: string,
): number | null {
  if (!term || normalizedName === term) return 0;
  const id = pluginId.toLowerCase();
  if (id === term) return 1;
  if (normalizedName.startsWith(term)) return 2;
  const inName = normalizedName.includes(term);
  if (inName && nameWords(normalizedName).some((word) => word.startsWith(term))) return 3;
  if (id.startsWith(term)) return 4;
  if (inName) return 5;
  if (id.includes(term)) return 6;
  if (description.toLowerCase().includes(term)) return 7;
  return null;
}

export function usableInstalledId(plugin: InstalledPluginRecord): string | null {
  return plugin.enabled && plugin.status === "running" ? normalizeStableIdentity(plugin.id) : null;
}

export function searchInstalledPlugins(
  plugins: readonly InstalledPluginRecord[],
  query: string,
  options: { limit?: number | null } = {},
): PluginMentionItem[] {
  const { browse, term } = parsePluginQuery(query);
  const eligible: InstalledCandidate[] = [];
  const nameCounts = new Map<string, number>();
  for (const plugin of plugins) {
    const pluginId = usableInstalledId(plugin);
    if (pluginId === null) continue;
    const displayName = normalizeUntrustedText(plugin.name ?? pluginId) || pluginId;
    const normalizedName = displayName.toLowerCase();
    const description = normalizeUntrustedText(plugin.description ?? "");
    const tier = matchTier(term, normalizedName, pluginId, description);
    if (tier === null) continue;

    eligible.push({ plugin, pluginId, displayName, description, normalizedName, tier });
    nameCounts.set(normalizedName, (nameCounts.get(normalizedName) ?? 0) + 1);
  }

  return eligible
    .sort(
      (left, right) =>
        left.tier - right.tier ||
        left.normalizedName.localeCompare(right.normalizedName, "en") ||
        left.pluginId.toLowerCase().localeCompare(right.pluginId.toLowerCase(), "en"),
    )
    .slice(0, options.limit === null || browse ? undefined : (options.limit ?? RESULT_LIMIT))
    .map((candidate) => {
      // An exact id can outrank a name prefix. Show what matched, even
      // when the display name alone would uniquely identify this plugin.
      const matchedId =
        term &&
        !candidate.normalizedName.includes(term) &&
        candidate.pluginId.toLowerCase().includes(term);
      const subtitleParts =
        matchedId || (nameCounts.get(candidate.normalizedName) ?? 0) > 1
          ? [candidate.pluginId, candidate.description]
          : [candidate.description];
      const subtitle = boundUntrustedText(
        subtitleParts.filter(Boolean).join(" · "),
        MAX_ITEM_SUBTITLE_BYTES,
      );

      const item: PluginMentionItem = {
        id: encodeInstalledItemId(candidate.pluginId),
        title: boundUntrustedText(candidate.displayName, MAX_ITEM_TITLE_BYTES),
        icon: installedIconName(candidate.plugin),
      };
      if (subtitle.length > 0) item.subtitle = subtitle;
      return item;
    });
}
