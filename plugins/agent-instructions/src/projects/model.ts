import { z } from "zod";
import { sourceSchema } from "../documents/model.ts";

/** What CLAUDE.md says that AGENTS.md does not, and the agent thread merging them. */
export const mergeStateSchema = z.object({
  /** Lines only CLAUDE.md has; 0 when it is missing, imports AGENTS.md, or repeats it. */
  lines: z.number(),
  thread: z.object({ id: z.string(), state: z.enum(["running", "stopped"]) }).nullable(),
});
export type MergeState = z.infer<typeof mergeStateSchema>;

export const projectContracts = {
  mergeState: { input: sourceSchema, output: mergeStateSchema },
  startMerge: { input: sourceSchema, output: z.object({ threadId: z.string() }) },
};
