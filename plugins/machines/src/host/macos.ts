import { execFile } from "node:child_process";
import { cpus } from "node:os";
import { promisify } from "node:util";
import type { Folder, HostLoad } from "../shared/host-contract.ts";
import { Attribution, type Claim, type Proc } from "./attribution.ts";
import { Paced } from "./paced.ts";
import type { SystemNumbers, SystemReader } from "./reader.ts";

/** Of one core, for memory and GPU. They come from tools, so they are read less often than the CPU. */
const TOOLS_SHARE = 0.0005;

const run = promisify(execFile);
const TIMEOUT_MS = 10_000;
/** A Mac answers `ps` for a thousand processes with well under this. */
const MAX_OUTPUT = 8 * 1024 * 1024;
/** Decimal points, not commas, whatever the person's language. */
const ENV = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" };

export type Run = (command: string, args: readonly string[]) => Promise<string>;

/** `lsof` ends with 1 when one of the processes it was asked about is gone, and still answers. */
const runTool: Run = async (command, args) => {
  try {
    const options = { env: ENV, timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT };
    return (await run(command, args, options)).stdout;
  } catch (cause) {
    const { stdout, killed } = cause as { stdout?: string; killed?: boolean };
    if (command.endsWith("lsof") && stdout && !killed) return stdout;
    // The cause holds the whole output, and nobody has a use for that.
    // oxlint-disable-next-line preserve-caught-error
    throw new Error(`${command.split("/").at(-1)} failed`);
  }
};

const PRESSURE_CRITICAL = 4;
const MEMORY_KEYS = [
  "hw.memsize",
  "kern.memorystatus_level",
  "kern.memorystatus_vm_pressure_level",
];

/**
 * `kern.memorystatus_level` is macOS's own count of what programs can still
 * get, in percent: the number `memory_pressure` prints. "Free" memory would
 * leave out every cache macOS gives up on demand.
 */
export function parseMemory(sysctl: string): Pick<SystemNumbers, "memory" | "memoryCritical"> {
  const value = (key: string) => {
    const line = sysctl.split("\n").find((line) => line.startsWith(`${key}: `));
    return line === undefined ? null : Number(line.slice(key.length + 2));
  };
  const [total, available, pressure] = MEMORY_KEYS.map(value);
  return {
    memory:
      total && available != null && available >= 0
        ? { total, used: total * (1 - Math.min(100, available) / 100) }
        : null,
    memoryCritical: pressure == null ? null : pressure >= PRESSURE_CRITICAL,
  };
}

/** What each graphics chip says of itself. Some Intel and AMD drivers use the second name. */
export function parseGpu(ioreg: string): Pick<SystemNumbers, "gpu" | "gpuNote"> {
  const found = [...ioreg.matchAll(/"PerformanceStatistics" = \{([^}]*)\}/g)].flatMap(
    ([, statistics]) => {
      const percent =
        /"Device Utilization %"=(\d+)/.exec(statistics!) ??
        /"GPU Activity\(%\)"=(\d+)/.exec(statistics!);
      return percent ? [Math.min(1, Number(percent[1]) / 100)] : [];
    },
  );
  return found.length > 0
    ? { gpu: Math.max(...found), gpuNote: null }
    : { gpu: null, gpuNote: "This driver doesn’t tell" };
}

/** `ps` columns: pid, ppid, pgid, resident KB, CPU time, start (five words), name. */
export const PS_COLUMNS = "pid=,ppid=,pgid=,rss=,time=,lstart=,comm=";
const PS_LINE =
  /^ *(\d+) +(\d+) +(\d+) +(\d+) +(?:(\d+)-)?([\d:.]+) +(\S+ +\S+ +\d+ +[\d:]+ +\d+) +(.+?) *$/;

export function parsePs(output: string): Proc[] {
  return output.split("\n").flatMap((line) => {
    const match = PS_LINE.exec(line);
    if (!match) return [];
    const [, pid, ppid, pgid, rss, days, time, start, name] = match;
    // "minutes:seconds.hundredths", and hours in front in some versions.
    const seconds = time!.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
    return [
      {
        pid: Number(pid),
        ppid: Number(ppid),
        pgid: Number(pgid),
        start: start!.replace(/ +/g, " "),
        name: name!,
        ownMs: Math.round((seconds + Number(days ?? 0) * 86_400) * 1000),
        endedMs: 0,
        memory: Number(rss) * 1024,
      },
    ];
  });
}

/** `lsof -Fpn`: a line `p<pid>`, then `fcwd` and `n<folder>`. */
export function parseLsof(output: string): Map<number, string> {
  const folders = new Map<number, string>();
  let pid = 0;
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid) folders.set(pid, line.slice(1));
  }
  return folders;
}

/**
 * The thread folder a process works in. An agent starts in its thread's folder
 * itself. A folder below it counts only where the checkout is the thread's own,
 * since in any other the person's own programs work as well.
 */
export function folderOf(cwd: string, folders: readonly Folder[]): string | null {
  let best: Folder | null = null;
  for (const folder of folders) {
    const isIn = cwd === folder.path || (folder.own && cwd.startsWith(`${folder.path}/`));
    if (isIn && (!best || folder.path.length > best.path.length)) best = folder;
  }
  return best && best.id;
}

/**
 * macOS gives these numbers to programs of its own, so each read starts a few
 * small ones. None of them is asked for arguments or for an environment: `ps -c`
 * prints a program's bare name.
 */
export class MacReader implements SystemReader {
  readonly cores = cpus().length;
  private readonly run: Run;
  private readonly selfPid: number;
  private readonly slow = new Paced(
    () => this.memoryAndGpu(),
    TOOLS_SHARE,
    () => this.spentMs,
  );
  private spentMs = 0;
  private cpuBefore: { busy: number; total: number } | null = null;
  private readonly attribution: Attribution;
  private cwds = new Map<string, string | null>();
  private folders: readonly Folder[] = [];

  constructor(run: Run = runTool, selfPid = process.pid) {
    this.run = run;
    this.selfPid = selfPid;
    this.attribution = new Attribution({ selfPid, claim: (proc) => this.claim(proc) });
  }

  /** How long the tools ran. They mostly compute, so it is close to their CPU time, and never below. */
  cost = () => this.spentMs;

  private async tool(command: string, args: readonly string[]): Promise<string> {
    const start = performance.now();
    try {
      return await this.run(command, args);
    } finally {
      this.spentMs += performance.now() - start;
    }
  }

  async numbers(at: number): Promise<SystemNumbers> {
    const slow = await this.slow.get(at, 0);
    return { cpu: this.cpuShare(), ...slow, swapInPerSecond: null };
  }

  private async memoryAndGpu(): Promise<Omit<SystemNumbers, "cpu" | "swapInPerSecond">> {
    const [memory, gpu] = await Promise.all([
      this.tool("/usr/sbin/sysctl", MEMORY_KEYS).then(parseMemory, () => ({
        memory: null,
        memoryCritical: null,
      })),
      this.tool("/usr/sbin/ioreg", ["-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"]).then(
        parseGpu,
        () => ({ gpu: null, gpuNote: "Not readable" }),
      ),
    ]);
    return { ...memory, ...gpu };
  }

  forget() {
    this.cpuBefore = null;
  }

  private cpuShare(): number | null {
    let busy = 0;
    let total = 0;
    for (const { times } of cpus()) {
      const working = times.user + times.nice + times.sys + times.irq;
      busy += working;
      total += working + times.idle;
    }
    const before = this.cpuBefore;
    this.cpuBefore = { busy, total };
    if (!before || total <= before.total) return null;
    return Math.min(1, Math.max(0, (busy - before.busy) / (total - before.total)));
  }

  async top(at: number, folders: readonly Folder[]): Promise<HostLoad[]> {
    this.folders = folders;
    const procs = parsePs(await this.tool("/bin/ps", ["-Aceo", PS_COLUMNS]));
    await this.findFolders(procs);
    return this.attribution.update(procs, at, this.cores);
  }

  /** The working folders of bb's sessions and of programs left behind, each asked for once. */
  private async findFolders(procs: readonly Proc[]) {
    const daemonPid = procs.find((proc) => proc.pid === this.selfPid)?.ppid;
    const cwds = new Map<string, string | null>();
    const unknown = new Map<number, string>();
    for (const proc of procs) {
      if (proc.ppid !== 1 && proc.ppid !== daemonPid) continue;
      const key = `${proc.pid}:${proc.start}`;
      const known = this.cwds.get(key);
      if (known === undefined) unknown.set(proc.pid, key);
      else cwds.set(key, known);
    }
    if (unknown.size > 0) {
      const args = ["-a", "-d", "cwd", "-F", "pn", "-w", "-n", "-p", [...unknown.keys()].join()];
      // Without the folders threads can't be named, but the rest still counts.
      const found = await this.tool("/usr/sbin/lsof", args).then(parseLsof, () => null);
      if (found) for (const [pid, key] of unknown) cwds.set(key, found.get(pid) ?? null);
    }
    this.cwds = cwds;
  }

  /** A folder that is no thread's now can become one's, as when its thread is new. */
  private claim(proc: Proc): Claim | undefined {
    const cwd = this.cwds.get(`${proc.pid}:${proc.start}`);
    const id = cwd ? folderOf(cwd, this.folders) : null;
    return id === null ? undefined : `folder:${id}`;
  }
}
