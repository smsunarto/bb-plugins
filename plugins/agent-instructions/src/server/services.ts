import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Layer, type Effect } from "effect";
import { Catalog } from "./catalog.ts";
import { Documents } from "./documents.ts";
import { Duplicates } from "./duplicates.ts";
import { Followups } from "./followups.ts";
import { Hosts } from "./hosts.ts";
import { McpCopies } from "./mcp/copies.ts";
import { McpGateway } from "./mcp/gateway.ts";
import { Mcp } from "./mcp/mcp.ts";
import { PluginApi } from "./plugin-api.ts";
import { Preview } from "./preview.ts";
import { Projects } from "./projects.ts";
import { Prompts } from "./prompts.ts";
import { DevinPublisher } from "./publish/devin.ts";
import { Publisher } from "./publish/publisher.ts";
import { RemovedTargets } from "./removed-targets.ts";
import { Sessions } from "./sessions.ts";
import { SourceStore } from "./source/store.ts";
import { MirrorSync } from "./sync/mirror-sync.ts";
import { Targets } from "./targets.ts";

type Options = {
  devinDir: string | null;
  /** How long a publish that has to stop may take over it. */
  graceMs: number;
};

/** Every service of the plugin. Each line needs only the ones below it. */
export const pluginServices = (bb: BbPluginApi, options: Options) =>
  Layer.mergeAll(Followups.layer, Duplicates.layer, Preview.layer, Mcp.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(Catalog.layer, Projects.layer, RemovedTargets.layer, McpCopies.layer),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        Publisher.layer(options),
        DevinPublisher.layer(options),
        MirrorSync.layer(),
        Sessions.layer,
        Documents.layer,
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        SourceStore.layer,
        Hosts.layer,
        Targets.layer,
        Prompts.layer,
        McpGateway.layer,
      ),
    ),
    Layer.provideMerge(Layer.succeed(PluginApi, bb)),
  );

type PluginServices = Layer.Success<ReturnType<typeof pluginServices>>;

/** Runs a handler's effect as the promise bb waits for. */
export type Run = <A, E>(effect: Effect.Effect<A, E, PluginServices>) => Promise<A>;
