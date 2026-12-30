import { HISTORY_STEP_MS, HISTORY_STEPS } from "../../shared/limits.ts";
import { fill } from "../../shared/format.ts";
import type { Machine, Reading } from "../../shared/contract.ts";

type Line = "cpu" | "memory" | "gpu";
const LINES: readonly Line[] = ["cpu", "memory", "gpu"];
/** The longest time one reading speaks for. Past it the time between is unknown. */
const LONGEST_MS = 90_000;

interface Step {
  /** Sums weighted by how much of the step each reading covers. */
  sum: Record<Line, number>;
  weight: Record<Line, number>;
}

const stepOf = (at: number) => Math.floor(at / HISTORY_STEP_MS);
/** The step that the time right before `at` is in, which is what a reading at `at` is about. */
const stepBefore = (at: number) => stepOf(at - 1);
const round = (share: number) => Math.round(share * 1000) / 1000;

/** The last hour of one machine, in memory and in steps, so it never grows past the hour. */
export class History {
  private readonly steps = new Map<number, Step>();
  private readAt = -Infinity;

  /** A reading is the average since the one before, so it counts for all the time between. */
  add(reading: Reading): void {
    const { at } = reading;
    if (at <= this.readAt) return;
    const from = at - this.readAt > LONGEST_MS ? at - 1_000 : this.readAt;
    this.readAt = at;
    const shares: Record<Line, number | null> = {
      cpu: reading.cpu,
      memory: reading.memory && fill(reading.memory),
      gpu: reading.gpu,
    };
    for (let step = stepOf(from); step <= stepBefore(at); step++) {
      const start = Math.max(from, step * HISTORY_STEP_MS);
      const covered = Math.min(at, (step + 1) * HISTORY_STEP_MS) - start;
      let entry = this.steps.get(step);
      if (!entry) {
        entry = { sum: { cpu: 0, memory: 0, gpu: 0 }, weight: { cpu: 0, memory: 0, gpu: 0 } };
        this.steps.set(step, entry);
      }
      for (const line of LINES) {
        const share = shares[line];
        if (share === null) continue;
        entry.sum[line] += share * covered;
        entry.weight[line] += covered;
      }
    }
    for (const step of this.steps.keys())
      if (step <= stepBefore(at) - HISTORY_STEPS) this.steps.delete(step);
  }

  /** The hour up to `now`. It ends at the newest reading while that one still counts as now. */
  lines(now: number): NonNullable<Machine["history"]> {
    const last = now - this.readAt < LONGEST_MS ? stepBefore(this.readAt) : stepBefore(now);
    const line = (name: Line) =>
      Array.from({ length: HISTORY_STEPS }, (_, index) => {
        const step = this.steps.get(last - HISTORY_STEPS + 1 + index);
        const weight = step?.weight[name];
        return weight ? round(step!.sum[name] / weight) : null;
      });
    return { cpu: line("cpu"), memory: line("memory"), gpu: line("gpu") };
  }
}
