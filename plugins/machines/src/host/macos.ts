import { execFile } from "node:child_process";
import { cpus } from "node:os";
import { promisify } from "node:util";
import type { Folder, HostLoad } from "../shared/host-contract.ts";
import { agentsOf, Attribution, type Claim, type Proc } from "./attribution.ts";
import { Held } from "./held.ts";
import type { SystemNumbers, SystemReader } from "./reader.ts";

const run = promisify(execFile);
/** Two tools in a row, twice for the first reading, still end before the server stops waiting. */
const TIMEOUT_MS = 3_000;
/** A Mac answers `ps` for a thousand processes with well under this. */
const MAX_OUTPUT = 8 * 1024 * 1024;
/** Decimal points, not commas, whatever the person's language. */
const ENV = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" };

export type Run = (command: string, args: readonly string[]) => Promise<string>;

/** `lsof` ends with 1 when it can't tell about a process it was asked about. That is an answer. */
export const runTool: Run = async (command, args) => {
  try {
    const options = { env: ENV, timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT };
    return (await run(command, args, options)).stdout;
  } catch (cause) {
    const { code, stdout } = cause as { code?: unknown; stdout?: string };
    if (command.endsWith("lsof") && code === 1) return stdout ?? "";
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

/** `ps` columns: user, pid, ppid, pgid, resident KB, CPU time, start (five words), name. */
export const PS_COLUMNS = "uid=,pid=,ppid=,pgid=,rss=,time=,lstart=,comm=";
const PS_LINE =
  /^ *(\d+) +(\d+) +(\d+) +(\d+) +(\d+) +(?:(\d+)-)?([\d:.]+) +(\S+ +\S+ +\d+ +[\d:]+ +\d+) +(.+?) *$/;

/** The processes of one user. */
export function parsePs(output: string, ofUid: number): Proc[] {
  return output.split("\n").flatMap((line) => {
    const match = PS_LINE.exec(line);
    if (!match || Number(match[1]) !== ofUid) return [];
    const [, , pid, ppid, pgid, rss, days, time, start, name] = match;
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
 * itself. A folder below it counts only where the checkout is the thread's own.
 */
export function folderOf(cwd: string, folders: readonly Folder[]): string | null {
  let best: Folder | null = null;
  for (const folder of folders) {
    const isIn = cwd === folder.path || (folder.own && cwd.startsWith(`${folder.path}/`));
    if (isIn && (!best || folder.path.length > best.path.length)) best = folder;
  }
  return best && best.id;
}

/** Its parent has ended, or was launchd from the start. */
const isLeft = (proc: Proc) => proc.ppid === 1;

/**
 * macOS gives these numbers to programs of its own, so each read starts a few
 * small ones. None of them is asked for arguments or for an environment: `ps -c`
 * prints a program's bare name. Only the processes of the user bb runs as count.
 */
export class MacReader implements SystemReader {
  readonly cores = cpus().length;
  private readonly run: Run;
  private readonly selfPid: number;
  private readonly uid: number;
  private readonly gpu = new Held(() =>
    this.run("/usr/sbin/ioreg", ["-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"]).then(parseGpu),
  );
  private cpuBefore: { busy: number; total: number } | null = null;
  private readonly attribution: Attribution;
  private cwds = new Map<string, string | null>();
  private folders: readonly Folder[] = [];

  constructor(run: Run = runTool, selfPid = process.pid, uid = process.getuid!()) {
    this.run = run;
    this.selfPid = selfPid;
    this.uid = uid;
    this.attribution = new Attribution({ selfPid, claim: (proc) => this.claim(proc) });
  }

  async numbers(at: number, everyMs: number): Promise<SystemNumbers> {
    const [memory, gpu] = await Promise.all([
      this.run("/usr/sbin/sysctl", MEMORY_KEYS).catch(() => ""),
      this.gpu.get(at, everyMs).then(
        ({ value }) => value,
        () => ({ gpu: null, gpuNote: "Not readable" }),
      ),
    ]);
    return { cpu: this.cpuShare(), ...parseMemory(memory), ...gpu, swapInPerSecond: null };
  }

  canCompare = (at: number) => this.attribution.canCompare(at);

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
    const procs = parsePs(await this.run("/bin/ps", ["-Aceo", PS_COLUMNS]), this.uid);
    await this.findFolders(procs);
    return this.attribution.update(procs, at, this.cores);
  }

  /** The working folders of bb's agents and of programs left behind, each asked for once. */
  private async findFolders(procs: readonly Proc[]) {
    const agents = [...agentsOf(procs, this.selfPid).values()].flat();
    const cwds = new Map<string, string | null>();
    const unknown = new Map<number, string>();
    for (const proc of [...agents, ...procs.filter(isLeft)]) {
      const key = `${proc.pid}:${proc.start}`;
      const known = this.cwds.get(key);
      if (known === undefined) unknown.set(proc.pid, key);
      else cwds.set(key, known);
    }
    if (unknown.size > 0) {
      const args = ["-a", "-d", "cwd", "-F", "pn", "-w", "-n", "-p", [...unknown.keys()].join()];
      // Without the folders threads can't be named, but the rest still counts.
      const found = await this.run("/usr/sbin/lsof", args).then(parseLsof, () => null);
      if (found) for (const [pid, key] of unknown) cwds.set(key, found.get(pid) ?? null);
    }
    this.cwds = cwds;
  }

  /**
   * bb started its agents, so they are the thread's wherever they are. The person's own
   * programs work in a shared checkout too, so what is left behind counts only in one
   * made for threads. A folder that is no thread's now can become one's, so "none" is
   * never final.
   */
  private claim(proc: Proc): Claim | undefined {
    const cwd = this.cwds.get(`${proc.pid}:${proc.start}`);
    const folders = isLeft(proc) ? this.folders.filter((folder) => folder.own) : this.folders;
    const id = cwd ? folderOf(cwd, folders) : null;
    return id === null ? undefined : `folder:${id}`;
  }
}
