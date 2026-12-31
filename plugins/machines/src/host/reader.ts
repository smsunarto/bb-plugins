import type { Folder, HostLoad, HostSample } from "../shared/host-contract.ts";

export type SystemNumbers = Omit<HostSample, "cores" | "disk" | "top" | "topProblem">;

/** A longer time between two readings can hold a night asleep, so what it holds says nothing about now. */
export const LONGEST_WINDOW_MS = 90_000;

/** What one operating system can tell. Times are milliseconds on a clock that only goes forward. */
export interface SystemReader {
  readonly cores: number;
  /**
   * The machine as a whole. CPU, memory and swap are measured at every call, since
   * they decide what is a shortage. A GPU that takes a tool is read again only when
   * its last reading is `everyMs` old. `cpu` is the share since the call before, and
   * null on the first.
   */
  numbers(at: number, everyMs: number): Promise<SystemNumbers>;
  /** Compare `numbers` with nothing from before, after a time in which the machine may have slept. */
  forget(): void;
  /** Whether the processes were scanned recently enough for the next `top` to tell their CPU. */
  canCompare(at: number): boolean;
  /** What the processes use since the call before, added up by whom they belong to. */
  top(at: number, folders: readonly Folder[]): Promise<HostLoad[]>;
}
