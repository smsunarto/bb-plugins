import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** A part of the whole, from 0 to 1. */
const share = z.number().min(0).max(1);
const amount = z.object({ used: z.number(), total: z.number() });

const reading = z.object({
  /** On the server's clock, like every other time here. */
  at: z.number(),
  cores: z.number().nullable(),
  /** Of the whole machine: 1 is every core busy. */
  cpu: share.nullable(),
  /** `used` is what programs cannot have, so a cache that would be given up is not in it. */
  memory: amount.nullable(),
  /** The volume with bb's data and checkouts. `total - used` is what this user can still write. */
  disk: amount.nullable(),
  gpu: share.nullable(),
  /** Why `gpu` is null, or whose work it counts when that is not everyone's. */
  gpuNote: z.string().nullable(),
});

/** `HISTORY_STEPS` shares, oldest first. A step without a reading is null. */
const line = z.array(share.nullable());
/** Disk is left out: an hour does not change it. */
const history = z.object({ cpu: line, memory: line, gpu: line });

const load = z.object({
  /** Of the whole machine. */
  cpu: share,
  /** Bytes. */
  memory: z.number(),
  processes: z.number(),
});
/**
 * On Linux this is one thread. On macOS threads in one checkout can't be told
 * apart, so one entry names all it can be. `folder` stands in when even that is a guess.
 * No two folders on a machine have the same name or id.
 */
const threadLoad = load.extend({
  threads: z.array(z.object({ id: z.string(), title: z.string() })),
  folder: z.object({ id: z.string(), name: z.string() }).nullable(),
});
const otherLoad = load.extend({ name: z.string() });

const machine = z.object({
  id: z.string(),
  name: z.string(),
  /** What bb picks the machine's icon by. */
  icon: z.object({
    kind: z.enum(["cloud", "desktop", "laptop", "server"]).nullable(),
    os: z
      .object({
        family: z.enum(["linux", "macos", "other", "windows"]),
        id: z.string().nullable(),
        idLike: z.array(z.string()),
      })
      .nullable(),
  }),
  /** Such as "Omarchy 4.6.1". */
  system: z.string().nullable(),
  online: z.boolean(),
  /** When bb last heard from a machine that is offline now. */
  seenAt: z.number().nullable(),
  reading: reading.nullable(),
  /** Why the newest attempt to read the machine failed. */
  problem: z.string().nullable(),
  /** Set only while the machine has been short for minutes, never for a peak. */
  pressure: z.enum(["memory", "swap", "cpu"]).nullable(),
  /** The rest is left out unless `detail` was asked for. */
  history: history.nullable(),
  top: z
    .object({ at: z.number(), threads: z.array(threadLoad), others: z.array(otherLoad) })
    .nullable(),
  /** Why the newest attempt to read `top` failed, while the machine's own numbers could be read. */
  topProblem: z.string().nullable(),
});

export const machinesContract = defineRpcContract({
  overview: {
    /** `detail` also says that someone is looking, so machines are read more often for a while. */
    input: z.object({ detail: z.boolean() }).strict(),
    output: z.object({ now: z.number(), machines: z.array(machine) }),
  },
  /** Read one machine again now. It answers once that ended, well or not; `overview` has the result. */
  retry: {
    input: z.object({ machineId: z.string() }).strict(),
    output: z.object({ ok: z.boolean() }),
  },
});

export type MachinesContract = typeof machinesContract;
export type Overview = z.output<MachinesContract["overview"]["output"]>;
export type Machine = Overview["machines"][number];
export type Reading = NonNullable<Machine["reading"]>;
export type Pressure = NonNullable<Machine["pressure"]>;
export type ThreadLoad = NonNullable<Machine["top"]>["threads"][number];
export type OtherLoad = NonNullable<Machine["top"]>["others"][number];
