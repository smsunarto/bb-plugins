import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const id = z.string().trim().min(1).max(200);

/** What an advisor runs on, as bb's model picker gives it. */
export const advisorModelSchema = z.strictObject({
  providerId: id,
  model: id,
  reasoningLevel: id,
  /** Absent when the provider has no tiers. */
  serviceTier: id.optional(),
});
export type AdvisorModel = z.infer<typeof advisorModelSchema>;

/** Each agent's advisor by the agent's provider ID. An agent without one is left out. */
const modelsSchema = z.record(z.string(), advisorModelSchema);
export type AdvisorModels = z.infer<typeof modelsSchema>;

/** How an advisor's last turn ended. */
export const outcomeSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("approved"), finishedAt: z.number() }),
  /** `summary` is null until it has been written. */
  z.strictObject({
    state: z.literal("advised"),
    finishedAt: z.number(),
    summary: z.string().nullable(),
  }),
  z.strictObject({
    state: z.literal("failed"),
    finishedAt: z.number(),
    reason: z.string(),
    retryAt: z.number().optional(),
  }),
]);
export type Outcome = z.infer<typeof outcomeSchema>;

/** A thread's advisor as its banner shows it. */
const advisorSchema = z.strictObject({
  threadId: id,
  status: z.union([
    z.strictObject({ state: z.enum(["reviewing", "needs-approval"]) }),
    outcomeSchema,
  ]),
});
export type Advisor = z.infer<typeof advisorSchema>;

export const advisorTag = (threadId: string) => `advisor:${threadId}`;
export const MODELS_TAG = "models";

export const advisorContract = defineRpcContract({
  advisors: {
    experimental_description:
      "Each thread's advisor: its thread ID and whether it is reviewing, or how its last review ended. Null for a thread that never used one.",
    input: z.strictObject({ keys: z.array(id).min(1).max(20) }),
    output: z.record(z.string(), advisorSchema.nullable()),
    keyTags: (threadId: string) => [advisorTag(threadId)],
  },
  models: {
    experimental_description:
      "The advisor each agent consults, by the agent's provider ID. An agent without an advisor is left out.",
    input: z.strictObject({}),
    output: modelsSchema,
    tags: () => [MODELS_TAG],
  },
  setModel: {
    experimental_description:
      "Set the advisor of the agent `providerId`, or turn it off with a null `model`. Applies when the agent's session next starts.",
    input: z.strictObject({ providerId: id, model: advisorModelSchema.nullable() }),
    output: modelsSchema,
  },
});
