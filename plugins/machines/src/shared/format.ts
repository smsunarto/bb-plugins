import type { Pressure } from "./contract.ts";

export const percent = (share: number): string => `${Math.round(share * 100)}%`;

/** "850 MB", "3.1 GB", "47 GB". Memory and `df -h` count in 1024s, and so does this. */
export function bytes(count: number): string {
  let value = count / 1024 ** 2;
  let unit = "MB";
  for (const next of ["GB", "TB"]) {
    if (value < 1000) break;
    value /= 1024;
    unit = next;
  }
  return `${value < 10 && unit !== "MB" ? value.toFixed(1) : Math.round(value)} ${unit}`;
}

const MINUTE = 60_000;
/** The largest whole unit: "40s", "12m", "5h", "3d". */
export function duration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (ms < 60 * MINUTE) return `${Math.max(1, Math.floor(ms / MINUTE))}m`;
  if (ms < 48 * 60 * MINUTE) return `${Math.floor(ms / (60 * MINUTE))}h`;
  return `${Math.floor(ms / (24 * 60 * MINUTE))}d`;
}

export const fill = ({ used, total }: { used: number; total: number }): number =>
  total > 0 ? used / total : 0;

export const PRESSURE_TEXT: Record<Pressure, string> = {
  memory: "Memory nearly gone",
  swap: "Swapping",
  cpu: "CPU full for minutes",
};

/** Cloud machines are left out, so there can be some even then. */
export const NO_MACHINES = "No machines of your own are connected to bb.";
