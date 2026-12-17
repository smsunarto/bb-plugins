import { defineRpcContract, type NewThreadRequest } from "@get-bb/plugin-sdk";
import { z } from "zod";

// Only forward composer fields. The host validates the nested spawn arguments.
export const newThreadContract = defineRpcContract({
  presetTargets: {
    input: z.object({}),
    output: z.object({ projects: z.array(z.string()), hosts: z.array(z.string()) }),
  },
  startThread: {
    input: z.object({
      projectId: z.string().min(1),
      providerId: z.string().min(1),
      model: z.string(),
      reasoningLevel: z.string(),
      permissionMode: z.string(),
      serviceTier: z.string().optional(),
      sessionOptions: z.unknown().optional(),
      executionInputSources: z.unknown(),
      environment: z.looseObject({ type: z.string() }),
      input: z.array(z.unknown()),
      sendAt: z.number().optional(),
      pluginSubmission: z.unknown().optional(),
    }) as z.ZodType<NewThreadRequest>,
    output: z.object({ threadId: z.string() }),
  },
});
