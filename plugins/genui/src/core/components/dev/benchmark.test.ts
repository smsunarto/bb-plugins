import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import {
  bestValues,
  formatRatio,
  readBenchmark,
  unmeasuredCounts,
  verdictOf,
  type AllRunsReport,
  type CompareReport,
  type RunsReport,
} from "./benchmark";
import { parseDataFile } from "../../language/data";
import type { Value } from "../../language/types";

function fixture(name: string): Value {
  const loaded = parseDataFile(
    name,
    readFileSync(new URL(`../../../../gallery/data/${name}`, import.meta.url), "utf8"),
  );
  if (!loaded.ok) throw new Error(loaded.error);
  return loaded.value;
}

function compare(value: Value, unit: string | null = null): CompareReport {
  const read = readBenchmark(value, unit);
  if (!read.ok || read.report.kind !== "compare") throw new Error("not a comparison");
  return read.report;
}

function runs(value: Value, unit: string | null = null): RunsReport {
  const read = readBenchmark(value, unit);
  if (!read.ok || read.report.kind !== "runs") throw new Error("not runs");
  return read.report;
}

describe("before/after rows", () => {
  it("calls a change within the row's spread the same", () => {
    expect(verdictOf(100, 104, "lower", 5)).toBe("same");
    expect(verdictOf(100, 106, "lower", 5)).toBe("worse");
    expect(compare([{ name: "a", before: 10, after: 12, stddev: 3 }]).rows[0].verdict).toBe("same");
  });

  it("handles zero baselines, numeric strings and junk", () => {
    const report = compare([
      "text",
      { name: "new metric", before: 0, after: 3 },
      { name: "strings", before: "10", after: "8" },
      { before: 1, after: 2 },
    ]);
    expect(report.rows.map((row) => [row.name, row.percent, row.verdict])).toEqual([
      ["new metric", null, "worse"],
      ["strings", -20, "better"],
    ]);
    expect(report.ignored).toBe(2);
    expect(report.geomean).toBeNull();
  });
});

describe("hyperfine --export-json", () => {
  it("ranks commands and propagates the ratio's spread like hyperfine", () => {
    const report = runs(fixture("hyperfine-startup.json"));
    expect(report.tool).toBe("hyperfine");
    expect(report.unit).toBe("s");
    const [fastest, second, third] = report.groups[0].runs;
    expect(fastest.name).toBe("bun -e 0");
    expect(fastest.ratio).toBe(1);
    expect(second.name).toBe("python3 -c 0");
    expect(third.name).toBe("node -e 0");
    // hyperfine printed "3.92 ± 0.44 times faster than python3 -c 0" and "4.62 ± 0.73 times faster than node -e 0".
    expect(formatRatio(second.ratio, second.ratioStddev)).toBe("3.92 ± 0.44");
    expect(formatRatio(third.ratio, third.ratioStddev)).toBe("4.62 ± 0.73");
    expect(fastest.times).toHaveLength(15);
    expect(fastest.facts.map((fact) => fact.label)).toEqual([
      "User",
      "System",
      "Peak memory",
      "Runs",
    ]);
    expect(fastest.failed).toBe(false);
  });

  it("marks commands that exited non-zero and names parameter scans", () => {
    const report = runs({
      results: [
        {
          command: "sleep 0.1",
          mean: 0.1,
          stddev: 0.001,
          min: 0.099,
          max: 0.102,
          times: [0.1, 0.099, 0.102],
          exit_codes: [0, 1, 0],
        },
        {
          command: "",
          parameters: { threads: 4 },
          mean: 0.05,
          stddev: null,
          min: 0.05,
          max: 0.05,
          times: [0.05],
        },
      ],
    });
    const [first, second] = report.groups[0].runs;
    expect(first.name).toBe("threads=4");
    expect(second.ratioStddev).toBeNull();
    expect(second.failed).toBe(true);
  });
});

describe("other input", () => {
  it("takes a hand-written list of runs", () => {
    const report = runs(
      [
        { name: "a", mean: 30, stddev: 2 },
        { name: "b", mean: 10, stddev: 1 },
      ],
      "ms",
    );
    expect(report.groups[0].runs.map((run) => [run.name, run.ratio])).toEqual([
      ["b", 1],
      ["a", 3],
    ]);
  });

  it("refuses what it can't read", () => {
    expect(readBenchmark("12 ms", null).ok).toBe(false);
    expect(readBenchmark({ foo: 1 }, null).ok).toBe(false);
    expect(readBenchmark(undefined, null).ok).toBe(false);
  });
});

function allRuns(value: Value, unit: string | null = null): AllRunsReport {
  const read = readBenchmark(value, unit);
  if (!read.ok || read.report.kind !== "all-runs") throw new Error("not all runs");
  return read.report;
}

describe("conditions of before/after rows", () => {
  it("takes a side as {value, context}", () => {
    const row = compare([
      {
        name: "FPS",
        before: { value: 45.464, context: { thermal: "Serious" } },
        after: { mean: 48.849, context: { thermal: "Fair" } },
        better: "higher",
      },
    ]).rows[0];
    expect([row.before, row.after, row.comparable]).toEqual([45.464, 48.849, false]);
  });
});

describe("all runs", () => {
  it("reads a hand-written list: units and directions from the keys, status words kept", () => {
    const report = allRuns(
      [
        {
          name: "a",
          metrics: { fps: 58, p99_ms: 21.4, "load (s)": 10.07, hit_rate_pct: 64.75, draws: 1655 },
          context: { thermal: "Nominal" },
        },
        { run: "b", status: "crashed", metrics: { fps: 90, p99_ms: null }, note: "Jetsam" },
        { status: "timed_out", metrics: {} },
        { name: "d", status: "thermal_refused", metrics: {} },
        { name: "e", status: "PASS", metrics: { fps: { value: 61, unit: "FPS" }, draws: "1500" } },
        "junk",
      ],
      "ms",
    );
    expect(
      report.metrics.map((metric) => [metric.key, metric.label, metric.unit, metric.better]),
    ).toEqual([
      // A metric's own {unit} beats the key's.
      ["fps", "FPS", "FPS", "higher"],
      ["p99_ms", "p99", "ms", "lower"],
      ["load (s)", "load", "s", "lower"],
      ["hit_rate_pct", "hit rate", "%", "higher"],
      // No unit in the key: the component's unit.
      ["draws", "draws", "ms", "lower"],
    ]);
    expect(report.runs.map((run) => [run.name, run.status, run.statusLabel])).toEqual([
      ["a", "ok", null],
      ["b", "failed", "crashed"],
      ["Run 3", "timeout", "timed out"],
      ["d", "other", "thermal refused"],
      ["e", "ok", null],
    ]);
    expect(report.runs[4].values).toEqual({ fps: 61, draws: 1500 });
    expect(report.ignored).toBe(1);
    expect(unmeasuredCounts(report.runs)).toEqual([
      { word: "crashed", status: "failed", count: 1 },
      { word: "timed out", status: "timeout", count: 1 },
      { word: "thermal refused", status: "other", count: 1 },
    ]);
    // A failed run never wins, even with a value.
    expect(bestValues(report.runs, report.metrics)).toEqual({ fps: 61, draws: 1500 });
  });
});
