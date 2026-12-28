import { registerTemplates } from "./src/prompt-stash/server";
import { newThreadContract } from "./src/new-thread/contract";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { draftDispatchDecision } from "./src/draft-dispatch";
import { registerInlinePrompts } from "./src/inline-prompts/server";
import { startThreadsFanout } from "./src/multi-model-fanout/server";
import { registerPromptSuggestions } from "./src/prompt-suggestion/server";
import { registerStarredModels } from "./src/starred-models/server";

export default async function plugin(bb: BbPluginApi): Promise<void> {
  bb.experimental_hooks.on("message.dispatch", (context) =>
    draftDispatchDecision({ pluginId: bb.pluginId, context }),
  );
  registerStarredModels(bb);
  registerTemplates(bb);
  bb.rpc.register(newThreadContract, {
    async startThread(request) {
      const thread = await bb.sdk.threads.spawn({
        ...request,
        // workaround:t3-composer/popup-permission-mode begin
        // bb drops a mode without a source, then starts in "auto" if the project's saved
        // provider is another one. The composer showed this mode, so it is the one to use.
        executionInputSources: { ...request.executionInputSources, permissionMode: "explicit" },
        // workaround:t3-composer/popup-permission-mode end
        visibility: "visible",
      });
      return { threadId: thread.id };
    },
    startThreads(request) {
      return startThreadsFanout(bb, request);
    },
  });
  registerInlinePrompts(bb);
  await registerPromptSuggestions(bb);
}
