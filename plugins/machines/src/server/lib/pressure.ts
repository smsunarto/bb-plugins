import type { Pressure, Reading } from "../../shared/contract.ts";
import type { HostSample } from "../../shared/host-contract.ts";
import { fill } from "../../shared/format.ts";

const MINUTE = 60_000;
const MB = 1024 * 1024;
/** After a gap nobody knows what happened in between, so nothing from before it counts. */
const GAP_MS = 90_000;

interface Rule {
  reason: Pressure;
  /** True when short, false when well clear of it, null in between: whatever it was, it stays. */
  isShort: (reading: Reading, sample: HostSample) => boolean | null;
  /** How long it must last before it shows, and before it goes away again. */
  showAfterMs: number;
  hideAfterMs: number;
}

const between = (value: number, clear: number, short: number): boolean | null =>
  value >= short ? true : value <= clear ? false : null;

/** The first that holds is the one shown. */
const RULES: readonly Rule[] = [
  {
    reason: "memory",
    isShort: ({ memory }, { memoryCritical }) => {
      if (memoryCritical) return true;
      return memory && between(fill(memory), 0.9, 0.94);
    },
    showAfterMs: MINUTE,
    hideAfterMs: 2 * MINUTE,
  },
  {
    // Only what is read back counts. Moving idle memory out is swap doing its work.
    reason: "swap",
    isShort: (_, { swapInPerSecond }) =>
      swapInPerSecond === null ? null : between(swapInPerSecond, 2 * MB, 8 * MB),
    showAfterMs: 2 * MINUTE,
    hideAfterMs: 2 * MINUTE,
  },
  {
    reason: "cpu",
    isShort: ({ cpu }) => (cpu === null ? null : between(cpu, 0.85, 0.95)),
    showAfterMs: 3 * MINUTE,
    hideAfterMs: MINUTE,
  },
];

const calm = () => RULES.map(() => ({ shown: false, since: null as number | null }));

/**
 * Whether a machine is really short of something. A rule has to hold for
 * minutes, and to be clearly over for as long again, so a build's peak never
 * shows and nothing goes on and off. Each reading must be a new measurement of
 * CPU, memory and swap: one value given twice would count as lasting.
 */
export class PressureWatch {
  private states = calm();
  private at = -Infinity;

  update(reading: Reading, sample: HostSample): Pressure | null {
    if (reading.at - this.at > GAP_MS) this.states = calm();
    this.at = reading.at;
    let found: Pressure | null = null;
    for (const [index, rule] of RULES.entries()) {
      const state = this.states[index]!;
      const isShort = rule.isShort(reading, sample) ?? state.shown;
      if (isShort === state.shown) state.since = null;
      else {
        state.since ??= reading.at;
        const wait = isShort ? rule.showAfterMs : rule.hideAfterMs;
        if (reading.at - state.since >= wait) {
          state.shown = isShort;
          state.since = null;
        }
      }
      if (state.shown) found ??= rule.reason;
    }
    return found;
  }
}
