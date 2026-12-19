import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { registerLegacyUnityClaims } from "./lib/legacy-unity-claims.ts";
import type { KitchenSinkContext } from "./lib/context.ts";

import { migrateStorage } from "./lib/storage-migrations.ts";
import { registerCompletionSound } from "./lib/completion-sound.ts";
import { registerWorkspaceSignals } from "./lib/workspace-signals.ts";
import { registerRpivTodos } from "./lib/rpiv-todos.ts";
import { registerWorktreeLifecycle } from "./lib/worktree-lifecycle.ts";
import { createDevServersHostClient } from "./lib/dev-servers.ts";
import { mentionProviders } from "./mentions.ts";
import { projectScripts, projectScriptsContract } from "./rpc/project-scripts.ts";
import { saveProjectScript, saveProjectScriptContract } from "./rpc/save-project-script.ts";
import { registerSideChats } from "./rpc/side-chats.ts";
import {
  stopDevServer,
  stopDevServerContract,
  threadDevServers,
  threadDevServersContract,
} from "./rpc/dev-servers.ts";
import { recordScriptTerminal, recordScriptTerminalContract } from "./rpc/worktree-lifecycle.ts";

export const contract = defineRpcContract({
  projectScripts: projectScriptsContract,
  saveProjectScript: saveProjectScriptContract,
  recordScriptTerminal: recordScriptTerminalContract,
  threadDevServers: threadDevServersContract,
  stopDevServer: stopDevServerContract,
});

export default async function plugin(bb: BbPluginApi): Promise<void> {
  migrateStorage(bb);
  const ctx: KitchenSinkContext = Object.freeze({ bb });
  const devServersHost = createDevServersHostClient(bb);
  bb.rpc.register(
    contract,
    {
      projectScripts: (input) => projectScripts(ctx, input),
      saveProjectScript: (input) => saveProjectScript(ctx, input),
      recordScriptTerminal: (input) => recordScriptTerminal(ctx, input),
      threadDevServers: (input) => threadDevServers(ctx, input, devServersHost),
      stopDevServer: (input) => stopDevServer(ctx, input, devServersHost),
    },
    {
      experimental_discoverable: true,
      experimental_description: "Project scripts, lifecycle hooks, and dev servers for threads.",
    },
  );

  registerLegacyUnityClaims(bb);
  registerRpivTodos(bb);
  for (const provider of mentionProviders) {
    bb.ui.registerMentionProvider(provider);
  }
  registerWorkspaceSignals(bb);
  registerCompletionSound(bb);
  registerSideChats(bb);
  registerWorktreeLifecycle(bb);
}
