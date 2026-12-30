import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { Held } from "./held.ts";

/** A search through every open file of every process, by far the costliest read here. */
const CLIENTS_EVERY_MS = 120_000;
/** The drivers that count each program's work in `fdinfo` in a way that is known to be right. */
const COUNTED_DRIVERS = new Set(["i915", "xe"]);

interface Client {
  /** Busy time of each engine. */
  engines: Map<string, number>;
  /** What `engines` counts against, for drivers that count cycles rather than time. */
  totals: Map<string, number>;
}
export interface Gpu {
  share: number | null;
  note: string | null;
}

const UNTOLD: Gpu = { share: null, note: "This driver doesn’t tell" };

const NUMBER_LINE = /^drm-(engine|cycles|total-cycles|engine-capacity)-(\S+):\s+(\d+)/gm;

/** One open device of one program, as the kernel's DRM usage statistics describe it. */
export function parseFdinfo(text: string): {
  id: string;
  driver: string;
  client: Client;
  capacity: Map<string, number>;
} | null {
  const id = /^drm-client-id:\s+(\d+)/m.exec(text)?.[1];
  const driver = /^drm-driver:\s+(\S+)/m.exec(text)?.[1];
  if (!id || !driver) return null;
  const device = /^drm-pdev:\s+(\S+)/m.exec(text)?.[1] ?? "";
  const engines = new Map<string, number>();
  const totals = new Map<string, number>();
  const capacity = new Map<string, number>();
  for (const [, kind, rest, value] of text.matchAll(NUMBER_LINE)) {
    if (kind === "total-cycles") totals.set(rest!, Number(value));
    else if (kind === "engine-capacity") capacity.set(rest!, Number(value));
    else if (rest!.startsWith("capacity-")) capacity.set(rest!.slice(9), Number(value));
    else engines.set(rest!, Number(value));
  }
  return { id: `${device}/${id}`, driver, client: { engines, totals }, capacity };
}

/**
 * How busy the graphics chip is, without extra rights: from its driver where
 * that says it, else from what each program had it do. The second way sees the
 * programs of the user bb runs as. That includes the desktop.
 */
export class LinuxGpu {
  private readonly busyFile: string | null = null;
  private readonly hasCard: boolean;
  /** False for a card whose programs can't be counted, so nobody searches for them. */
  private readonly isCounted: boolean;
  private readonly clients = new Held(() => this.findClients());
  private before: { at: number; clients: Map<string, Client> } | null = null;

  private readonly proc: string;

  constructor(proc: string, sys: string) {
    this.proc = proc;
    const cards = list(join(sys, "class/drm")).filter((name) => /^card\d+$/.test(name));
    this.hasCard = cards.length > 0;
    for (const card of cards) {
      const file = join(sys, "class/drm", card, "device/gpu_busy_percent");
      if (read(file) !== null) this.busyFile ??= file;
    }
    this.isCounted = cards.some((card) =>
      COUNTED_DRIVERS.has(linkName(join(sys, "class/drm", card, "device/driver")) ?? ""),
    );
  }

  forget() {
    this.before = null;
  }

  async read(at: number): Promise<Gpu> {
    if (this.busyFile) {
      const percent = Number.parseInt(read(this.busyFile) ?? "", 10);
      if (percent >= 0) return { share: Math.min(1, percent / 100), note: null };
    }
    if (!this.hasCard) return { share: null, note: "None found" };
    if (!this.isCounted) return UNTOLD;
    const now = new Map<string, Client>();
    const capacity = new Map<string, number>();
    for (const file of (await this.clients.get(at, CLIENTS_EVERY_MS)).value) {
      const text = read(file);
      const found = text && parseFdinfo(text);
      if (!found || !COUNTED_DRIVERS.has(found.driver)) continue;
      now.set(found.id, found.client);
      for (const [engine, count] of found.capacity) capacity.set(engine, count);
    }
    if (now.size === 0) return UNTOLD;
    const { before } = this;
    this.before = { at, clients: now };
    if (!before) return { share: null, note: null };
    return {
      share: busiestEngine(before.clients, now, capacity, at - before.at),
      note: "your programs",
    };
  }

  /** Every open graphics device this user can see. */
  private findClients(): string[] {
    const files: string[] = [];
    for (const pid of list(this.proc)) {
      if (!/^\d+$/.test(pid)) continue;
      const folder = join(this.proc, pid, "fd");
      for (const file of list(folder)) {
        try {
          if (readlinkSync(join(folder, file)).startsWith("/dev/dri/"))
            files.push(join(this.proc, pid, "fdinfo", file));
        } catch {
          // Closed since it was listed.
        }
      }
    }
    return files;
  }
}

/** Engines work side by side, so the GPU is as busy as its busiest one. */
export function busiestEngine(
  before: ReadonlyMap<string, Client>,
  now: ReadonlyMap<string, Client>,
  capacity: ReadonlyMap<string, number>,
  windowMs: number,
): number {
  const busy = new Map<string, number>();
  for (const [id, client] of now) {
    const earlier = before.get(id);
    if (!earlier) continue;
    for (const [engine, count] of client.engines) {
      const used = count - (earlier.engines.get(engine) ?? count);
      const total = client.totals.get(engine);
      const whole =
        total === undefined ? windowMs * 1e6 : total - (earlier.totals.get(engine) ?? total);
      if (used <= 0 || whole <= 0) continue;
      busy.set(engine, (busy.get(engine) ?? 0) + used / whole / (capacity.get(engine) ?? 1));
    }
  }
  return Math.min(1, Math.max(0, ...busy.values()));
}

function list(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

function read(file: string): string | null {
  try {
    return readFileSync(file, "latin1");
  } catch {
    return null;
  }
}

/** The name at the end of what a link points to. */
function linkName(link: string): string | null {
  try {
    return basename(readlinkSync(link));
  } catch {
    return null;
  }
}

/** The name of the program behind a process whose own name was cut short or renamed. */
export const programName = (proc: string, pid: number): string | null =>
  linkName(join(proc, String(pid), "exe"))?.replace(/ \(deleted\)$/, "") ?? null;
