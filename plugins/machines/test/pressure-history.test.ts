import { describe, expect, test } from "vite-plus/test";
import { History } from "../src/server/lib/history.ts";
import type { Reading } from "../src/shared/contract.ts";
import { HISTORY_STEP_MS } from "../src/shared/limits.ts";

const SECOND = 1000;

interface Load {
  cpu?: number | null;
  memory?: number;
  swap?: number | null;
  critical?: boolean;
}
const readingOf = (at: number, { cpu = 0.1, memory = 0.5 }: Load): Reading => ({
  at,
  cores: 8,
  cpu,
  memory: { used: memory * 1000, total: 1000 },
  disk: null,
  gpu: null,
  gpuNote: null,
});

describe("the last hour", () => {
  const T0 = 1_000 * HISTORY_STEP_MS;
  const cpuOf = (history: History, now: number) => history.lines(now).cpu;

  test("a reading counts for the time it covers, so looking often changes nothing", () => {
    const history = new History();
    history.add(readingOf(T0, { cpu: 0 }));
    history.add(readingOf(T0 + 25 * SECOND, { cpu: 0.2 }));
    history.add(readingOf(T0 + 30 * SECOND, { cpu: 0.8 }));
    expect(cpuOf(history, T0 + 30 * SECOND).filter((share) => share !== null)[1]).toBeCloseTo(
      (0.2 * 25 + 0.8 * 5) / 30,
      3,
    );
  });
});
