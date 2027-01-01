// The app ↔ server contract. bb parses every input on the server and every
// answer against its schema, so both sides work with checked values. Lookups
// and file reads answer with `{ok: false}` values the UI shows in place.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import * as z from "zod";
import { APP_LIBRARIES } from "../core/app-block/appLibraries";
import { MAX_PLUGIN_CLAIMS } from "../core/components/evidence/plugins";
import { MAX_PATH_FILTERS, MAX_THREAD_IDS } from "../core/components/project/project";
import { UI_ID } from "../core/reply/reply";
import { loadedDataSchema, loadedImageSchema, loadedVideoSchema } from "./files";
import {
  changesResultSchema,
  commitsResultSchema,
  environmentDetailResultSchema,
  environmentsResultSchema,
  patchesResultSchema,
  pluginsResultSchema,
  threadsResultSchema,
} from "./project";
import { selectionInputSchema, selectionSnapshotSchema } from "./selections";
import { readTags } from "./tags";
import { usageStatsSchema } from "./usage";
import {
  locatedSchema,
  MAX_TILE_ZOOM,
  webImageSchema,
  webPhotoSchema,
  webPlaceSchema,
  webSearchSchema,
} from "./web";

const filePath = z.string().min(1).max(1024);
const threadId = z.string().min(1);

// Project components: the thread is the one whose reply holds the UI;
// `blockKey` (null in the gallery) keeps what Changes and Commits first showed.
const projectThread = z.string().min(1).max(64);
const blockKey = z.string().min(1).max(512).nullable();

export const rpcContract = defineRpcContract({
  read_selections: {
    input: selectionInputSchema.pick({ threadId: true }),
    output: z.array(selectionSnapshotSchema),
    tags: readTags.read_selections,
  },
  share_selection: { input: selectionInputSchema, output: z.boolean() },
  app_library: {
    input: z.object({ name: z.enum(APP_LIBRARIES) }),
    output: z.string(),
  },
  get_ui: {
    // Null: this thread has no such UI, and won't: another read answers the same.
    input: z.object({ threadId, id: z.string().regex(UI_ID) }),
    output: z
      .strictObject({ source: z.string(), language: z.enum(["ui", "app"]), order: z.number() })
      .nullable(),
  },
  load_data: {
    // `raw` (Snippet) returns the file's text unparsed.
    input: z.object({ threadId, path: filePath, raw: z.boolean().optional() }),
    output: loadedDataSchema,
  },
  load_image: { input: z.object({ threadId, path: filePath }), output: loadedImageSchema },
  load_video: { input: z.object({ threadId, path: filePath }), output: loadedVideoSchema },
  render_markdown: {
    input: z.object({ threadId, text: z.string() }),
    output: z.strictObject({ markdown: z.string() }),
  },
  // The UI gallery page: example specs in gallery/, which load files from gallery/.
  // Zero-argument calls: BB's CLI and older clients send null or nothing.
  // `sources` holds the text of the specs `scope` shows ("" or none: all; a
  // component; one example's name without .ui). One it couldn't read is missing.
  gallery_list: {
    input: z.object({ scope: z.string().max(200).optional() }).nullish(),
    output: z.strictObject({
      names: z.array(z.string()),
      sources: z.record(z.string(), z.string()),
    }),
  },
  gallery_get: {
    input: z.object({ name: z.string().min(1).max(200) }),
    output: z.strictObject({ source: z.string() }),
  },
  gallery_data: {
    input: z.object({ path: filePath, raw: z.boolean().optional() }),
    output: loadedDataSchema,
  },
  gallery_media: {
    input: z.object({ kind: z.enum(["image", "video"]), path: filePath }),
    output: loadedImageSchema,
  },
  // Excalifont for Excalidraw-style diagrams (Diagram), as a data URL.
  sketch_font: {
    input: z.object({}).nullish(),
    output: z.strictObject({ dataUrl: z.string() }),
  },
  // Web lookups (server/web/lookups.ts); each answers with a failure value when webLookups is off.
  web_image: {
    input: z.object({
      url: z.string().min(1).max(2048),
      intent: z.literal("viewer-original").optional(),
    }),
    output: webImageSchema,
  },
  web_search: {
    input: z.object({ query: z.string().min(1).max(200) }),
    output: webSearchSchema,
  },
  web_photo: {
    input: z.object({ title: z.string().min(1).max(200) }),
    output: webPhotoSchema,
  },
  web_geocode: {
    input: z.object({ name: z.string().min(1).max(200), near: locatedSchema.nullable() }),
    output: webPlaceSchema,
  },
  web_tile: {
    input: z.object({
      z: z.number().int().min(0).max(MAX_TILE_ZOOM),
      x: z.number().int().min(0),
      y: z.number().int().min(0),
    }),
    output: webImageSchema,
  },
  project_changes: {
    input: z.object({
      threadId: projectThread,
      target: z.string().max(64).nullable(),
      paths: z.array(z.string().max(1024)).max(MAX_PATH_FILTERS).nullable(),
      blockKey,
      refresh: z.boolean(),
    }),
    output: changesResultSchema,
    tags: readTags.project_changes,
  },
  project_patches: {
    input: z.object({
      threadId: projectThread,
      target: z.string().max(64).nullable(),
      paths: z.array(filePath).min(1).max(25),
    }),
    output: patchesResultSchema,
  },
  project_commits: {
    input: z.object({ threadId: projectThread, blockKey, refresh: z.boolean() }),
    output: commitsResultSchema,
    tags: readTags.project_commits,
  },
  project_threads: {
    input: z.object({
      threadId: projectThread,
      ids: z.array(z.string().max(64)).max(MAX_THREAD_IDS).nullable(),
    }),
    output: threadsResultSchema,
  },
  // Environments: the list with threads first; each environment's git status and pull request on request.
  project_environments: {
    input: z.object({ threadId: projectThread }),
    output: environmentsResultSchema,
  },
  project_environment: {
    input: z.object({ threadId: projectThread, environmentId: z.string().min(1).max(64) }),
    output: environmentDetailResultSchema,
  },
  // The Usage page. Each call also starts a count of what changed.
  usage_stats: {
    // `refresh` counts even when a count just finished.
    input: z.object({ refresh: z.boolean().optional() }).nullish(),
    output: usageStatsSchema,
    tags: readTags.usage_stats,
  },
  // Plugins: BB's state of the plugins a reply names. Not tied to a thread.
  project_plugins: {
    input: z.object({ ids: z.array(z.string().min(1).max(80)).min(1).max(MAX_PLUGIN_CLAIMS) }),
    output: pluginsResultSchema,
  },
});
