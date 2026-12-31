// The server's services as plain promises, for tests that drive one of them
// against a fake bb. A fake needs only what that service calls.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Sqlite from "better-sqlite3";
import { Effect, Layer, Logger, ManagedRuntime } from "effect";
import type {
  ChangesTarget,
  ChangesView,
  CommitsView,
  ProjectFailure,
  ProjectRequest,
  ProjectResult,
} from "../src/core/components/project/project";
import type { DataRequest, LoadedData } from "../src/core/language";
import type { SearchedImage } from "../src/core/components/text";
import type { StoredUi } from "../src/core/reply/reply";
import { Bb } from "../src/server/bb";
import { Bundles } from "../src/server/browser-bundle";
import { Database, openDatabase } from "../src/server/database";
import * as gallery from "../src/server/files/gallery";
import { ThreadFiles } from "../src/server/files/thread-files";
import { VideoPreviews } from "../src/server/files/thread-videos";
import * as prepare from "../src/server/preview/prepare";
import { ProjectChanges, type Keep } from "../src/server/project/changes";
import { SourceControl } from "../src/server/project/checkout";
import { ProjectEnvironments } from "../src/server/project/environments";
import { ProjectFailed } from "../src/server/project/failure";
import { ProjectPlugins } from "../src/server/project/plugins";
import { Snapshots, type KeptView } from "../src/server/project/snapshots";
import { ProjectThreads } from "../src/server/project/thread-rows";
import { checkSpec as checkSpecEffect } from "../src/server/replies/check";
import { replyMarkdown } from "../src/server/replies/markdown";
import { brokenBlocks as brokenBlocksEffect } from "../src/server/replies/repair";
import type { BlockChecks, MediaCheck } from "../src/server/replies/readers";
import { StoredUis } from "../src/server/replies/stored-uis";
import { UsageCounts } from "../src/server/replies/usage";
import { Settings } from "../src/server/settings";
import { SharedWork } from "../src/server/shared";
import { WebLookups } from "../src/server/web/lookups";

type FakeBb = Pick<BbPluginApi, never>;

/** `layer` running against `bb`. The layer is built at once, as it is while the plugin loads. */
function serve<R, E>(bb: FakeBb, layer: Layer.Layer<R, E, Bb | SharedWork>) {
  const runtime = ManagedRuntime.make(
    layer.pipe(
      Layer.provideMerge(SharedWork.layer),
      Layer.provideMerge(Layer.succeed(Bb, bb as BbPluginApi)),
      Layer.provideMerge(Logger.layer([])),
    ),
  );
  runtime.runSync(Effect.void);
  return runtime.runPromise;
}

/** One runtime per fake, so calls on the same bb share work as they do in one plugin. */
function perBb<Run>(start: (bb: FakeBb) => Run): (bb: FakeBb) => Run {
  const running = new WeakMap<FakeBb, Run>();
  return (bb) => {
    const known = running.get(bb);
    if (known !== undefined) return known;
    const run = start(bb);
    running.set(bb, run);
    return run;
  };
}

// ── Files ───────────────────────────────────────────────────────────────────

const files = perBb((bb) =>
  serve(
    bb,
    Layer.mergeAll(VideoPreviews.layer, Bundles.layer).pipe(Layer.provideMerge(ThreadFiles.layer)),
  ),
);

export const loadThreadFile = (
  bb: FakeBb,
  threadId: string,
  path: string,
  options?: { raw?: boolean },
) => files(bb)(Effect.flatMap(ThreadFiles, ({ data }) => data(threadId, path, options)));

export const loadThreadImage = (bb: FakeBb, threadId: string, path: string) =>
  files(bb)(Effect.flatMap(ThreadFiles, ({ image }) => image(threadId, path)));

export const previewThreadVideo = (bb: FakeBb, threadId: string, path: string) =>
  files(bb)(Effect.flatMap(VideoPreviews, ({ open }) => open(threadId, path)));

export const prepareUi = (bb: FakeBb, threadId: string, spec: string) =>
  files(bb)(prepare.prepareUi(threadId, spec));

export const listGallery = () => Effect.runPromise(gallery.listGallery);
export const readGallery = (scope?: string) => Effect.runPromise(gallery.readGallery(scope));
export const readGallerySpec = (name: string) => Effect.runPromise(gallery.readGallerySpec(name));
export const loadGalleryFile = (path: string, options?: { raw?: boolean }) =>
  Effect.runPromise(gallery.loadGalleryFile(path, options));
export const loadGalleryImage = (path: string) => Effect.runPromise(gallery.loadGalleryImage(path));
export const loadGalleryVideo = (path: string) => Effect.runPromise(gallery.loadGalleryVideo(path));

// ── Web lookups ─────────────────────────────────────────────────────────────

export function createWebLookups(bb: FakeBb) {
  const run = serve(
    bb,
    WebLookups.layer.pipe(Layer.provide(Layer.mergeAll(Settings.layer, Database.layer))),
  );
  return {
    image: (url: string, intent?: "viewer-original") =>
      run(Effect.flatMap(WebLookups, (web) => web.image(url, intent))),
    checkImage: (url: string) => run(Effect.flatMap(WebLookups, (web) => web.checkImage(url))),
    search: (query: string) => run(Effect.flatMap(WebLookups, (web) => web.search(query))),
    photo: (title: string) => run(Effect.flatMap(WebLookups, (web) => web.photo(title))),
  };
}

// ── Project state ───────────────────────────────────────────────────────────

export interface SnapshotStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

export function createProjectSource({ sdk }: { sdk: unknown }, storage: SnapshotStorage) {
  const run = serve(
    { sdk, storage: { kv: storage } },
    Layer.mergeAll(
      ProjectChanges.layer.pipe(Layer.provide(Snapshots.layer)),
      ProjectThreads.layer,
    ).pipe(Layer.provide(SourceControl.layer)),
  );
  return {
    changes: (
      threadId: string,
      target: ChangesTarget,
      paths: readonly string[] | null,
      keep: Keep | null,
    ) => run(Effect.flatMap(ProjectChanges, (all) => all.changes(threadId, target, paths, keep))),
    patches: (threadId: string, target: ChangesTarget, paths: readonly string[]) =>
      run(Effect.flatMap(ProjectChanges, (all) => all.patches(threadId, target, paths))),
    commits: (threadId: string, keep: Keep | null) =>
      run(Effect.flatMap(ProjectChanges, (all) => all.commits(threadId, keep))),
    threads: (threadId: string, ids: readonly string[] | null) =>
      run(Effect.flatMap(ProjectThreads, (all) => all.threads(threadId, ids))),
  };
}

export function createSnapshots(storage: SnapshotStorage) {
  const run = serve({ storage: { kv: storage } }, Snapshots.layer);
  const kept =
    <V extends ChangesView | CommitsView>(pick: (all: Snapshots["Service"]) => KeptView<V>) =>
    (key: string, threadId: string, refresh: boolean, live: () => Promise<V | ProjectFailure>) =>
      run(
        Effect.flatMap(Snapshots, (all) =>
          pick(all)({
            key,
            threadId,
            refresh,
            live: Effect.flatMap(Effect.promise(live), (view) =>
              view.ok ? Effect.succeed(view) : Effect.fail(new ProjectFailed(view)),
            ),
          }),
        ),
      );
  return { changes: kept((all) => all.changes), commits: kept((all) => all.commits) };
}

export function createEnvironmentsSource(sdk: unknown) {
  const run = serve({ sdk }, ProjectEnvironments.layer.pipe(Layer.provide(SourceControl.layer)));
  return {
    environments: (threadId: string, withDetails: boolean) =>
      run(Effect.flatMap(ProjectEnvironments, (all) => all.environments(threadId, withDetails))),
    environment: (threadId: string, environmentId: string) =>
      run(Effect.flatMap(ProjectEnvironments, (all) => all.environment(threadId, environmentId))),
  };
}

export function createPluginsSource(sdk: unknown) {
  const run = serve({ sdk }, ProjectPlugins.layer);
  return {
    plugins: (ids: readonly string[]) =>
      run(Effect.flatMap(ProjectPlugins, (all) => all.plugins(ids))),
  };
}

// ── Replies ─────────────────────────────────────────────────────────────────

export const createDatabase = openDatabase;

const storedUis = (database: () => Sqlite.Database, maxThreadBytes?: number) =>
  (maxThreadBytes === undefined ? StoredUis.layer : StoredUis.layerWith(maxThreadBytes)).pipe(
    Layer.provideMerge(Layer.succeed(Database, Database.over(database))),
  );

export function createStoredUis(
  bb: FakeBb,
  database: () => Sqlite.Database,
  maxThreadBytes?: number,
) {
  const run = serve(bb, storedUis(database, maxThreadBytes));
  const call = <A, E>(use: (uis: StoredUis["Service"]) => Effect.Effect<A, E>) =>
    run(Effect.flatMap(StoredUis, use));
  type Fork = Parameters<StoredUis["Service"]["inherit"]>[0];
  return {
    save: (threadId: string, block: StoredUi) => call((uis) => uis.save(threadId, block)),
    read: (threadId: string, id: string) => call((uis) => uis.read(threadId, id)),
    has: (threadId: string, id: string) => call((uis) => uis.has(threadId, id)),
    inherit: (fork: Fork) => call((uis) => uis.inherit(fork)),
    release: (thread: Fork) => call((uis) => uis.release(thread)),
    sweep: () => call((uis) => uis.sweep),
  };
}

export function createUsage(bb: FakeBb, database: () => Sqlite.Database) {
  const run = serve(bb, UsageCounts.layer.pipe(Layer.provide(storedUis(database))));
  const call = <A, E>(use: (usage: UsageCounts["Service"]) => Effect.Effect<A, E>) =>
    run(Effect.flatMap(UsageCounts, use));
  return {
    read: (options: { refresh: boolean }) => call((usage) => usage.read(options)),
    count: (options: { force: boolean }) => call((usage) => usage.count(options)),
    forget: (threadId: string) => call((usage) => usage.forget(threadId)),
  };
}

type Media = (path: string) => Promise<{ ok: true } | { ok: false; error: string }>;

/** What a block reads, answered by a test's own functions. */
export interface FakeReaders {
  load(request: DataRequest): Promise<LoadedData>;
  find?: {
    search(query: string): Promise<SearchedImage | null>;
    photo(title: string): Promise<SearchedImage | null>;
  };
  project?: (request: ProjectRequest) => Promise<ProjectResult>;
  image?: Media;
  video?: Media;
  linkedImage?: Media;
}

function readers({ load, find, project, image, video, linkedImage }: FakeReaders): BlockChecks {
  const media = (check: Media | undefined): MediaCheck | undefined =>
    check && ((path) => Effect.promise(() => check(path)));
  return {
    load: (request) => Effect.promise(() => load(request)),
    searchImage: find && ((query) => Effect.promise(() => find.search(query))),
    wikiPhoto: find && ((title) => Effect.promise(() => find.photo(title))),
    project: project && ((request) => Effect.promise(() => project(request))),
    image: media(image),
    video: media(video),
    linkedImage: media(linkedImage),
  };
}

export const checkSpec = (
  spec: string,
  load: FakeReaders["load"],
  rest: Omit<FakeReaders, "load"> = {},
) => Effect.runPromise(checkSpecEffect(spec, readers({ load, ...rest })));

export const renderReplyMarkdown = (
  text: string,
  load: FakeReaders["load"],
  {
    findUi,
    ...rest
  }: Pick<FakeReaders, "find" | "project"> & {
    findUi?: (id: string) => Promise<StoredUi | null>;
  } = {},
) =>
  Effect.runPromise(
    replyMarkdown(text, readers({ load, ...rest }), (id) =>
      findUi === undefined ? Effect.succeed(null) : Effect.promise(() => findUi(id)),
    ),
  );

export const brokenBlocks = (text: string, hasUi: (id: string) => Promise<boolean>) =>
  Effect.runPromise(brokenBlocksEffect(text, (id) => Effect.promise(() => hasUi(id))));
