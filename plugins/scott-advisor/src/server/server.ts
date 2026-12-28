import { instructionFiles } from "@bb-plugins/instructions";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { advisorContract } from "../shared/contract.ts";
import { loadModels } from "./models.ts";
import { createReviews, errorText, isAdvisor, pauses, type Review } from "./reviews.ts";
import { createSummarizer } from "./summary.ts";

const TOOL = "advisor";

/**
 * How long one tool call waits for advice. bb's machines may drop a call that is silent for five
 * minutes, so a longer review takes several calls.
 */
const WAIT_MS = 4 * 60_000;

export default async function plugin(bb: BbPluginApi) {
  const files = instructionFiles(import.meta.url);
  const models = await loadModels(bb);
  const reviews = createReviews(bb, files, createSummarizer(bb, files));

  const unavailable = (reason: string) => files.read("unavailable", { reason });

  /** The review's result as the agent reads it, or a note to call again when it takes longer. */
  async function wait(review: Review, callerThreadId: string, signal: AbortSignal) {
    const reply = await review.take(WAIT_MS, signal);
    if (reply !== null) return "advice" in reply ? reply.advice : unavailable(reply.failure);
    const advisor = await reviews.view(callerThreadId);
    return files.read(
      advisor?.status.state === "needs-approval" ? "needs-approval" : "still-reviewing",
    );
  }

  bb.agents.registerTool({
    ...files.tool(TOOL),
    name: TOOL,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    presentation: {
      label: { pending: "Consulting the advisor", completed: "Consulted the advisor" },
      icon: { glyph: "scott-advisor/advisor" },
    },
    experimental_alwaysListed: true,
    async execute(_input, { threadId, signal }) {
      const caller = await bb.sdk.threads.get({ threadId });
      const model = models.of(caller.providerId);
      if (model === null || caller.visibility === "hidden")
        return unavailable("this thread has no advisor");
      const review = reviews.request(caller, model);
      try {
        const advisorThreadId = await review.advisor;
        return pauses(caller)
          ? files.read("review-started", { advisorThreadId })
          : await wait(review, threadId, signal);
      } catch (error) {
        bb.log.warn(`no review for ${threadId}: ${errorText(error)}`);
        return unavailable(errorText(error));
      }
    },
  });

  // bb configures a session without saying whether its thread is hidden, so remember which are.
  // The tool refuses the ones from before this load.
  const hidden = new Set<string>();
  bb.events.on("thread.created", ({ thread }) => {
    if (thread.visibility === "hidden") hidden.add(thread.id);
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    hidden.delete(thread.id);
  });
  bb.agents.configure(({ pluginMetadata, thread, provider }) => {
    if (isAdvisor(pluginMetadata))
      return { tools: [], skills: [], instructions: files.read("advisor") };
    const offered = !hidden.has(thread.id) && models.of(provider.id) !== null;
    return { tools: offered ? [TOOL] : [], skills: [] };
  });

  // Two advisors would confuse the agent, so Claude Code's own is off while this one is on.
  bb.providers.experimental_contributeEnv("claude-code", () =>
    models.of("claude-code") === null
      ? []
      : [
          {
            name: "CLAUDE_CODE_DISABLE_ADVISOR_TOOL",
            value: "1",
            reason: "bb's Advisor plugin replaces Claude Code's advisor",
            recordValue: true,
          },
        ],
  );

  bb.rpc.register(advisorContract, {
    advisors: async ({ keys }) =>
      Object.fromEntries(
        await Promise.all(keys.map(async (key) => [key, await reviews.view(key)] as const)),
      ),
    models: () => models.all(),
    setModel: ({ providerId, model }) => models.set(providerId, model),
  });
}
