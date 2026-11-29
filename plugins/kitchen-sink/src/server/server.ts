import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { registerLegacyUnityClaims } from "./lib/legacy-unity-claims.ts";
import type { KitchenSinkContext } from "./lib/context.ts";

import { migrateStorage } from "./lib/storage-migrations.ts";
import { registerCompletionSound } from "./lib/completion-sound.ts";
import { registerWorkspaceSignals } from "./lib/workspace-signals.ts";
import { registerRpivTodos } from "./lib/rpiv-todos.ts";
import { mentionProviders } from "./mentions.ts";
import { projectScripts, projectScriptsContract } from "./rpc/project-scripts.ts";
import { saveProjectScript, saveProjectScriptContract } from "./rpc/save-project-script.ts";
import {
  imageAnnotationPrompt,
  imageAnnotationPromptContract,
} from "./rpc/image-annotation-prompt.ts";

export const contract = defineRpcContract({
  projectScripts: projectScriptsContract,
  saveProjectScript: saveProjectScriptContract,
  imageAnnotationPrompt: imageAnnotationPromptContract,
});

export default async function plugin(bb: BbPluginApi): Promise<void> {
  migrateStorage(bb);
  const ctx: KitchenSinkContext = Object.freeze({ bb });
  bb.rpc.register(
    contract,
    {
      projectScripts: (input) => projectScripts(ctx, input),
      saveProjectScript: (input) => saveProjectScript(ctx, input),
      imageAnnotationPrompt: (input) => imageAnnotationPrompt(input),
    },
    {
      experimental_discoverable: true,
      experimental_description:
        "Project scripts for the thread details card, and the image annotator's prompt.",
    },
  );

  registerLegacyUnityClaims(bb);
  registerRpivTodos(bb);
  for (const provider of mentionProviders) {
    bb.ui.registerMentionProvider(provider);
  }
  registerWorkspaceSignals(bb);
  registerCompletionSound(bb);
}
