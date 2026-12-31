import type { PluginRpcHandlers } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import type { contract } from "../contract/contract.ts";
import type { Rule } from "../core/rules.ts";
import { Catalog } from "./catalog.ts";
import { Documents } from "./documents.ts";
import { Duplicates } from "./duplicates.ts";
import { Mcp } from "./mcp/mcp.ts";
import { Preview } from "./preview.ts";
import { Projects } from "./projects.ts";
import { Prompts } from "./prompts.ts";
import { RemovedTargets } from "./removed-targets.ts";
import { SourceStore } from "./source/store.ts";
import { Targets } from "./targets.ts";

type Handlers = PluginRpcHandlers<typeof contract>;
type Answer<Method extends keyof Handlers> = Effect.Effect<
  Awaited<ReturnType<Handlers[Method]>>,
  unknown
>;

/** What answers each call: an effect, or a function of the call's input that returns one. */
export type RpcMethods = {
  [Method in keyof Handlers]:
    | Answer<Method>
    | ((input: Parameters<Handlers[Method]>[0]) => Answer<Method>);
};

/** Calls that change nothing, so they stop when the page that asked goes away. */
export const READS: ReadonlySet<string> = new Set<keyof Handlers>([
  "catalog",
  "catalogFile",
  "catalogShadows",
  "documentFiles",
  "documentSources",
  "duplicateLines",
  "file",
  "mcpHealth",
  "mcpMachines",
  "mcpScan",
  "mcpServers",
  "mcpTools",
  "mergeState",
  "models",
  "plugins",
  "preview",
  "projectDuplicates",
  "readDocument",
  "rules",
  "targets",
]);

export const rpcMethods = Effect.gen(function* () {
  const store = yield* SourceStore;
  const targets = yield* Targets;
  const removedTargets = yield* RemovedTargets;
  const { plugins, file, save } = yield* Prompts;
  return {
    ...(yield* Documents),
    ...(yield* Catalog),
    ...(yield* Preview),
    ...(yield* Duplicates),
    ...(yield* Projects),
    ...(yield* Mcp),
    plugins,
    file,
    save,
    rules: Effect.map(store.refresh, () => store.source.rulesState()),
    saveRules: ({ rules, revision }: { rules: Rule[]; revision: number }) =>
      store.saveRules(rules, revision),
    changeRule: store.changeRule,
    // A project leaves no event, so opening the page is when a removed one is noticed.
    targets: Effect.andThen(removedTargets.check, targets.list),
    models: targets.models,
  } satisfies RpcMethods;
});
