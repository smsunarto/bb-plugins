// The agent tools. Agents send UI with render_ui, which checks it and returns
// the `::ui` line their reply carries.
import type { BbPluginApi, PluginAgentToolResult } from "@get-bb/plugin-sdk";
import type { PluginRuntime } from "@bb-plugins/effect-bridge";
import { instructionFiles } from "@bb-plugins/instructions";
import { Effect } from "effect";
import { z } from "zod";
import { uiDirective, type FenceLanguage } from "../core/reply/reply";
import { asksUser } from "../core/reply/usage";
import { MAX_APP_CHARS } from "./appLint";
import { examplesReport } from "./examples";
import { UI_INDEX } from "./instructions";
import { PREVIEW_CANCELLED, Previews } from "./preview/previews";
import { ThreadBlocks } from "./replies/blocks";
import { StoredUis } from "./replies/stored-uis";
import { SharedSelections } from "./selections";
import type { Services } from "./services";
import { Settings } from "./settings";

const instructions = instructionFiles(import.meta.url);

/** Every tool, for the threads whose replies a person reads. */
export const TOOLS = ["render_ui", "check_ui", "ui_examples", "ui_state", "preview_ui"];

const blockParameters = z.object({
  spec: z.string().min(1).max(MAX_APP_CHARS),
  language: z.enum(["ui", "app"]).optional(),
});
type BlockInput = z.infer<typeof blockParameters>;

export function blockLanguage({ spec, language }: BlockInput): FenceLanguage {
  return language ?? (spec.trimStart().startsWith("<") ? "app" : "ui");
}

const blockOf = (input: BlockInput) => ({ source: input.spec, language: blockLanguage(input) });

const answer = (text: string, isError = false) => ({
  content: [{ type: "text" as const, text }],
  isError,
});

const renderUi = Effect.fnUntraced(function* (threadId: string, input: BlockInput) {
  const block = blockOf(input);
  const { ok, report, warnings } = yield* (yield* ThreadBlocks).check(threadId, block);
  if (!ok) return answer(report, true);
  const id = yield* (yield* StoredUis).save(threadId, block);
  if (id === null) return answer(instructions.read("render-full"), true);
  const line = uiDirective(id, asksUser(block));
  return answer(warnings ? `${line}\n\n${warnings}` : line);
});

export function registerTools(bb: BbPluginApi, { run }: PluginRuntime<Services>): void {
  bb.agents.registerTool({
    name: "ui_state",
    description: instructions.read("tools/ui_state"),
    parameters: z.object({}),
    presentation: { label: { pending: "Reading selections", completed: "Read selections" } },
    execute: (_, { threadId, signal }) =>
      run(
        Effect.flatMap(SharedSelections, ({ read }) => read(threadId)).pipe(
          Effect.map((state) => JSON.stringify(state)),
        ),
        signal,
      ),
  });

  bb.agents.registerTool({
    name: "render_ui",
    description: instructions.read("tools/render_ui"),
    // Agents call it for every ui or app block, so Antigravity lists it
    // directly instead of behind bb's tool search.
    experimental_alwaysListed: true,
    instructions: UI_INDEX,
    parameters: blockParameters,
    presentation: { label: { pending: "Rendering UI", completed: "Rendered UI" }, suppress: true },
    execute: (input, { threadId, signal }) => run(renderUi(threadId, input), signal),
  });

  bb.agents.registerTool({
    name: "check_ui",
    description: instructions.read("tools/check_ui"),
    parameters: blockParameters,
    presentation: { label: { pending: "Checking UI", completed: "Checked UI" }, suppress: true },
    execute: (input, { threadId, signal }) =>
      run(
        Effect.flatMap(ThreadBlocks, ({ check }) => check(threadId, blockOf(input))).pipe(
          Effect.map(({ ok, report }) => answer(report, !ok)),
        ),
        signal,
      ),
  });

  bb.agents.registerTool({
    name: "ui_examples",
    description: instructions.read("tools/ui_examples"),
    parameters: z.object({
      components: z
        .array(z.string().min(1).max(40))
        .min(1)
        .max(6)
        .describe('Component names, e.g. ["Map", "Chart"]'),
    }),
    presentation: {
      label: { pending: "Reading UI examples", completed: "Read UI examples" },
      suppress: true,
    },
    execute: ({ components }, { signal }) =>
      run(
        Effect.flatMap(Settings, ({ webLookupsNow }) =>
          examplesReport(components, webLookupsNow()),
        ).pipe(Effect.map(({ ok, text }) => answer(text, !ok))),
        signal,
      ),
  });

  bb.agents.registerTool({
    name: "preview_ui",
    description: instructions.read("tools/preview_ui"),
    presentation: {
      label: { pending: "Previewing UI", completed: "Previewed UI" },
      suppress: true,
    },
    parameters: blockParameters.extend({
      width: z.number().int().min(240).max(1440).optional(),
      appearance: z.enum(["dark", "light"]).optional(),
    }),
    async execute(input, { threadId, signal }) {
      const preview = Effect.flatMap(Previews, ({ take }) =>
        take({ ...input, threadId, language: blockLanguage(input) }),
      ).pipe(
        Effect.match({
          onFailure: ({ message }) => answer(message.slice(0, 600), true),
          onSuccess: (parts): PluginAgentToolResult => ({ content: [...parts] }),
        }),
      );
      try {
        return await run(preview, signal);
      } catch (cause) {
        if (signal.aborted) return answer(PREVIEW_CANCELLED, true);
        throw cause;
      }
    },
  });
}
