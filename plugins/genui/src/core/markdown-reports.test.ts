import { describe, expect, it } from "vite-plus/test";
import { galleryData, markdown, specMarkdown } from "./markdown-test-helpers";

describe("toMarkdown: Findings", () => {
  it("lists a hand-written review as file:line severity title, most severe first", () => {
    const source = `Findings([
      {severity: "low", title: "Unused option", file: "src/map.ts", line: 88},
      {severity: "critical", title: "Path read without confinement", file: "src/report.py", line: 48, rule: "path-traversal"},
      {severity: "medium", title: "Loose equality", file: "src/map.ts", line: 72, column: 59, rule: "eqeqeq", url: "https://eslint.org/docs/latest/rules/eqeqeq"},
      {severity: "info", title: "Cache the parsed report"}
    ], "Review")`;
    expect(markdown(source)).toBe(`**Review** — 🔴 1 critical · 🟠 1 medium · 🔵 1 low · ⚪ 1 info

- \`src/report.py:48\` critical: Path read without confinement (\`path-traversal\`)
- \`src/map.ts:72:59\` medium: Loose equality ([eqeqeq](https://eslint.org/docs/latest/rules/eqeqeq))
- \`src/map.ts:88\` low: Unused option
- info: Cache the parsed report`);
  });

  it("says when there is nothing, and cuts long lists", () => {
    expect(markdown(`Findings([], "Types")`)).toBe("**Types** — No findings.");
    const many = Array.from(
      { length: 60 },
      (_, index) => `{severity: "warning", title: "w${index}", file: "a.ts", line: ${index + 1}}`,
    ).join(",");
    const out = markdown(`Findings([${many}])`);
    expect(out).toContain("- `a.ts:50` warning: w49");
    expect(out).not.toContain("w50");
    expect(out.endsWith("_… and 10 more findings_")).toBe(true);
  });

  it("escapes markdown in titles outside code spans", () => {
    expect(
      markdown(`Findings([{severity: "high", title: "Don't use __proto__ in \`a_b\`"}])`),
    ).toContain("high: Don't use \\_\\_proto\\_\\_ in `a_b`");
  });

  it("shows why input is unusable", () => {
    expect(markdown(`Findings(42)`)).toMatch(/^_\(Findings needs/);
  });
});

describe("toMarkdown: Findings reviews", () => {
  it("leads a review with its verdict and status counts, and says where each finding stands", () => {
    const text = markdown(`Findings(Load("data/findings-review.json"))`, {
      "data/findings-review.json": galleryData("findings-review.json"),
    });
    expect(text.split("\n\n").slice(0, 3)).toEqual([
      "**Coil review** — 🔴 2 P1 · 🟠 3 P2",
      "🔴 **Fix required: 1 P1, 1 P2 open · 1 awaiting confirmation**",
      "1 open · 1 deferred to shared shell · 1 fixed, awaiting confirmation · 1 confirmed · 1 rejected",
    ]);
    expect(text).toContain(
      "- P1: Pause drawer secondary text fails contrast in the dark theme (`shared shell`) — _Deferred to shared shell · round 2_",
    );
    expect(text).toContain(
      "- P2: Snake head overlaps the score HUD at the arena's top edge (`layout`) — _Rejected by Coil owner · round 2_",
    );
  });

  it("says a ship verdict still has open findings", () => {
    const text = markdown(
      `Findings({game: "Snake", verdict: "ship", findings: [{severity: "P2", issue: "Focus ring missing", area: "focus"}]})`,
    );
    expect(text).toBe(
      "**Snake review** — 🟠 1 P2\n\n🟠 **Ship: 1 P2 open**\n\n- P2: Focus ring missing (`focus`)",
    );
  });
});

describe("toMarkdown: reports", () => {
  it("renders Tests as one summary line and the failures with their stripped, shortened messages", () => {
    const junit = `<testsuites><testsuite name="api">
<testcase classname="tests.test_api" name="test_list" time="0.004"/>
<testcase classname="tests.test_api" name="test_create" time="0.031"><failure message="assert 201 == 400">E   assert 201 == 400
${Array.from({ length: 14 }, (_, i) => `line ${i}`).join("\n")}
tests/test_api.py:22: AssertionError</failure></testcase>
<testcase classname="tests.test_db" name="test_migrate"><error message="no database"/></testcase>
<testcase classname="tests.test_db" name="test_vacuum"><skipped message="needs postgres"/></testcase>
</testsuite></testsuites>`;
    expect(markdown(`Tests(Load("junit.xml"), "API suite")`, { "junit.xml": junit }))
      .toBe(`**API suite** — 🔴 2 failed · 🟢 1 passed · ⚪ 1 skipped · 35 ms

Failures:
1. **test\\_create** — \`tests/test_api.py:22\`
   \`\`\`
   E   assert 201 == 400
   line 0
   line 1
   line 2
   line 3
   line 4
   line 5
   line 6
   line 7
   line 8
   line 9
   line 10
   …
   \`\`\`
2. **test\\_migrate** (error)
   \`\`\`
   no database
   \`\`\``);
  });

  it("strips ANSI codes, shortens absolute paths, and counts the failures it leaves out", () => {
    const failures = Array.from(
      { length: 22 },
      (_, i) => `{name: "t${i}", status: "failed", file: "/repo/src/a.test.ts", line: ${i + 1}}`,
    );
    const out = markdown(
      `Tests([{name: "x", status: "fail", file: "/repo/core/b.test.ts", message: "\\u001b[31mboom\\u001b[39m"}, ${failures.join(", ")}])`,
    );
    expect(out).toContain("1. **x** — `core/b.test.ts`\n   ```\n   boom\n   ```");
    expect(out).toContain("20. **t18** — `src/a.test.ts:19`");
    expect(out.endsWith("…and 3 more failures")).toBe(true);
    expect(markdown(`Tests([{name: "ok", status: "passed"}])`)).toBe("🟢 1 passed");
    expect(markdown(`Tests([])`)).toBe("No tests ran.");
    expect(markdown(`Tests("nope")`)).toBe(
      "_(Tests needs a list of {name, status}, a vitest/jest JSON report or a JUnit XML report)_",
    );
  });

  it("renders Json as a pretty-printed fence, truncated with a note", () => {
    expect(markdown(`Json({id: 7, tags: ["a"]}, "user")`)).toBe(
      '**user**\n\n```json\n{\n  "id": 7,\n  "tags": [\n    "a"\n  ]\n}\n```',
    );
    const long = markdown(`Json(Load("n.json"))`, {
      "n.json": JSON.stringify(Array.from({ length: 100 }, (_, i) => i + 1)),
    });
    expect(long).toContain("```json\n[\n  1,\n  2,");
    expect(long).toContain("  59,\n…\n```");
    expect(long.endsWith("_(first 60 of 102 lines)_")).toBe(true);
  });
});

describe("toMarkdown: Benchmark", () => {
  it("is a table of before, after and the change with its verdict", () => {
    expect(
      specMarkdown(`Benchmark([
        {name: "Cold start", before: 412, after: 298, unit: "ms"},
        {name: "Throughput", before: 1840, after: 2310, unit: "req/s", better: "higher"},
        {name: "Peak memory", before: 212, after: 213, unit: "MB"}
      ])`),
    ).toBe(
      [
        "**Benchmark** · 2 better · 1 within noise · 16.7% better overall (geometric mean)",
        "",
        "|  | Before | After | Change |",
        "| --- | --- | --- | --- |",
        "| Cold start | 412 ms | 298 ms | 🟢 −27.7% (−114 ms) |",
        "| Throughput (higher is better) | 1,840 req/s | 2,310 req/s | 🟢 +25.5% (+470 req/s) |",
        "| Peak memory | 212 MB | 213 MB | ⚪ +0.5% (+1 MB) |",
      ].join("\n"),
    );
  });

  it("ranks hyperfine commands with hyperfine's ratios", () => {
    expect(
      specMarkdown('Benchmark(Load("data/hyperfine-startup.json"))', "hyperfine-startup.json"),
    ).toBe(
      [
        "**Benchmark** · `bun -e 0` is fastest: 3.92 ± 0.44 × faster than `python3 -c 0`, 4.62 ± 0.73 × faster than `node -e 0`",
        "",
        "1. `bun -e 0` — 7.8 ms ± 0.75 ms (7.05 ms … 10.3 ms) · fastest",
        "2. `python3 -c 0` — 30.5 ms ± 1.8 ms (28.4 ms … 34.7 ms) · 3.92 ± 0.44 × slower",
        "3. `node -e 0` — 36 ms ± 4.6 ms (31.2 ms … 48.3 ms) · 4.62 ± 0.73 × slower",
      ].join("\n"),
    );
  });

  it("gives each vitest bench group its own ranking", () => {
    const text = specMarkdown('Benchmark(Load("data/vitest-bench.json"))', "vitest-bench.json");
    expect(text).toContain(
      "**compile a spec** · `compileStreaming` is fastest: 1.07 ± 0.01 × faster than `compile`",
    );
    expect(text).toContain(
      "2. `compile` — 27.7 µs ± 43 µs (23.6 µs … 5.58 ms) · 1.07 ± 0.01 × slower",
    );
    expect(text).toContain(
      "**parse a data file** · `HAR as JSON` is fastest: 3.60 ± 0.01 × faster than `500-row CSV`",
    );
    expect(text).toContain("2. `500-row CSV` — 209 µs");
  });

  it("says what it needs for unusable input", () => {
    expect(specMarkdown('Benchmark("fast")')).toBe(
      "_(Benchmark needs [{name, before, after}], hyperfine --export-json or vitest bench --outputJson output)_",
    );
  });
});

describe("toMarkdown: Waterfall", () => {
  it("lists nested spans with their times and marks the critical path", () => {
    expect(
      specMarkdown(`Waterfall([
        {name: "GET /checkout", start: 0, duration: 420},
        {name: "auth", start: 5, duration: 30, depth: 1},
        {name: "render", start: 40, duration: 370, depth: 1, detail: "SSR"}
      ])`),
    ).toBe(
      [
        "**Waterfall** · 3 spans · 420 ms · critical path 400 ms (◆)",
        "",
        "- `GET /checkout` · 0 ms → 420 ms (420 ms) ◆",
        "  - `auth` · 5 ms → 35 ms (30 ms) ◆",
        "  - `render` · 40 ms → 410 ms (370 ms) · SSR ◆",
      ].join("\n"),
    );
  });

  it("shows a HAR's requests with status, size and the failure", () => {
    const text = specMarkdown('Waterfall(Load("data/python-org.har"))', "python-org.har");
    expect(text.split("\n")[0]).toMatch(
      /^\*\*Waterfall\*\* · 29 requests · \d+ ms · 1 failed · critical path \d+ ms \(◆\) · DOMContentLoaded \d+ ms · Load \d+ ms$/,
    );
    expect(text).toContain(
      "\n- `www.python.org/` 200 · 2 ms → 226 ms (224 ms) · 11.8 KB\n- `jquery-ui.min.js (ajax.googleapis.com)` 200 ·",
    );
    expect(text).toContain(
      "- 🔴 `script.file-downloads.outbound-links.js (analytics.python.org)` net::ERR_BLOCKED_BY_CLIENT.Inspector ·",
    );
  });

  it("nests a trace's events under their thread", () => {
    const text = specMarkdown(
      'Waterfall(Load("data/python-org-trace.json"))',
      "python-org-trace.json",
    );
    expect(text).toMatch(/^\*\*Waterfall\*\* · 29 events · 23 ms · /);
    expect(text).toContain("\n- `CrRendererMain` · 0 ms → 23 ms (23 ms) · 27 events ◆");
    expect(text).toContain(
      "\n  - `ParseHTML` · 3.94 ms → 7.05 ms (3.1 ms) · https://www.python.org/ ◆",
    );
    expect(text).toContain("\n- `ThreadPoolForegroundWorker #2` · ");
  });
});

describe("toMarkdown: Benchmark conditions", () => {
  it("says a row is not comparable instead of judging it, with what differs", () => {
    expect(
      specMarkdown(`Benchmark([
        {name: "Presented FPS", before: 112.583, after: 114.88, unit: "fps", better: "higher", context: {device: "iPhone", thermal: "Nominal"}},
        {name: "Delivered FPS", before: 45.464, after: 48.849, unit: "fps", better: "higher", varies: "archive", context: {device: "iPhone"}, contextBefore: {archive: "off", thermal: "Serious"}, contextAfter: {archive: "on", thermal: "Fair"}},
        {name: "Render FPS", before: [58.19, 58.04], after: [70.13, 67.9], unit: "fps", better: "higher", contextBefore: {device: "iPhone", display: "60 Hz"}, contextAfter: {device: "iPhone"}}
      ])`),
    ).toBe(
      [
        "**Benchmark** · 2 faster · 1 not comparable (conditions differ) · 9.2% faster overall (geometric mean)",
        "Same conditions for every row: device iPhone",
        [
          "|  | Before | After | Change | Conditions |",
          "| --- | --- | --- | --- | --- |",
          "| Presented FPS (higher is better) | 113 fps | 115 fps | 🟢 +2.0% (+2.3 fps) | thermal Nominal |",
          "| Delivered FPS (higher is better) | 45.5 fps | 48.8 fps | ⚠️ not comparable · measured +7.4% (+3.38 fps) | thermal differs: Serious before, Fair after · archive off → on (varied on purpose) |",
          "| Render FPS (higher is better) | 58.1 fps (mean of 2) | 69 fps (mean of 2) | 🟢 +18.8% (+10.9 fps) | display 60 Hz (before only) |",
        ].join("\n"),
      ].join("\n\n"),
    );
  });
});

describe("toMarkdown: Benchmark all runs", () => {
  it("is a table per group with the best per metric starred and failed runs kept", () => {
    const text = specMarkdown('Benchmark(Load("data/device-runs.json"))', "device-runs.json");
    const parts = text.split("\n\n");
    expect(parts[0]).toBe(
      "**Benchmark** · 20 runs · 19 measured · 1 failed · conditions differ: workload, FPS measure, display, thermal",
    );
    expect(parts[1]).toBe("Same conditions for every run: device iPhone");
    expect(parts[2]).toBe("**workload: Rust replay** · 2 runs");
    expect(parts[3]).toBe(
      [
        "| Run | FPS ↑ | p95 frame time ↓ | p99 frame interval ↓ | Peak footprint ↓ | Note |",
        "| --- | --- | --- | --- | --- | --- |",
        "| Before memory work | 24 fps | 51.83 ms | — | — |  |",
        "| Probe-free Release build | **59.8 fps** ★ | **17.44 ms** ★ | — | — | Same replay ticks as the run before |",
      ].join("\n"),
    );
    expect(text).toContain(
      "| Relaunch after the live match | failed | failed | failed | failed | Stopped during GPU warm-up; no crash or Jetsam report found |",
    );
    expect(text).toContain(
      "| Binary archive off | 45.46 fps | — | 41.67 ms | **3.778 GB** ★ | thermal Serious | Stable 120 Hz gate failed |",
    );
    expect(parts.at(-1)).toBe(
      "↑ higher is better · ↓ lower is better · ★ best of the measured runs per workload, among runs whose conditions differ",
    );
  });

  it("is one table without a grouping, with the status words the runs gave", () => {
    expect(
      specMarkdown(`Benchmark([
        {name: "Archive off", metrics: {fps: 45.464, p99_ms: 41.675}, context: {thermal: "Serious"}},
        {name: "Archive on", metrics: {fps: 48.849, p99_ms: 41.675}, context: {thermal: "Serious"}},
        {name: "Relaunch", status: "crashed", metrics: {}, context: {thermal: "Serious"}}
      ])`),
    ).toBe(
      [
        "**Benchmark** · 3 runs · 2 measured · 1 crashed",
        "Same conditions for every run: thermal Serious",
        [
          "| Run | FPS ↑ | p99 ↓ |",
          "| --- | --- | --- |",
          "| Archive off | 45.46 fps | 41.67 ms |",
          "| Archive on | **48.85 fps** ★ | 41.67 ms |",
          "| Relaunch | crashed | crashed |",
        ].join("\n"),
        "↑ higher is better · ↓ lower is better · ★ best of the measured runs",
      ].join("\n\n"),
    );
  });

  it("says so when there are no runs", () => {
    expect(specMarkdown("Benchmark({runs: []})")).toBe("**Benchmark** · no runs");
  });
});
