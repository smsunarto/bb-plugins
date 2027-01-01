// `bb genui`: try a prompt, read a reply as markdown, and count what replies use.
import { cliCommand, defineCli, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import type { PluginRuntime } from "@bb-plugins/effect-bridge";
import { Effect } from "effect";
import { ThreadBlocks } from "./replies/blocks";
import { UsageCounts } from "./replies/usage";
import { usageText } from "./replies/usage-text";
import type { Services } from "./services";

export function registerCli(bb: BbPluginApi, { run }: PluginRuntime<Services>): void {
  bb.cli.register(
    defineCli({
      name: "genui",
      summary: "Read replies that contain inline UI as plain markdown, and count what they use",
      commands: {
        ask: cliCommand({
          summary:
            "Try a prompt in a subthread of this thread whose agent gets the inline UI instructions",
          description:
            "The subthread is deleted with this thread. Wait for it with `bb thread wait <id>` and read it with `bb genui render <id>` or in BB.",
          options: {
            model: { type: "string", description: "Model ID; omitted, the project's default" },
            provider: {
              type: "string",
              description: "Provider ID; omitted, the project's remembered provider",
            },
            reasoning: {
              type: "string",
              description: "Reasoning level, such as low or high; omitted, the model's default",
            },
            title: { type: "string", description: "Subthread title" },
          },
          positionals: [{ name: "prompt", description: "The message to send", required: true }],
          async run(input, ctx) {
            const parentId = ctx.threadId;
            if (parentId === undefined) {
              throw new PluginCliError("ask runs inside a thread", {
                code: "thread_required",
                hint: "Run it from an agent's shell in BB, where BB_THREAD_ID is set",
              });
            }
            const parent = await bb.sdk.threads.get({ threadId: parentId });
            const thread = await bb.sdk.threads.spawn({
              projectId: parent.projectId,
              environment:
                parent.environmentId === null
                  ? { type: "project-default" }
                  : { type: "reuse", environmentId: parent.environmentId },
              parentThreadId: parentId,
              lifecycleOwnerThreadId: parentId,
              prompt: input.positionals.prompt,
              title: input.options.title,
              providerId: input.options.provider,
              model: input.options.model,
              reasoningLevel: input.options.reasoning,
              pluginMetadata: { audience: "person", trial: true },
            });
            return { exitCode: 0, stdout: `${thread.id}\n` };
          },
        }),
        render: cliCommand({
          summary: "Print a thread's last reply with its ui and app blocks rendered as markdown",
          positionals: [
            {
              name: "thread",
              description: "Thread ID; defaults to the thread running the command",
            },
          ],
          async run(input, ctx) {
            const threadId = input.positionals.thread ?? ctx.threadId;
            if (threadId === undefined) {
              throw new PluginCliError("no thread to render", {
                code: "thread_required",
                hint: "Pass a thread ID: bb genui render thr_…",
              });
            }
            const { output } = await bb.sdk.threads.output({ threadId });
            if (output === null) {
              throw new PluginCliError(`thread ${threadId} has no completed reply yet`, {
                code: "no_output",
              });
            }
            const markdown = await run(
              Effect.flatMap(ThreadBlocks, (blocks) => blocks.markdown(threadId, output)),
            );
            return { exitCode: 0, stdout: `${markdown}\n` };
          },
        }),
        stats: cliCommand({
          summary: "Print how often agents used each UI component in this bb's threads",
          description:
            "Counts new replies first; the first run reads every thread. The Usage page in the Gen-UI Gallery shows the same numbers.",
          options: {
            all: { type: "boolean", description: "Include components no reply used" },
            force: { type: "boolean", description: "Read every thread again" },
            json: { type: "boolean", description: "Print the numbers as JSON, every component" },
          },
          async run({ options }) {
            const { report, error } = await run(
              Effect.flatMap(UsageCounts, ({ count }) => count({ force: options.force === true })),
            );
            if (report === null) {
              throw new PluginCliError(error ?? "nothing was counted", { code: "count_failed" });
            }
            return {
              // Threads it couldn't read are missing from the numbers.
              exitCode: error === null ? 0 : 1,
              ...(error === null ? {} : { stderr: `Incomplete: ${error}\n` }),
              stdout: options.json
                ? `${JSON.stringify(report, null, 2)}\n`
                : usageText(report, options.all === true),
            };
          },
        }),
      },
    }),
  );
}
