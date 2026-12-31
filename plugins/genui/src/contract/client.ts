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

const method = <Method extends keyof Contract>(name: Method) => ({
  [name]: { input: unchecked, output: unchecked, tags: tags[name] },
});

export const clientContract = {
  ...method("app_library"),
  ...method("get_ui"),
  ...method("project_changes"),
  ...method("project_commits"),
  ...method("project_environment"),
  ...method("project_environments"),
  ...method("project_patches"),
  ...method("project_plugins"),
  ...method("project_threads"),
  ...method("read_selections"),
  ...method("share_selection"),
  ...method("usage_stats"),
  ...method("web_photo"),
  ...method("web_search"),
} as unknown as Contract;
