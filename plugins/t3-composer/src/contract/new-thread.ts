import { defineRpcContract, type NewThreadRequest } from "@get-bb/plugin-sdk";
import * as z from "zod";

const newThreadRequestSchema = z.object({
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
}) as z.ZodType<NewThreadRequest>;

export const fanoutTargetSchema = z.object({
  providerId: z.string().min(1),
  model: z.string().min(1),
  reasoningLevel: z.string(),
});

export type FanoutTargetInput = z.infer<typeof fanoutTargetSchema>;

export const startThreadsResultItemSchema = z.object({
  model: z.string(),
  providerId: z.string(),
  threadId: z.string().optional(),
  error: z.string().optional(),
});

export type StartThreadsResultItem = z.infer<typeof startThreadsResultItemSchema>;

export const startThreadsOutputSchema = z.object({
  results: z.array(startThreadsResultItemSchema),
});

export type StartThreadsResult = z.infer<typeof startThreadsOutputSchema>;

// Only forward composer fields. The host validates the nested spawn arguments.
export const newThreadContract = defineRpcContract({
  startThread: {
    input: newThreadRequestSchema,
    output: z.object({ threadId: z.string() }),
  },
  startThreads: {
    input: z.object({
      request: newThreadRequestSchema,
      targets: z.array(fanoutTargetSchema).min(1),
    }),
    output: startThreadsOutputSchema,
  },
});

export type StartThreadsRequest = {
  request: NewThreadRequest;
  targets: FanoutTargetInput[];
};
