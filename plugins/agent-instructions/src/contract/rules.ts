import { z } from "zod";
import {
  ruleChangeResultSchema,
  ruleChangeSchema,
  rulesSchema,
  rulesStateSchema,
  saveResultSchema,
} from "../core/rules.ts";
import { modelsSchema, targetsSchema } from "../core/targets.ts";

export const ruleContracts = {
  rules: {
    experimental_description: "List the instruction rules in order, with the revision they are at",
    input: z.null(),
    output: rulesStateSchema,
  },
  saveRules: {
    experimental_description:
      "Replace every instruction rule, unless they changed since `revision`",
    input: z.object({ rules: rulesSchema, revision: z.number().int().nonnegative() }),
    output: saveResultSchema,
  },
  changeRule: {
    experimental_description:
      "Save or delete one instruction rule, unless it changed since `previous`",
    input: ruleChangeSchema,
    output: ruleChangeResultSchema,
  },
  targets: {
    experimental_description: "List the hosts, providers, and projects a rule can be scoped to",
    input: z.null(),
    output: targetsSchema,
  },
  models: {
    experimental_description: "List one agent's models, for a rule's model condition",
    input: z.object({ provider: z.string().min(1) }).strict(),
    output: modelsSchema,
  },
};
