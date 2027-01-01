// Every service of the server, wired once. `makePluginRuntime` builds it when
// the plugin loads and releases it on unload.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Layer } from "effect";
import { Bb } from "./bb";
import { Bundles } from "./browser-bundle";
import { Database } from "./database";
import { ThreadFiles } from "./files/thread-files";
import { VideoChecks, VideoPreviews } from "./files/thread-videos";
import { Previews } from "./preview/previews";
import { ProjectChanges } from "./project/changes";
import { SourceControl } from "./project/checkout";
import { ProjectEnvironments } from "./project/environments";
import { ProjectPlugins } from "./project/plugins";
import { ProjectReader } from "./project/reader";
import { Snapshots } from "./project/snapshots";
import { ProjectThreads } from "./project/thread-rows";
import { ThreadBlocks } from "./replies/blocks";
import { UiRepair } from "./replies/repair";
import { StoredUis } from "./replies/stored-uis";
import { UsageCounts } from "./replies/usage";
import { SharedSelections } from "./selections";
import { Settings } from "./settings";
import { SharedWork } from "./shared";
import { WebLookups } from "./web/lookups";

/** What the readers stand on: bb, the settings, the database and shared work. */
export const foundation = (bb: BbPluginApi) =>
  Layer.mergeAll(Database.layer, Settings.layer, SharedWork.layer).pipe(
    Layer.provideMerge(Layer.succeed(Bb, bb)),
  );

const files = Layer.mergeAll(VideoChecks.layer, VideoPreviews.layer).pipe(
  Layer.provideMerge(ThreadFiles.layer),
);
const project = ProjectReader.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      ProjectChanges.layer.pipe(Layer.provide(Snapshots.layer)),
      ProjectThreads.layer,
      ProjectEnvironments.layer,
      ProjectPlugins.layer,
    ).pipe(Layer.provide(SourceControl.layer)),
  ),
);
const previews = Previews.layer.pipe(Layer.provideMerge(Bundles.layer));
const replies = Layer.mergeAll(ThreadBlocks.layer, UiRepair.layer, UsageCounts.layer).pipe(
  Layer.provideMerge(StoredUis.layer),
);

export const services = (bb: BbPluginApi) =>
  Layer.mergeAll(previews, replies, SharedSelections.layer).pipe(
    Layer.provideMerge(Layer.mergeAll(files, project, WebLookups.layer)),
    Layer.provideMerge(foundation(bb)),
  );

export type Services = Layer.Success<ReturnType<typeof services>>;
