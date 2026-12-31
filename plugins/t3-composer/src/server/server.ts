import { registerTemplates } from "./templates";
import { newThreadContract } from "../contract/new-thread";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { draftDispatchDecision } from "./draft-dispatch";
import { registerInlinePrompts } from "./inline-prompts";
import { startThreadsFanout } from "./threads";
import { registerPromptSuggestions } from "./suggestions/suggestions";
import { registerStarredModels } from "./starred-models";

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
