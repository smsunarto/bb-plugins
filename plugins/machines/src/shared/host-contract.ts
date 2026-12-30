import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const share = z.number().min(0).max(1);
const amount = z.object({ used: z.number(), total: z.number() });

const load = z.object({
  /** Of the whole machine, since the scan before. */
  cpu: share,
  memory: z.number(),
  processes: z.number(),
  /**
   * What the processes belong to. On Linux an agent's processes carry their
   * thread's id. On macOS only their folder is known, with how many agents run
   * in it. A name is a process name, never a path, an argument or a variable.
   */
  owner: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("thread"), id: z.string() }),
    z.object({ kind: z.literal("folder"), id: z.string(), agents: z.number() }),
    z.object({ kind: z.literal("other"), name: z.string() }),
  ]),
});

const sample = z.object({
  cores: z.number(),
  cpu: share.nullable(),
  memory: amount.nullable(),
  disk: amount.nullable(),
  gpu: share.nullable(),
  gpuNote: z.string().nullable(),
  /** Read back from swap, which stalls whoever waits for it. Null where the system does not tell. */
  swapInPerSecond: z.number().nullable(),
  /** The system itself calls its memory critical. Null where it has no such word. */
  memoryCritical: z.boolean().nullable(),
  top: z.object({ ageMs: z.number(), loads: z.array(load) }).nullable(),
  /** Why `top` is null. */
  topProblem: z.string().nullable(),
});

export const machinesHostContract = defineRpcContract({
  sample: {
    input: z.object({
      /** Someone has the numbers open, so what costs more may be read more often. */
      looking: z.boolean(),
      /** Where threads work. `own` marks a checkout made for threads, which nobody else uses. */
      folders: z.array(z.object({ id: z.string(), path: z.string(), own: z.boolean() })),
    }),
    output: sample,
    experimental_retryable: true,
  },
});

export type HostSample = z.output<typeof sample>;
export type HostLoad = z.output<typeof load>;
export type Folder = z.output<(typeof machinesHostContract)["sample"]["input"]>["folders"][number];
