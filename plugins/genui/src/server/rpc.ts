// The app's calls, each answered by one service.
import type {
  ExperimentalPluginRpcHandlerContext,
  ExperimentalPluginRpcHandlersWithContext,
} from "@get-bb/plugin-sdk";
import type { PluginRuntime } from "@bb-plugins/effect-bridge";
import { Effect } from "effect";
import type { rpcContract } from "../contract/rpc";
import { keptTag } from "../contract/tags";
import {
  parseChangesTarget,
  parsePathFilter,
  type ProjectFailure,
} from "../core/components/project/project";
import { Bundles } from "./browser-bundle";
import {
  loadGalleryFile,
  loadGalleryImage,
  loadGalleryVideo,
  readGallery,
  readGallerySpec,
  sketchFont,
} from "./files/gallery";
import { ThreadFiles } from "./files/thread-files";
import { VideoPreviews } from "./files/thread-videos";
import { ProjectChanges, type Keep } from "./project/changes";
import { ProjectEnvironments } from "./project/environments";
import { failure } from "./project/failure";
import { ProjectPlugins } from "./project/plugins";
import { ProjectThreads } from "./project/thread-rows";
import { ThreadBlocks } from "./replies/blocks";
import { StoredUis } from "./replies/stored-uis";
import { UsageCounts } from "./replies/usage";
import { SharedSelections } from "./selections";
import type { Services } from "./services";
import { WebLookups } from "./web/lookups";

const invalid = (message: string): ProjectFailure => failure("invalid", message);

/** Where Changes and Commits keep what they show: the reply's block, or nowhere (the gallery). */
const keepIn = (blockKey: string | null, refresh: boolean): Keep | null =>
  blockKey === null ? null : { blockKey, refresh };

export function rpcHandlers(
  { run }: PluginRuntime<Services>,
  /** Has every open window read what carries these tags again. */
  invalidate: (tags: readonly string[]) => void,
): ExperimentalPluginRpcHandlersWithContext<typeof rpcContract> {
  /** Runs a method until its caller stops waiting. Work it shares goes on for the others. */
  const answer =
    <I, A, E>(work: (input: I) => Effect.Effect<A, E, Services>) =>
    (input: I, { experimental_signal: signal }: ExperimentalPluginRpcHandlerContext) =>
      run(work(input), signal);

  /** A refresh replaced what the block keeps: its other copies show the old one. */
  const refreshed =
    (threadId: string, blockKey: string | null, refresh: boolean) =>
    ({ ok }: { readonly ok: boolean }) =>
      Effect.sync(() => {
        if (ok && refresh && blockKey !== null) invalidate([keptTag(threadId, blockKey)]);
      });

  return {
    app_library: answer(({ name }) => Effect.flatMap(Bundles, ({ library }) => library(name))),
    read_selections: answer(({ threadId }) =>
      Effect.flatMap(SharedSelections, ({ read }) => read(threadId)).pipe(
        Effect.map(({ selections }) => selections),
      ),
    ),
    share_selection: answer((input) =>
      Effect.flatMap(SharedSelections, ({ update }) => update(input)),
    ),

    get_ui: answer(({ threadId, id }) =>
      Effect.flatMap(StoredUis, ({ read }) => read(threadId, id)),
    ),
    load_data: answer(({ threadId, path, raw }) =>
      Effect.flatMap(ThreadFiles, ({ data }) => data(threadId, path, { raw })),
    ),
    load_image: answer(({ threadId, path }) =>
      Effect.flatMap(ThreadFiles, ({ image }) => image(threadId, path)),
    ),
    load_video: answer(({ threadId, path }) =>
      Effect.flatMap(VideoPreviews, ({ open }) => open(threadId, path)),
    ),
    render_markdown: answer(({ threadId, text }) =>
      Effect.flatMap(ThreadBlocks, ({ markdown }) => markdown(threadId, text)).pipe(
        Effect.map((markdown) => ({ markdown })),
      ),
    ),

    gallery_list: answer((input) => readGallery(input?.scope)),
    gallery_get: answer(({ name }) => Effect.map(readGallerySpec(name), (source) => ({ source }))),
    gallery_data: answer(({ path, raw }) => loadGalleryFile(path, { raw })),
    gallery_media: answer(({ kind, path }) =>
      kind === "image" ? loadGalleryImage(path) : loadGalleryVideo(path),
    ),
    sketch_font: answer(() => Effect.map(sketchFont, (dataUrl) => ({ dataUrl }))),

    web_image: answer(({ url, intent }) =>
      Effect.flatMap(WebLookups, ({ image }) => image(url, intent)),
    ),
    web_search: answer(({ query }) => Effect.flatMap(WebLookups, ({ search }) => search(query))),
    web_photo: answer(({ title }) => Effect.flatMap(WebLookups, ({ photo }) => photo(title))),
    web_geocode: answer(({ name, near }) =>
      Effect.flatMap(WebLookups, ({ geocode }) => geocode(name, near)),
    ),
    web_tile: answer(({ z, x, y }) => Effect.flatMap(WebLookups, ({ tile }) => tile(z, x, y))),

    project_changes: answer(({ threadId, target: written, paths: filter, blockKey, refresh }) => {
      const target = parseChangesTarget(written);
      if (!target.ok) return Effect.succeed(invalid(target.error));
      const paths = parsePathFilter(filter);
      if (!paths.ok) return Effect.succeed(invalid(paths.error));
      return Effect.flatMap(ProjectChanges, ({ changes }) =>
        changes(threadId, target.value, paths.value, keepIn(blockKey, refresh)),
      ).pipe(Effect.tap(refreshed(threadId, blockKey, refresh)));
    }),
    project_patches: answer(({ threadId, target: written, paths }) => {
      const target = parseChangesTarget(written);
      if (!target.ok) return Effect.succeed(invalid(target.error));
      return Effect.flatMap(ProjectChanges, ({ patches }) =>
        patches(threadId, target.value, paths),
      );
    }),
    project_commits: answer(({ threadId, blockKey, refresh }) =>
      Effect.flatMap(ProjectChanges, ({ commits }) =>
        commits(threadId, keepIn(blockKey, refresh)),
      ).pipe(Effect.tap(refreshed(threadId, blockKey, refresh))),
    ),
    project_threads: answer(({ threadId, ids }) =>
      Effect.flatMap(ProjectThreads, ({ threads }) => threads(threadId, ids)),
    ),
    project_environments: answer(({ threadId }) =>
      Effect.flatMap(ProjectEnvironments, ({ environments }) => environments(threadId, false)),
    ),
    project_environment: answer(({ threadId, environmentId }) =>
      Effect.flatMap(ProjectEnvironments, ({ environment }) =>
        environment(threadId, environmentId),
      ),
    ),
    project_plugins: answer(({ ids }) =>
      Effect.flatMap(ProjectPlugins, ({ plugins }) => plugins(ids)),
    ),

    usage_stats: answer((input) =>
      Effect.flatMap(UsageCounts, ({ read }) => read({ refresh: input?.refresh === true })),
    ),
  };
}
