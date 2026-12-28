import type { z } from "zod";
import { ruleChangeResultSchema, ruleChangeSchema } from "../../shared/rules.ts";
import type { AgentInstructionsContext } from "../lib/context.ts";

export const changeRuleContract = {
  experimental_description:
    "Save or delete one instruction rule, unless it changed since `previous`",
  input: ruleChangeSchema,
  output: ruleChangeResultSchema,
};

export async function changeRule(
  ctx: AgentInstructionsContext,
  input: z.output<typeof changeRuleContract.input>,
): Promise<z.input<typeof changeRuleContract.output>> {
  return ctx.store.changeRule(input);
}
