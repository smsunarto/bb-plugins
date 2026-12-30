import type { Machine, Overview, Pressure, Reading } from "../../shared/contract.ts";
import type { HostSample } from "../../shared/host-contract.ts";
import { History } from "./history.ts";
import { PressureWatch } from "./pressure.ts";

/** What bb says of a machine itself. */
export type MachineInfo = Pick<Machine, "id" | "name" | "icon" | "system" | "online" | "seenAt">;
export type Top = NonNullable<Machine["top"]>;

interface Entry {
  info: MachineInfo;
  reading: Reading | null;
  problem: string | null;
  pressure: Pressure | null;
  top: Top | null;
  topProblem: string | null;
  /** When the newest attempt ended, well or not. */
  triedAt: number;
  history: History;
  watch: PressureWatch;
}

/** Every machine and what is known of it. Only in memory: a restart begins a new hour. */
export class Fleet {
  private readonly entries = new Map<string, Entry>();
  /** False until bb has first said which machines there are. */
  isKnown = false;

  /** The machines there are now, in the order to show them. The numbers of each are kept. */
  setMachines(infos: readonly MachineInfo[]): void {
    this.isKnown = true;
    const before = new Map(this.entries);
    this.entries.clear();
    for (const info of infos) {
      const entry = before.get(info.id) ?? {
        info,
        reading: null,
        problem: null,
        pressure: null,
        top: null,
        topProblem: null,
        triedAt: 0,
        history: new History(),
        watch: new PressureWatch(),
      };
      entry.info = info;
      if (!info.online) {
        entry.problem = null;
        entry.topProblem = null;
        entry.pressure = null;
      }
      this.entries.set(info.id, entry);
    }
  }

  onlineIds(): string[] {
    return [...this.entries.values()].flatMap(({ info }) => (info.online ? [info.id] : []));
  }

  triedAt(id: string): number {
    return this.entries.get(id)?.triedAt ?? 0;
  }

  /** `top` is who uses the machine, or why that is not known. The list from before then stays. */
  succeeded(id: string, sample: HostSample, top: Top | string, at: number): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    const { cores, cpu, memory, disk, gpu, gpuNote } = sample;
    entry.reading = { at, cores, cpu, memory, disk, gpu, gpuNote };
    entry.problem = null;
    entry.triedAt = at;
    entry.topProblem = typeof top === "string" ? top : null;
    if (typeof top !== "string") entry.top = top;
    entry.history.add(entry.reading);
    entry.pressure = entry.watch.update(entry.reading, sample);
  }

  /** The numbers from before stay, and say how old they are. */
  failed(id: string, problem: string, at: number): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.problem = problem;
    entry.triedAt = at;
  }

  overview(now: number, detail: boolean): Overview["machines"] {
    return Array.from(this.entries.values(), ({ info, history, ...entry }) => ({
      id: info.id,
      name: info.name,
      icon: info.icon,
      system: info.system,
      online: info.online,
      seenAt: info.seenAt,
      reading: entry.reading,
      problem: entry.problem,
      pressure: entry.pressure,
      history: detail && entry.reading ? history.lines(now) : null,
      top: detail ? entry.top : null,
      topProblem: detail ? entry.topProblem : null,
    }));
  }
}
