import { newThreadContract } from "./src/new-thread/contract";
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
  bb.rpc.register(newThreadContract, {
    async presetTargets() {
      const [projects, hosts] = await Promise.all([bb.sdk.projects.list(), bb.sdk.hosts.list()]);
      return { projects: projects.map((p) => p.id), hosts: hosts.map((h) => h.id) };
    },
    async startThread(request) {
      const thread = await bb.sdk.threads.spawn({ ...request, visibility: "visible" });
      return { threadId: thread.id };
    },
  });
  registerInlinePrompts(bb);
  await registerPromptSuggestions(bb);
}
