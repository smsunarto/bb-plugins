import { closeSync, openSync, readdirSync, readSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { Attribution, type Proc } from "./attribution.ts";
import { type Gpu, LinuxGpu, programName } from "./linux-gpu.ts";
import type { SystemReader, SystemNumbers } from "./reader.ts";
import { readThreadId } from "./thread-id.ts";

/** Every Linux build Node runs on reports process times in hundredths of a second. */
const TICK_MS = 10;
/** Below this, what a process shares with others does not matter for the sum. */
const SHARED_MATTERS = 20 * 1024 * 1024;
const FORGET_KERNEL_AFTER = 20;

const buffer = Buffer.allocUnsafe(32 * 1024);
/** The start of a file, read without a new buffer each time. Null when it is gone. */
function head(path: string, length = buffer.length): string | null {
  let file: number;
  try {
    file = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    return buffer.toString("latin1", 0, readSync(file, buffer, 0, length, 0));
  } catch {
    return null;
  } finally {
    closeSync(file);
  }
}

/** Ticks since start: all of them, and those spent working. Waiting for a disk is not work. */
export function parseCpu(stat: string): { busy: number; total: number } | null {
  const line = /^cpu +(.+)$/m.exec(stat)?.[1];
  if (!line) return null;
  // user nice system idle iowait irq softirq steal; guest time is in user already.
  const ticks = line.split(" ").slice(0, 8).map(Number);
  const total = ticks.reduce((sum, count) => sum + count, 0);
  return { busy: total - ticks[3]! - (ticks[4] ?? 0), total };
}

/** `MemAvailable` is what programs can still get, with every cache that would be given up. */
export function parseMemory(meminfo: string): { used: number; total: number } | null {
  const kb = (name: string) => Number(new RegExp(`^${name}: +(\\d+)`, "m").exec(meminfo)?.[1]);
  const total = kb("MemTotal") * 1024;
  const available = kb("MemAvailable") * 1024;
  return total > 0 && available >= 0 ? { total, used: Math.max(0, total - available) } : null;
}

/** `pid (name) state ppid pgrp …`; a name can hold spaces and brackets of its own. */
export function parseStat(stat: string, pageSize: number): Proc | null {
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const rest = stat.slice(close + 2).split(" ");
  return {
    pid: Number(stat.slice(0, open - 1)),
    ppid: Number(rest[1]),
    pgid: Number(rest[2]),
    start: rest[19]!,
    name: stat.slice(open + 1, close),
    ownMs: (Number(rest[11]) + Number(rest[12])) * TICK_MS,
    endedMs: (Number(rest[13]) + Number(rest[14])) * TICK_MS,
    memory: Number(rest[21]) * pageSize,
  };
}

/** Read from the numbers the kernel gives about this very process, as Node does not say it. */
function pageSizeOf(proc: string): number {
  const pages = Number(head(join(proc, "self/statm"), 256)?.split(" ")[1]);
  const size = process.memoryUsage.rss() / pages;
  return [4096, 16384, 65536].reduce((best, next) =>
    Math.abs(next - size) < Math.abs(best - size) ? next : best,
  );
}

/** Everything comes from files under /proc and /sys. No process is started. */
export class LinuxReader implements SystemReader {
  private readonly pageSize: number;
  private readonly gpu: LinuxGpu;
  private readonly attribution: Attribution;
  private kernel = new Set<string>();
  private scans = 0;
  private names = new Map<string, string>();
  private cpuBefore: { busy: number; total: number } | null = null;
  private swapBefore: { at: number; pages: number } | null = null;

  readonly cores = cpus().length;
  private readonly proc: string;

  constructor(proc = "/proc", sys = "/sys", selfPid = process.pid, uid = process.getuid?.()) {
    this.proc = proc;
    this.pageSize = proc === "/proc" ? pageSizeOf(proc) : 4096;
    this.gpu = new LinuxGpu(proc, sys);
    this.attribution = new Attribution({
      selfPid,
      claim: ({ pid }) => {
        const id = readThreadId(join(proc, String(pid), "environ"), uid);
        return id === null ? null : `thread:${id}`;
      },
    });
  }

  async numbers(at: number): Promise<SystemNumbers> {
    const gpu: Gpu = await this.gpu.read(at);
    return {
      cpu: this.cpuShare(),
      memory: parseMemory(head(join(this.proc, "meminfo"), 4096) ?? ""),
      gpu: gpu.share,
      gpuNote: gpu.note,
      swapInPerSecond: this.swapIn(at),
      memoryCritical: null,
    };
  }

  canCompare = (at: number) => this.attribution.canCompare(at);

  forget() {
    this.cpuBefore = null;
    this.swapBefore = null;
    this.gpu.forget();
  }

  private cpuShare(): number | null {
    const now = parseCpu(head(join(this.proc, "stat"), 512) ?? "");
    const before = this.cpuBefore;
    this.cpuBefore = now;
    if (!now || !before || now.total <= before.total) return null;
    return Math.min(1, Math.max(0, (now.busy - before.busy) / (now.total - before.total)));
  }

  private swapIn(at: number): number | null {
    const found = /^pswpin (\d+)/m.exec(head(join(this.proc, "vmstat")) ?? "")?.[1];
    if (found === undefined) return null;
    const now = { at, pages: Number(found) };
    const before = this.swapBefore;
    this.swapBefore = now;
    if (!before || at <= before.at) return null;
    return (Math.max(0, now.pages - before.pages) * this.pageSize * 1000) / (at - before.at);
  }

  async top(at: number) {
    return this.attribution.update(this.scan(), at, this.cores);
  }

  private scan(): Proc[] {
    // The kernel's own threads never become programs, but their numbers are used again.
    if (++this.scans % FORGET_KERNEL_AFTER === 0) this.kernel.clear();
    const found: Proc[] = [];
    const names = new Map<string, string>();
    for (const entry of readdirSync(this.proc)) {
      const first = entry.charCodeAt(0);
      if (first < 49 || first > 57 || this.kernel.has(entry)) continue;
      const proc = parseStat(head(join(this.proc, entry, "stat"), 1024) ?? "", this.pageSize);
      if (!proc) continue;
      if (proc.ppid === 2 || proc.pid === 2) {
        this.kernel.add(entry);
        continue;
      }
      if (proc.memory > SHARED_MATTERS) {
        const pages = head(join(this.proc, entry, "statm"), 256)?.split(" ");
        if (pages) proc.memory = (Number(pages[1]) - Number(pages[2])) * this.pageSize;
      }
      const key = `${entry}:${proc.start}:${proc.name}`;
      const name = this.names.get(key) ?? this.nameOf(proc);
      names.set(key, name);
      proc.name = name;
      found.push(proc);
    }
    this.names = names;
    return found;
  }

  /** The kernel cuts names at 15 letters, and Node and Unity call themselves after their main thread. */
  private nameOf({ pid, name }: Proc): string {
    const isRenamed = /Main ?Thre/.test(name);
    if (name.length < 15 && !isRenamed) return name;
    const program = programName(this.proc, pid);
    return program && (isRenamed || program.startsWith(name)) ? program : name;
  }
}
