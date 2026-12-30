import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/**
 * A machine's answer is not trusted: a value out of bounds is dropped here, as if
 * the machine did not tell, and the rest of the answer still counts.
 */
const orNull = <Type extends z.ZodType>(type: Type) => type.nullable().catch(null);

const share = z.number().min(0).max(1);
const byteCount = z.number().min(0).max(Number.MAX_SAFE_INTEGER);
const amount = z
  .object({ used: byteCount, total: byteCount.positive() })
  .refine(({ used, total }) => used <= total);
const count = z.number().int().min(0);

const MAX_TEXT = 200;
const MAX_ID = 100;
const MAX_LOADS = 60;
/** Control characters, and those that turn the direction of text, can fake what a terminal shows. */
const UNPRINTABLE = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu;
export const printable = (text: string): string => text.replace(UNPRINTABLE, " ").trim();
/** Text for one line, whoever wrote it. */
export const plain = (text: string): string => printable(text).slice(0, MAX_TEXT);
const text = z.string().transform(plain);
const id = z.string().min(1).max(MAX_ID);

const load = z.object({
  /** Of the whole machine, since the scan before. */
  cpu: share,
  memory: byteCount,
  processes: count,
  /**
   * What the processes belong to. On Linux an agent's processes carry their
   * thread's id. On macOS only their folder is known, with how many agents run
   * in it. A name is a process name, never a path, an argument or a variable.
   */
  owner: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("thread"), id }),
    z.object({ kind: z.literal("folder"), id, agents: count }),
    z.object({ kind: z.literal("other"), name: text }),
  ]),
});
const loads = z
  .array(orNull(load))
  .transform((all) => all.filter((one) => one !== null).slice(0, MAX_LOADS));

const sample = z.object({
  cores: orNull(z.number().int().positive().max(10_000)),
  cpu: orNull(share),
  memory: orNull(amount),
  disk: orNull(amount),
  gpu: orNull(share),
  gpuNote: orNull(text),
  /** Read back from swap, which stalls whoever waits for it. Null where the system does not tell. */
  swapInPerSecond: orNull(z.number().min(0)),
  /** The system itself calls its memory critical. Null where it has no such word. */
  memoryCritical: orNull(z.boolean()),
  top: orNull(z.object({ ageMs: z.number().min(0).max(3_600_000), loads })),
  /** Why `top` is null. */
  topProblem: orNull(text),
});

export const machinesHostContract = defineRpcContract({
  sample: {
    input: z.object({
      /** Someone has the numbers open, so what costs more may be read more often. */
      looking: z.boolean(),
      /** Someone asked again after a failure, so nothing is taken from an earlier reading. */
      fresh: z.boolean(),
      /**
       * Where threads work, for a system that can't tell threads by their id. `own`
       * marks a checkout made for threads, which nobody else uses.
       */
      folders: z.array(z.object({ id: z.string(), path: z.string(), own: z.boolean() })),
    }),
    output: sample,
    experimental_retryable: true,
  },
});

export type HostSample = z.output<typeof sample>;
export type HostLoad = z.output<typeof load>;
export type Folder = z.output<(typeof machinesHostContract)["sample"]["input"]>["folders"][number];
