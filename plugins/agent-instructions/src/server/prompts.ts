import { Context, Effect, Layer } from "effect";
import type { FileRef, SaveInput, SaveResult } from "../contract/prompts.ts";
import {
  describePlugin,
  readAgentFile,
  saveAgentFile,
  type InstalledPlugin,
} from "./agent-text.ts";
import { attempt, messageOf, PluginApi, Refused } from "./plugin-api.ts";

/** Every plugin that gives agents text, editable ones first. */
function describeAll(installed: readonly InstalledPlugin[]) {
  const described = installed.flatMap((plugin) => {
    const description = describePlugin(plugin);
    return description ? [description] : [];
  });
  // Two plugins can share a display name, such as bb's Secrets and a local Secrets plugin.
  const counts = new Map<string, number>();
  for (const { name } of described) counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const plugin of described)
    if ((counts.get(plugin.name) ?? 0) > 1) plugin.name = `${plugin.name} (${plugin.id})`;
  return described.sort(
    (a, b) =>
      Number(a.readOnly !== null) - Number(b.readOnly !== null) || a.name.localeCompare(b.name),
  );
}

const make = Effect.gen(function* () {
  const bb = yield* PluginApi;

  const installed = Effect.map(
    attempt(() => bb.sdk.plugins.list()),
    ({ plugins }): InstalledPlugin[] => plugins,
  );
  const find = Effect.fnUntraced(function* (pluginId: string) {
    const plugin = (yield* installed).find(({ id }) => id === pluginId);
    return plugin ?? (yield* new Refused({ message: `No installed plugin ${pluginId}` }));
  });

  return {
    installed,

    plugins: Effect.flatMap(installed, (found) =>
      attempt(async () => ({ plugins: describeAll(found) })),
    ),

    file: Effect.fnUntraced(function* ({ pluginId, path }: FileRef) {
      const plugin = yield* find(pluginId);
      return yield* attempt(async () => readAgentFile(plugin, path));
    }),

    /**
     * Writes the file, then reloads its plugin: tool descriptions are captured
     * at registration, so only a reload puts them in front of the agent.
     *
     * This plugin's own files need no reload: it reads them each time it
     * uses them. A reload would also wait for this save to end, so bb would reject
     * the save after it was written.
     */
    save: Effect.fnUntraced(function* (input: SaveInput) {
      const plugin = yield* find(input.pluginId);
      const content = yield* attempt(async () => saveAgentFile(plugin, input));
      const reloadError =
        plugin.id === bb.pluginId
          ? null
          : yield* attempt(() => bb.sdk.plugins.reload({ pluginId: plugin.id })).pipe(
              Effect.as(null),
              Effect.catch((error) => Effect.succeed(messageOf(error))),
            );
      return { content, reloadError } satisfies SaveResult;
    }),
  };
});

/** The agent-facing text files of the installed plugins. */
export class Prompts extends Context.Service<Prompts, Effect.Success<typeof make>>()(
  "agent-instructions/server/Prompts",
) {
  static readonly layer = Layer.effect(Prompts, make);
}
