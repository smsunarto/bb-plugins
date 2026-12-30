import { statfs } from "node:fs/promises";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import {
  type Folder,
  type HostLoad,
  type HostSample,
  machinesHostContract,
} from "../shared/host-contract.ts";
import { LinuxReader } from "./linux.ts";
import { MacReader } from "./macos.ts";
import { Paced } from "./paced.ts";
import type { SystemReader } from "./reader.ts";

/** Of one core. With what the readers spend on the rest this stays under 0.2%. */
const PROCESSES_SHARE = 0.0008;
const LOOKING_EVERY_MS = 10_000;
const RESTING_EVERY_MS = 60_000;
/** A longer gap can hold a night asleep, so the time in it says nothing about now. */
const LONGEST_WINDOW_MS = 90_000;
/** Without an earlier reading to compare with, one is made this long before. */
const FIRST_WINDOW_MS = 1_000;
const DISK_TIMEOUT_MS = 5_000;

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
  const processes = new Paced(
    () => reader.top(now(), folders),
    PROCESSES_SHARE,
    () => reader.cost(),
  );
  let running: Promise<HostSample> | null = null;

  async function read(looking: boolean, dataDir: string): Promise<HostSample> {
    if (now() - numbersAt > LONGEST_WINDOW_MS) {
      reader.forget();
      await reader.numbers(now());
      // The same goes for the very first look at the processes.
      if (processes.readAt === -Infinity) await reader.top(now(), folders).catch(() => {});
      await sleep(FIRST_WINDOW_MS);
    }
    const every = looking ? LOOKING_EVERY_MS : RESTING_EVERY_MS;
    const system = await reader.numbers(now());
    numbersAt = now();
    // The machine's own numbers matter more than who uses it, so they never wait on that.
    let loads: HostLoad[] | null = null;
    let topProblem: string | null = null;
    try {
      loads = await processes.get(now(), every);
    } catch (cause) {
      topProblem = cause instanceof Error ? cause.message : "unknown reason";
    }
    return {
      cores: reader.cores,
      ...system,
      disk: await orNull(disk(dataDir), DISK_TIMEOUT_MS),
      top: loads && { ageMs: Math.max(0, now() - processes.readAt), loads },
      topProblem,
    };
  }

  /** Two callers at once share one reading: each reading is the change since the one before. */
  return (input: { looking: boolean; folders: readonly Folder[] }, dataDir: string) => {
    folders = input.folders;
    running ??= read(input.looking, dataDir).finally(() => {
      running = null;
    });
    return running;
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
