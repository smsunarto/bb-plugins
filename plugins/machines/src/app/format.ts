import type { Machine } from "../shared/contract.ts";
import { duration, fill, percent } from "../shared/format.ts";

/** Numbers older than this are marked with their age. Machines are read every 30 seconds. */
const OLD_AFTER_MS = 90_000;

/** How old a machine's numbers are, once that matters. */
export function staleness(machine: Machine, now: number): string | null {
  if (!machine.reading) return null;
  const age = now - machine.reading.at;
  return !machine.online || age > OLD_AFTER_MS ? duration(age) : null;
}

/** How full a machine is, by whichever of CPU and memory is fuller. */
function busyness({ reading, pressure }: Machine): number {
  if (!reading) return -1;
  const fullest = Math.max(reading.cpu ?? 0, reading.memory ? fill(reading.memory) : 0);
  return fullest + (pressure ? 1 : 0);
}

/** The machine the footer shows: one that is short comes first. Null when none has numbers. */
export function busiest(machines: readonly Machine[]): Machine | null {
  let found: Machine | null = null;
  for (const machine of machines) {
    if (!machine.online || !machine.reading) continue;
    if (!found || busyness(machine) > busyness(found)) found = machine;
  }
  return found;
}

/** "Personal Mac: CPU 14%, memory 94%", with the age of numbers that are old. */
export function inWords(machine: Machine, now: number): string | null {
  const { name, reading } = machine;
  if (!reading) return null;
  const old = staleness(machine, now);
  const parts = [
    reading.cpu !== null && `CPU ${percent(reading.cpu)}`,
    reading.memory && `memory ${percent(fill(reading.memory))}`,
  ].filter(Boolean);
  if (parts.length === 0) return null;
  return `${name}: ${parts.join(", ")}${old ? `, ${old} ago` : ""}`;
}
