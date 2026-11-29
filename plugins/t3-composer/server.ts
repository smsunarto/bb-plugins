import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { draftDispatchDecision } from "./src/draft-dispatch";
import { registerInlinePrompts } from "./src/inline-prompts/server";
import { registerPromptSuggestions } from "./src/prompt-suggestion/server";
import { registerStarredModels } from "./src/starred-models/server";

export default async function plugin(bb: BbPluginApi): Promise<void> {
  bb.experimental_hooks.on("message.dispatch", (context) =>
    draftDispatchDecision({ pluginId: bb.pluginId, context }),
  );
  registerStarredModels(bb);
  registerInlinePrompts(bb);
  await registerPromptSuggestions(bb);
}
