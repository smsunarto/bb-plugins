import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { FileRef, SaveInput, SaveResult } from "../contract/prompts.ts";
import {
  describePlugin,
  readAgentFile,
  saveAgentFile,
  type InstalledPlugin,
} from "./agent-text.ts";

export async function installedPlugins(bb: BbPluginApi): Promise<InstalledPlugin[]> {
  return (await bb.sdk.plugins.list()).plugins;
}

async function installedPlugin(bb: BbPluginApi, pluginId: string): Promise<InstalledPlugin> {
  const plugin = (await installedPlugins(bb)).find((p) => p.id === pluginId);
  if (!plugin) throw new Error(`No installed plugin ${pluginId}`);
  return plugin;
}

export function promptHandlers(bb: BbPluginApi) {
  return {
    /** Every installed plugin that gives agents text, editable ones first. */
    async plugins() {
      const described = (await installedPlugins(bb)).flatMap((plugin) => {
        const description = describePlugin(plugin);
        return description ? [description] : [];
      });
      // Two plugins can share a display name, such as bb's Secrets and a local Secrets plugin.
      const counts = new Map<string, number>();
      for (const { name } of described) counts.set(name, (counts.get(name) ?? 0) + 1);
      for (const plugin of described)
        if ((counts.get(plugin.name) ?? 0) > 1) plugin.name = `${plugin.name} (${plugin.id})`;
      described.sort(
        (a, b) =>
          Number(a.readOnly !== null) - Number(b.readOnly !== null) || a.name.localeCompare(b.name),
      );
      return { plugins: described };
    },

    async file({ pluginId, path }: FileRef) {
      return readAgentFile(await installedPlugin(bb, pluginId), path);
    },

    /**
     * Write the file, then reload its plugin: tool descriptions are captured
     * at registration, so only a reload puts them in front of the agent.
     *
     * This plugin's own files need no reload: it reads them each time it
     * uses them. A reload would also wait for this save to end, so bb would reject
     * the save after it was written.
     */
    async save(input: SaveInput): Promise<SaveResult> {
      const content = saveAgentFile(await installedPlugin(bb, input.pluginId), input);
      if (input.pluginId === bb.pluginId) return { content, reloadError: null };
      try {
        await bb.sdk.plugins.reload({ pluginId: input.pluginId });
        return { content, reloadError: null };
      } catch (error) {
        return { content, reloadError: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}
