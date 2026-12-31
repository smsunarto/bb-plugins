// The contract as the app's cached reads use it: the same methods, types and
// tags as rpc.ts, without the schemas. The server checks every input and
// answer against those; here they would only add zod (about 100 KB) to what a
// reply's first UI has to load.
import type { StandardSchemaV1 } from "@get-bb/plugin-sdk";
import type { rpcContract } from "./rpc";
import { readTags } from "./tags";

type Contract = typeof rpcContract;

const unchecked: StandardSchemaV1 = {
  "~standard": { version: 1, vendor: "genui", validate: (value) => ({ value }) },
};

const tags: { readonly [Method in keyof Contract]?: unknown } = readTags;

/** What the app reads and writes through bb's cache. */
const METHODS = [
  "app_library",
  "get_ui",
  "project_changes",
  "project_commits",
  "project_environment",
  "project_environments",
  "project_patches",
  "project_plugins",
  "project_threads",
  "read_selections",
  "share_selection",
  "usage_stats",
  "web_photo",
  "web_search",
] as const satisfies readonly (keyof Contract)[];

export const clientContract = Object.fromEntries(
  METHODS.map((name) => [name, { input: unchecked, output: unchecked, tags: tags[name] }]),
) as unknown as Pick<Contract, (typeof METHODS)[number]>;
