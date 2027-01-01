// Plugins: BB's state of the plugins a reply names, by id, through the SDK's
// plugin list. Only the ids asked for and the few fields the component shows
// are returned. Readers that ask at the same moment share one list.
import { Clock, Context, Effect, Layer } from "effect";
import {
  PLUGIN_ID,
  type PluginInfo,
  type PluginState,
} from "../../core/components/evidence/plugins";
import type { PluginsResult } from "../../core/components/project/project";
import { answerWithin, attempt, Bb } from "../bb";
import { SharedWork } from "../shared";
import { orFailure, refused } from "./failure";

/** The fields of BB's plugin list entry Plugins reads. */
export interface PluginEntry {
  readonly id: string;
  readonly name: string | null;
  readonly version?: string | null;
  readonly icon?: string | null;
  readonly sourceDisplay: string;
  readonly sourceNotice: string | null;
  readonly status: PluginInfo["status"];
  readonly statusDetail: string | null;
}

function pluginInfo(entry: PluginEntry): PluginInfo {
  return {
    found: true,
    id: entry.id,
    name: entry.name?.trim() || entry.id,
    version: entry.version ?? null,
    icon: entry.icon ?? null,
    source: entry.sourceDisplay,
    sourceNotice: entry.sourceNotice,
    status: entry.status,
    statusDetail: entry.statusDetail,
  };
}

export class ProjectPlugins extends Context.Service<
  ProjectPlugins,
  { readonly plugins: (ids: readonly string[]) => Effect.Effect<PluginsResult> }
>()("genui/server/ProjectPlugins") {
  static readonly layer = Layer.effect(
    ProjectPlugins,
    Effect.gen(function* () {
      const bb = yield* Bb;
      const { share } = yield* SharedWork;
      const installed = share(
        "plugins",
        attempt((signal) => bb.sdk.plugins.list({ signal })).pipe(
          answerWithin("10 seconds"),
          Effect.map(
            ({ plugins }) =>
              new Map<string, PluginEntry>(plugins.map((entry) => [entry.id, entry])),
          ),
        ),
      );
      return ProjectPlugins.of({
        plugins: (ids) =>
          Effect.gen(function* () {
            const invalid = ids.find((id) => !PLUGIN_ID.test(id));
            if (invalid !== undefined)
              return yield* refused("invalid", `"${invalid}" is not a plugin id`);
            const known = yield* installed;
            const plugins = ids.map((id): PluginState => {
              const entry = known.get(id);
              return entry === undefined ? { found: false, id } : pluginInfo(entry);
            });
            return { ok: true as const, plugins, fetchedAt: yield* Clock.currentTimeMillis };
          }).pipe(orFailure("BB couldn't list its plugins")),
      });
    }),
  );
}
