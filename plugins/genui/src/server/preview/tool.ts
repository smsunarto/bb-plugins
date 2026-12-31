import { instructionFiles } from "@bb-plugins/instructions";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { appLibrary } from "../browser-bundle";
import { appLibraries } from "../../core/app-block/appLibraries";
import { MAX_APP_CHARS } from "../appLint";
import { previewInBrowser } from "./browser";
import { prepareUi } from "./ui";

const instructions = instructionFiles(import.meta.url);

export const blockParameters = z.object({
  spec: z.string().min(1).max(MAX_APP_CHARS),
  language: z.enum(["ui", "app"]).optional(),
});

export function blockLanguage({ spec, language }: z.infer<typeof blockParameters>) {
  return language ?? (spec.trimStart().startsWith("<") ? "app" : "ui");
}

async function prepareApp(html: string) {
  const libraries = appLibraries(html);
  if (!libraries.ok) throw new Error(libraries.error);
  return {
    kind: "app" as const,
    html,
    scripts: await Promise.all(libraries.names.map(appLibrary)),
  };
}

export function registerPreview(bb: BbPluginApi) {
  let running = 0;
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
    async execute(input, ctx) {
      const fail = (text: string) => ({
        content: [{ type: "text" as const, text }],
        isError: true,
      });
      if (running >= 2) return fail("Two previews are running. Retry after one finishes.");
      running++;
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(25_000)]);
      try {
        signal.throwIfAborted();
        const work = async () => {
          const content =
            blockLanguage(input) === "app"
              ? await prepareApp(input.spec)
              : await prepareUi(bb, ctx.threadId, input.spec, signal);
          signal.throwIfAborted();
          const theme = await bb.sdk.theme.get({ signal }).catch(() => null);
          return previewInBrowser(content, theme?.customCss ?? "", input, signal);
        };
        const content = await Promise.race([
          work(),
          new Promise<never>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
        ]);
        return { content };
      } catch (error) {
        if (signal.aborted) return fail("Preview cancelled or timed out. Try a smaller example.");
        return fail(error instanceof Error ? error.message.slice(0, 600) : "Preview failed.");
      } finally {
        running--;
      }
    },
  });
}
