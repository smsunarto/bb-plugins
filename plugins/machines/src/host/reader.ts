import type { Folder, HostLoad, HostSample } from "../shared/host-contract.ts";

export type SystemNumbers = Omit<HostSample, "cores" | "disk" | "top" | "topProblem">;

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
  /** Start over, after a time in which nobody looked and the machine may have slept. */
  forget(): void;
  /** What the processes use since the call before, added up by whom they belong to. */
  top(at: number, folders: readonly Folder[]): Promise<HostLoad[]>;
}
