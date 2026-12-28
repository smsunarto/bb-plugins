import { z } from "zod";
import { modelsSchema } from "../../shared/targets.ts";
import type { AgentInstructionsContext } from "../lib/context.ts";

const TIMEOUT_MS = 15_000;

export const modelsContract = {
  experimental_description: "List one agent's models, for a rule's model condition",
  input: z.object({ provider: z.string().min(1) }).strict(),
  output: modelsSchema,
};

export async function models(
  ctx: AgentInstructionsContext,
  { provider }: z.output<typeof modelsContract.input>,
): Promise<z.input<typeof modelsContract.output>> {
  const listed = await ctx.bb.sdk.providers.models({
    providerId: provider,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return {
    models: listed.models.map(({ model, displayName }) => ({ id: model, name: displayName })),
  };
}
