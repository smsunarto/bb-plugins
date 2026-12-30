import { statfs } from "node:fs/promises";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { type Folder, type HostSample, machinesHostContract } from "../shared/host-contract.ts";
import { Held } from "./held.ts";
import { LinuxReader } from "./linux.ts";
import { MacReader } from "./macos.ts";
import { LONGEST_WINDOW_MS, type SystemReader } from "./reader.ts";

/**
 * How often the processes, and a GPU that takes a tool, are read. A scan of Dev PC's
 * processes takes 17 ms, so these keep the whole plugin under 0.2% of one core there.
 */
const LOOKING_EVERY_MS = 30_000;
const RESTING_EVERY_MS = 60_000;
/** Without an earlier reading to compare with, one is made this long before. */
const FIRST_WINDOW_MS = 1_000;
const DISK_TIMEOUT_MS = 5_000;

export interface SampleInput {
  looking: boolean;
  fresh: boolean;
  folders: readonly Folder[];
}

export interface MachineDeps {
  reader: SystemReader;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  disk?: (path: string) => Promise<HostSample["disk"]>;
}

/** The volume of a folder as `df` counts it: what this user can't write is not free. */
export async function readDisk(path: string): Promise<HostSample["disk"]> {
  const { bsize, blocks, bfree, bavail } = await statfs(path);
  const used = (blocks - bfree) * bsize;
  return { used, total: used + bavail * bsize };
}

/** Settles with null rather than hold up the rest, as on a network volume that is gone. */
function orNull<T>(work: Promise<T | null>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([work.catch(() => null), late]).finally(() => clearTimeout(timer));
}

/** Reads this machine. Everything it remembers is for telling what changed since the last call. */
export function createMachine(deps: MachineDeps) {
  const { reader } = deps;
  const now = deps.now ?? (() => performance.now());
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const disk = deps.disk ?? readDisk;
  let folders: readonly Folder[] = [];
  let numbersAt = -Infinity;
  const processes = new Held(async () => {
    if (!reader.canCompare(now())) {
      await reader.top(now(), folders);
      await sleep(FIRST_WINDOW_MS);
    }
    return reader.top(now(), folders);
  });
  let running: { fresh: boolean; sample: Promise<HostSample> } | null = null;

  async function numbers(everyMs: number) {
    const isGap = now() - numbersAt > LONGEST_WINDOW_MS;
    if (isGap) {
      reader.forget();
      await reader.numbers(now(), everyMs);
      await sleep(FIRST_WINDOW_MS);
    }
    numbersAt = now();
    // What takes a tool was read a second ago if this starts over, so it is not read twice.
    return reader.numbers(numbersAt, isGap ? RESTING_EVERY_MS : everyMs);
  }

  async function read({ looking, fresh }: SampleInput, dataDir: string): Promise<HostSample> {
    const every = fresh ? 0 : looking ? LOOKING_EVERY_MS : RESTING_EVERY_MS;
    // The machine's own numbers matter more than who uses it, so they never fail with that.
    const [system, top, space] = await Promise.all([
      numbers(every),
      processes.get(now(), every).then(
        ({ at, value: loads }) => ({
          top: { ageMs: Math.max(0, now() - at), loads },
          topProblem: null,
        }),
        (cause) => ({
          top: null,
          topProblem: cause instanceof Error ? cause.message : "unknown reason",
        }),
      ),
      orNull(disk(dataDir), DISK_TIMEOUT_MS),
    ]);
    return { cores: reader.cores || null, ...system, disk: space, ...top };
  }

  /**
   * Two callers at once share one reading: each reading is the change since the one
   * before. A Retry waits for one that began without it and then reads anew, since
   * that one can still hold the failure it was pressed for.
   */
  return async function sample(input: SampleInput, dataDir: string): Promise<HostSample> {
    if (running && input.fresh && !running.fresh) await running.sample.catch(() => {});
    if (!running) {
      folders = input.folders;
      const reading = read(input, dataDir).finally(() => {
        running = null;
      });
      running = { fresh: input.fresh, sample: reading };
    }
    return running.sample;
  };
}

function readerFor(platform: NodeJS.Platform): SystemReader {
  if (platform === "linux") return new LinuxReader();
  if (platform === "darwin") return new MacReader();
  throw new Error("Machines reads Linux and macOS only");
}

let machine: ReturnType<typeof createMachine> | null = null;

export default experimental_defineHostEntry({
  contract: machinesHostContract,
  handlers: {
    sample: (input, context) => {
      machine ??= createMachine({ reader: readerFor(process.platform) });
      return machine(input, context.experimental_paths.dataDir);
    },
  },
});
