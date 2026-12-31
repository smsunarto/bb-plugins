import { makePluginRuntime } from "@bb-plugins/effect-bridge";
import { type BbPluginApi, experimental_PluginRpcRefusal as Refusal } from "@get-bb/plugin-sdk";
import { Effect, Layer } from "effect";
import { INLINE_PROMPT_PROVIDER_ID, inlinePromptsContract } from "../contract/inline-prompts";
import { newThreadContract } from "../contract/new-thread";
import {
  PROMPT_SUGGESTIONS_SETTING_KEY,
  promptSuggestionContract,
} from "../contract/prompt-suggestion";
import { t3ComposerContract } from "../contract/starred-models";
import { templateContract } from "../contract/templates";
import { Bb } from "./bb";
import { draftDispatchDecision } from "./draft-dispatch";
import { InlinePrompts } from "./inline-prompts";
import { defineComposerSettings } from "./settings";
import { StarredModels } from "./starred-models";
import { PromptSuggestions, type PromptSuggestionsOptions } from "./suggestions/suggestions";
import { Templates } from "./templates";
import { Threads } from "./threads";

/** Tests replace the suggestion source, which would otherwise run the machine's `claude`. */
export function composerPlugin(options: { suggestions?: PromptSuggestionsOptions } = {}) {
  return async function plugin(bb: BbPluginApi): Promise<void> {
    bb.experimental_hooks.on("message.dispatch", (context) =>
      draftDispatchDecision({ pluginId: bb.pluginId, context }),
    );
    const settings = defineComposerSettings(bb);
    const { [PROMPT_SUGGESTIONS_SETTING_KEY]: suggest } = await settings.get();

    const runtime = await makePluginRuntime(
      bb,
      Layer.mergeAll(
        StarredModels.layer,
        Templates.layer,
        InlinePrompts.layer,
        Threads.layer,
        PromptSuggestions.layer(suggest, options.suggestions),
      ).pipe(Layer.provide(Layer.succeed(Bb, bb))),
    );

    bb.rpc.register(t3ComposerContract, {
      starredModels: () =>
        runtime.run(
          StarredModels.pipe(
            Effect.flatMap((stars) => stars.list),
            Effect.map((models) => ({ models })),
          ),
        ),
      changeStarredModels: (change) =>
        runtime.run(
          StarredModels.pipe(
            Effect.flatMap((stars) => stars.change(change)),
            Effect.map((models) => ({ models })),
            Effect.mapError(({ message }) => new Refusal({ code: "invalid", message })),
          ),
        ),
    });

    bb.rpc.register(templateContract, {
      templates: () => runtime.run(Effect.flatMap(Templates, (templates) => templates.list)),
      changeTemplates: (change) =>
        runtime.run(Effect.flatMap(Templates, (templates) => templates.change(change))),
      importTemplates: (items) =>
        runtime.run(Effect.flatMap(Templates, (templates) => templates.import(items))),
    });

    bb.rpc.register(newThreadContract, {
      startThread: (request) =>
        runtime.run(Effect.flatMap(Threads, (threads) => threads.start(request))),
      startThreads: (request) =>
        runtime.run(Effect.flatMap(Threads, (threads) => threads.startMany(request))),
    });

    bb.rpc.register(inlinePromptsContract, {
      inlinePrompts: () =>
        runtime.run(
          InlinePrompts.pipe(
            Effect.flatMap((prompts) => prompts.names),
            Effect.map((names) => ({ names })),
          ),
        ),
    });
    // The composer inserts these pills from its `/` menu; a provider needs a trigger, but `@`
    // searches find nothing here, so the `@` menu is unchanged.
    bb.ui.registerMentionProvider({
      id: INLINE_PROMPT_PROVIDER_ID,
      label: "Inline prompts",
      search: () => [],
      async resolve(name) {
        const context = await runtime.run(
          Effect.flatMap(InlinePrompts, (prompts) => prompts.read(name)),
        );
        if (context === null)
          throw new Error(
            `/${name} is no longer an inline prompt. Remove the pill and pick it again from the / menu.`,
          );
        return { context };
      },
    });

    const suggestions = await runtime.run(PromptSuggestions);
    settings.onChange((next) => suggestions.setEnabled(next[PROMPT_SUGGESTIONS_SETTING_KEY]));
    bb.events.on("thread.idle", ({ thread, lastAssistantText }) =>
      suggestions.threadIdle(thread, lastAssistantText),
    );
    bb.events.on("thread.active", ({ thread }) => suggestions.threadActive(thread.id));
    bb.events.on("thread.failed", ({ thread }) => suggestions.threadFailed(thread.id));
    bb.events.on("thread.archived", ({ thread }) => suggestions.threadGone(thread.id));
    bb.events.on("thread.deleted", ({ thread }) => suggestions.threadGone(thread.id));
    bb.events.on("message.queued", ({ entry }) => suggestions.messageQueued(entry.threadId));
    bb.rpc.register(promptSuggestionContract, {
      promptSuggestion: async ({ threadId }) => ({ suggestion: suggestions.read(threadId) }),
    });
  };
}

export default composerPlugin();
