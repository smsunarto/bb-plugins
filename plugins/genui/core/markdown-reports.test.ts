import { describe, expect, it } from "vitest";
import { gallery, galleryData, markdown, specMarkdown } from "./markdown-test-helpers";

describe("toMarkdown: StackTrace", () => {
  it("lists each error with its frames, the first app frame marked and library runs folded", () => {
    expect(markdown(`StackTrace(Load("t.txt"), "Pricing")`, { "t.txt": gallery("data/traces/node-cause.txt") })).toBe(`**Pricing**

**Error**: Couldn't price cart c_42

\`\`\`
→ priceCart (data/traces/shop/cart.mjs:15:11)
  data/traces/shop/cart.mjs:19:13
  async asyncRunEntryPointWithESMLoader (node:internal/modules/run_main:101:5)
  … 2 more as in the cause
\`\`\`

Caused by: **TypeError**: Cannot read properties of undefined (reading 'toEur')

\`\`\`
→ lineTotal (data/traces/shop/pricing.mjs:10:46)
  data/traces/shop/cart.mjs:13:37
  Array.map (<anonymous>)
  priceCart (data/traces/shop/cart.mjs:13:23)
  data/traces/shop/cart.mjs:19:13
  … 3 library frames
\`\`\``);
  });

  it("puts Python's raised exception first and names how each one is chained", () => {
    expect(markdown(`StackTrace(Load("t.txt"))`, { "t.txt": gallery("data/traces/python-chain.txt") })).toBe(`**FileNotFoundError**: [Errno 2] No such file or directory: 'deploy.defaults.json'

\`\`\`
→ read_settings (data/traces/py/settings.py:10)
  main (data/traces/py/deploy.py:12)
  <module> (data/traces/py/deploy.py:17)
\`\`\`

While handling: **settings.SettingsError**: data/traces/py/deploy.json is not valid JSON

\`\`\`
→ read_settings (data/traces/py/settings.py:15)
  main (data/traces/py/deploy.py:10)
\`\`\`

Caused by: **json.decoder.JSONDecodeError**: Expecting property name enclosed in double quotes: line 4 column 3 (char 45)

\`\`\`
  … 3 library frames
→ read_settings (data/traces/py/settings.py:13)
\`\`\``);
  });

  it("numbers an AggregateError's errors and keeps their printed properties", () => {
    expect(markdown(`StackTrace(Load("t.txt"))`, { "t.txt": gallery("data/traces/node-aggregate.txt") })).toBe(`**AggregateError**: All promises were rejected

Error 1 of 2: **TypeError**: fetch failed

Caused by: **Error**: connect ECONNREFUSED 127.0.0.1:4319  
errno -61 · code ECONNREFUSED · syscall connect · address 127.0.0.1 · port 4319

\`\`\`
  TCPConnectWrap.afterConnect [as oncomplete] (node:net:2021:16)
\`\`\`

Error 2 of 2: **TypeError**: fetch failed

Caused by: **Error**: connect ECONNREFUSED 127.0.0.1:4320  
errno -61 · code ECONNREFUSED · syscall connect · address 127.0.0.1 · port 4320

\`\`\`
  TCPConnectWrap.afterConnect [as oncomplete] (node:net:2021:16)
\`\`\``);
  });

  it("reads {name, message, stack} and says when the input is no trace", () => {
    expect(markdown(`StackTrace({name: "TypeError", message: "x is undefined", stack: "render@http://localhost:5173/src/app.js:3:9"})`)).toBe(
      "**TypeError**: x is undefined\n\n```\n→ render (src/app.js:3:9)\n```",
    );
    expect(markdown(`StackTrace(3)`)).toBe("_(StackTrace needs an error's text with its stack, or {name, message, stack})_");
  });
});

describe("toMarkdown: Logs", () => {
  it("shows the command, exit code and counts, the tail, and the first error when it is earlier", () => {
    const text = markdown(`Logs(Load("run.log"), "npx vitest run", 1)`, { "run.log": gallery("data/logs/vitest-run.log") });
    const [head, earlier, ...rest] = text.split("\n\n");
    expect(head).toBe("`$ npx vitest run` · 🔴 exit 1 · 87 lines · 3 errors");
    expect(earlier).toBe("_… 57 earlier lines_");
    expect(rest.join("\n\n")).toContain("```text\n+   \"Coverage\",");
    expect(rest.join("\n\n")).toContain("      Tests  1 failed | 460 passed (461)");
    expect(text.endsWith("First error, line 16: `     × has an example for every component 15ms`")).toBe(true);
    // No ANSI codes reach the text.
    expect(text).not.toContain("\u001b");
  });

  it("formats JSON records with their shared fields once and folds repeats", () => {
    const text = markdown(`Logs(Load("worker.jsonl"), "node worker.mjs")`, { "worker.jsonl": gallery("data/logs/thumbnailer.jsonl") });
    expect(text.split("\n\n")[0]).toBe(
      "`$ node worker.mjs` · 20 lines · 1 fatal · 1 error · 6 warnings · pid 23437 · hostname build-07 · service thumbnailer · times UTC",
    );
    expect(text).toContain("00:15:31.894 queue empty, polling again in 2s  queue=thumbnails waiting=0  (× 6)\n00:15:31.917 shutting down  signal=SIGTERM");
    expect(text).toContain("Error: unsupported image format: uploads/2026/10/IMG_2291.heic\n    at resize (file:///srv/thumbnailer/worker.mjs:7:41)");
  });

  it("reads lines, a command with backticks, and empty output", () => {
    expect(markdown('Logs(["[info] up", "[info] up", "[error] down"], "echo `date`", 0)')).toBe(
      "`` $ echo `date` `` · 🟢 exit 0 · 3 lines · 1 error\n\n```text\n[info] up  (× 2)\n[error] down\n```",
    );
    expect(markdown('Logs("")')).toBe("**Output** · 0 lines\n\n_No output._");
    expect(markdown("Logs(12)")).toBe("_(Logs needs text, a list of lines, or a list of JSON log records)_");
  });
});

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

  it("reads tsc output with the tool's words and keeps code spans in messages", () => {
    const out = markdown(`Findings(Load("tsc.txt"))`, { "tsc.txt": galleryData("tsc.txt") });
    expect(out.split("\n\n")[0]).toBe("**3 findings** — 🔴 3 errors — tsc");
    expect(out).toContain("- `data/src/json-logic.ts:49:52` error: Type 'number' is not assignable to type 'string'. (`TS2322`)");
    const ruff = markdown(`Findings(Load("ruff.json"))`, { "ruff.json": galleryData("ruff.json") });
    expect(ruff).toContain("error: `os` imported but unused ([F401](https://docs.astral.sh/ruff/rules/unused-import))");
  });

  it("says when there is nothing, and cuts long lists", () => {
    expect(markdown(`Findings(Load("tsc.txt"), "Types")`, { "tsc.txt": "" })).toBe("**Types** — No findings. — tsc");
    const many = Array.from({ length: 60 }, (_, index) => `{severity: "warning", title: "w${index}", file: "a.ts", line: ${index + 1}}`).join(",");
    const out = markdown(`Findings([${many}])`);
    expect(out).toContain("- `a.ts:50` warning: w49");
    expect(out).not.toContain("w50");
    expect(out.endsWith("_… and 10 more findings_")).toBe(true);
  });

  it("escapes markdown in titles outside code spans", () => {
    expect(markdown(`Findings([{severity: "high", title: "Don't use __proto__ in \`a_b\`"}])`)).toContain("high: Don't use \\_\\_proto\\_\\_ in `a_b`");
  });

  it("shows why input is unusable", () => {
    expect(markdown(`Findings(42)`)).toMatch(/^_\(Findings needs/);
  });
});

describe("toMarkdown: Coverage", () => {
  it("renders lcov as the total with its tone and the files with uncovered ranges, most first", () => {
    expect(markdown(`Coverage(Load("lcov.info"))`, { "lcov.info": galleryData("lcov.info") })).toBe(`**Coverage** — 🔴 **38.3%** of lines (41 of 107) · branches 21.5% · functions 54.5%

| File | Lines | Uncovered lines |
| --- | --- | --- |
| \`data/src/json-logic.ts\` | 20.7% | 46: 24–28, 44–52, 59–155 |
| \`data/src/mapMath.ts\` | 59.2% | 20: 66–74, 89–103 |`);
  });

  it("renders a Go profile in statements and a coverage summary with its absolute paths shortened", () => {
    const go = markdown(`Coverage(Load("coverage.out"))`, { "coverage.out": galleryData("coverage.out") });
    expect(go.split("\n")[0]).toBe("**Coverage** — 🟠 **74.2%** of statements (23 of 31)");
    expect(go).toContain("| `data/src/semver/bump.go` | 74.2% | 8: 28–29, 44–45, 54, 66–72 |");
    const summary = markdown(`Coverage(Load("coverage-summary.json"))`, { "coverage-summary.json": galleryData("coverage-summary.json") });
    expect(summary.split("\n")[0]).toBe("**Coverage** — 🟢 **93.2%** of lines (2,474 of 2,654) · statements 90.7% · branches 84.4% · functions 95.7%");
    expect(summary).toContain("| `core/markdown.ts` |");
    expect(summary).toMatch(/_\d+ more files fully covered_$/);
  });

  it("shows why input is unusable", () => {
    expect(markdown(`Coverage("hello")`)).toMatch(/^_\(Coverage needs/);
  });
});

describe("toMarkdown: Findings reviews", () => {
  it("leads a review with its verdict and status counts, and says where each finding stands", () => {
    const text = markdown(`Findings(Load("data/findings-review.json"))`, { "data/findings-review.json": galleryData("findings-review.json") });
    expect(text.split("\n\n").slice(0, 3)).toEqual([
      "**Coil review** — 🔴 2 P1 · 🟠 3 P2",
      "🔴 **Fix required: 1 P1, 1 P2 open · 1 awaiting confirmation**",
      "1 open · 1 deferred to shared shell · 1 fixed, awaiting confirmation · 1 confirmed · 1 rejected",
    ]);
    expect(text).toContain("- P1: Pause drawer secondary text fails contrast in the dark theme (`shared shell`) — _Deferred to shared shell · round 2_");
    expect(text).toContain("- P2: Snake head overlaps the score HUD at the arena's top edge (`layout`) — _Rejected by Coil owner · round 2_");
  });

  it("says a ship verdict still has open findings", () => {
    const text = markdown(`Findings({game: "Snake", verdict: "ship", findings: [{severity: "P2", issue: "Focus ring missing", area: "focus"}]})`);
    expect(text).toBe("**Snake review** — 🟠 1 P2\n\n🟠 **Ship: 1 P2 open**\n\n- P2: Focus ring missing (`focus`)");
  });
});

describe("toMarkdown: Pipeline", () => {
  it("renders a gh run: header, counts, jobs by stage with the failing step", () => {
    const out = markdown(`Pipeline(Load("run.json"))`, { "run.json": galleryData("gh-run-failed.json") });
    const job = (id: string) => `https://github.com/vitejs/vite/actions/runs/37986166856/job/${id}`;
    expect(out.split("\n\n").slice(0, 2)).toEqual([
      "**[fix(css): don't propagate rejections to later tasks in `createSerialPromiseQueue`](https://github.com/vitejs/vite/actions/runs/37986166856)** — 🔴 Failed · CI · `fix/serial-promise-queue-rejection` @ `05edab7` · pull request · 8m 12s\n10 jobs: 1 failed · 8 passed · 1 skipped",
      `🟢 **Stage 1** (2 jobs · 1m 34s):\n- 🟢 [Get changed files](${job("114009217894")}) — 9s\n- 🟢 [Lint: node-24, ubuntu-latest](${job("114009218359")}) — 1m 34s`,
    ]);
    // The matrix says its name once, its failed job first with the step that failed.
    expect(out).toContain(
      `🔴 **Build&Test** (6 jobs · 6m 11s):\n- 🔴 [node-24, macos-latest](${job("114009293942")}) — 5m 53s — failed at step 14 "Test build" (1m 25s)\n- 🟢 [node-24, ubuntu-latest]`,
    );
    expect(out).toContain("🟢 **Stage 3** (2 jobs · 6s):\n- 🟢 [Build & Test Failed]");
  });

  it("renders a pull request's checks by workflow, its runs apart", () => {
    const out = markdown(`Pipeline(Load("checks.json"))`, { "checks.json": galleryData("gh-pr-checks.json") });
    expect(out.startsWith("**Checks** — 🔴 Failed · 8m 06s\n30 checks: 4 failed · 20 passed · 3 neutral · 3 skipped")).toBe(true);
    expect(out).toContain("🔴 **CI · run 2 of 2** (10 checks · 8m 01s):\n- 🔴 [Build&Test: node-26, ubuntu-latest]");
    expect(out).toContain("🟢 **Other checks** (6 checks · 43s):\n- 🟢 [CodeQL](https://github.com/vitejs/vite/runs/113918603301) — 3s");
    // A check without times (netlify's) has no duration; a group of one check named as its workflow is one line.
    expect(out).toContain("- 🟢 [netlify/vite-docs-main/deploy-preview](https://app.netlify.com/projects/vite-docs-main/deploys/6ac91660817d3600085bb188)\n");
    expect(out).toContain("\n\n- 🟢 [Semantic Pull Request](https://github.com/vitejs/vite/actions/runs/37959473446/job/113918333411) — 5s\n\n");
  });

  it("renders a running run with the step it is at", () => {
    const out = markdown(`Pipeline(Load("run.json"))`, { "run.json": galleryData("gh-run-running.json") });
    expect(out).toContain("— 🟡 In progress · build-and-deploy · `codex/turbopack-node-ipc-linear-parse` @ `22ae8a3` · pull request\n6 jobs: 1 running · 5 passed");
    expect(out).toContain('— running 1m 01s — at "Build Docker builder image"');
  });

  it("renders a hand-written list: single-job stages as plain lines, a step's message under its job", () => {
    const source = `Pipeline([
      {name: "Build", status: "passed", duration: 72},
      {name: "Test", status: "failed", jobs: [
        {name: "e2e", status: "failed", duration: "4m", steps: [{name: "Run playwright", status: "failed", message: "3 failed"}]},
        {name: "unit", status: "passed", duration: "2m 10s"}
      ]},
      {name: "Deploy", status: "skipped"}
    ])`;
    expect(markdown(source)).toBe(
      [
        "**Pipeline** — 🔴 Failed\n4 jobs: 1 failed · 2 passed · 1 skipped",
        "- 🟢 Build — 1m 12s",
        '🔴 **Test** (2 jobs · 4m 00s):\n- 🔴 e2e — 4m 00s — failed at step 1 "Run playwright"\n  3 failed\n- 🟢 unit — 2m 10s',
        "- ⚪ Deploy",
      ].join("\n\n"),
    );
  });

  it("says what is wrong with unusable input and when there is nothing", () => {
    expect(markdown(`Pipeline("CI")`)).toMatch(/^_\(Pipeline needs gh run view/);
    expect(markdown(`Pipeline([])`)).toBe("**Pipeline** — ⚪ Neutral\n\nNo jobs.");
  });
});

describe("toMarkdown: Dependencies", () => {
  it("renders npm outdated by bump with the changed part in bold and wanted between", () => {
    const out = markdown(`Dependencies(Load("outdated.json"))`, { "outdated.json": galleryData("npm-outdated.json") });
    expect(out.startsWith("**Outdated** — npm outdated: 18 packages (13 major · 3 minor · 1 patch · 1 not installed)\n\nMajor (13):\n- `@types/node` 20.19.43 → **26.6.5** (dev)")).toBe(true);
    expect(out).toContain("- `express` 4.17.1 → 4.**22.3** (wanted) → **5.3.0**");
    expect(out).toContain("Minor (3):\n- `lodash` 4.17.15 → 4.**18.1**");
    expect(out).toContain("Patch (1):\n- `minimist` 1.2.5 → 1.2.**8**");
    expect(out.endsWith("Not installed (1):\n- `dayjs` — not installed (wants 1.11.23)")).toBe(true);
  });

  it("renders npm audit: the severity strip, then each package with its advisory and fix", () => {
    const out = markdown(`Dependencies(Load("audit.json"))`, { "audit.json": galleryData("npm-audit.json") });
    expect(out.startsWith("**Vulnerabilities** — npm audit: 🔴 4 critical · 🔴 9 high · 🟠 4 moderate · ⚪ 3 low (311 dependencies scanned)")).toBe(true);
    expect(out).toContain(
      "- 🔴 **critical** `minimist` 1.0.0 - 1.2.5 — direct — [Prototype Pollution in minimist](https://github.com/advisories/GHSA-xvch-5gv4-984h) — fix: minimist 1.2.8",
    );
    expect(out).toContain("- 🟠 **moderate** `uuid` <11.1.1 — direct — [uuid: Missing buffer bounds check in v3/v5/v6 when buf is provided](https://github.com/advisories/GHSA-w5hq-g745-h8pq) — fix: uuid 14.0.2 (semver-major)");
    expect(out).toContain("- 🟠 **moderate** `vite-node` <=2.2.0-beta.2 — transitive — through vite — fix: vitest 1.6.1");
    expect(out).not.toContain("**Outdated**");
  });

  it("renders pip and a hand list, and an up-to-date project", () => {
    const pip = markdown(`Dependencies(Load("pip.json"))`, { "pip.json": galleryData("pip-outdated.json") });
    expect(pip).toContain("**Outdated** — pip list --outdated:");
    expect(pip).toContain("- `idna` 2.10 → **3.20**");
    expect(markdown(`Dependencies([{name: "next", current: "15.0.0-rc.0", latest: "15.0.0", severity: "high", note: "fixes the advisory"}])`)).toBe(
      [
        "**Vulnerabilities**: 🔴 1 high",
        "- 🔴 **high** `next` — fixes the advisory — fix: next 15.0.0",
        "**Outdated**: 1 package (1 pre-release)",
        "Pre-release (1):\n- `next` 15.0.0-rc.0 → 15.0.0 (high) — fixes the advisory",
      ].join("\n\n"),
    );
    expect(markdown(`Dependencies({})`)).toBe("**Dependencies** — every dependency is on its latest version.");
    expect(markdown(`Dependencies(42)`)).toMatch(/^_\(Dependencies needs npm outdated/);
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
    expect(markdown(`Tests(Load("junit.xml"), "API suite")`, { "junit.xml": junit })).toBe(`**API suite** — 🔴 2 failed · 🟢 1 passed · ⚪ 1 skipped · 35 ms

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
    const failures = Array.from({ length: 22 }, (_, i) => `{name: "t${i}", status: "failed", file: "/repo/src/a.test.ts", line: ${i + 1}}`);
    const out = markdown(`Tests([{name: "x", status: "fail", file: "/repo/core/b.test.ts", message: "\\u001b[31mboom\\u001b[39m"}, ${failures.join(", ")}])`);
    expect(out).toContain("1. **x** — `core/b.test.ts`\n   ```\n   boom\n   ```");
    expect(out).toContain("20. **t18** — `src/a.test.ts:19`");
    expect(out.endsWith("…and 3 more failures")).toBe(true);
    expect(markdown(`Tests([{name: "ok", status: "passed"}])`)).toBe("🟢 1 passed");
    expect(markdown(`Tests([])`)).toBe("No tests ran.");
    expect(markdown(`Tests("nope")`)).toBe("_(Tests needs a list of {name, status}, a vitest/jest JSON report or a JUnit XML report)_");
  });

  it("renders Json as a pretty-printed fence, truncated with a note", () => {
    expect(markdown(`Json({id: 7, tags: ["a"]}, "user")`)).toBe('**user**\n\n```json\n{\n  "id": 7,\n  "tags": [\n    "a"\n  ]\n}\n```');
    const long = markdown(`Json(Load("n.json"))`, { "n.json": JSON.stringify(Array.from({ length: 100 }, (_, i) => i + 1)) });
    expect(long).toContain('```json\n[\n  1,\n  2,');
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
    expect(specMarkdown('Benchmark(Load("data/hyperfine-startup.json"))', "hyperfine-startup.json")).toBe(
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
    expect(text).toContain("**compile a spec** · `compileStreaming` is fastest: 1.07 ± 0.01 × faster than `compile`");
    expect(text).toContain("2. `compile` — 27.7 µs ± 43 µs (23.6 µs … 5.58 ms) · 1.07 ± 0.01 × slower");
    expect(text).toContain("**parse a data file** · `HAR as JSON` is fastest: 3.60 ± 0.01 × faster than `500-row CSV`");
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
    expect(text.split("\n")[0]).toMatch(/^\*\*Waterfall\*\* · 29 requests · \d+ ms · 1 failed · critical path \d+ ms \(◆\) · DOMContentLoaded \d+ ms · Load \d+ ms$/);
    expect(text).toContain("\n- `www.python.org/` 200 · 2 ms → 226 ms (224 ms) · 11.8 KB\n- `jquery-ui.min.js (ajax.googleapis.com)` 200 ·");
    expect(text).toContain("- 🔴 `script.file-downloads.outbound-links.js (analytics.python.org)` net::ERR_BLOCKED_BY_CLIENT.Inspector ·");
  });

  it("nests a trace's events under their thread", () => {
    const text = specMarkdown('Waterfall(Load("data/python-org-trace.json"))', "python-org-trace.json");
    expect(text).toMatch(/^\*\*Waterfall\*\* · 29 events · 23 ms · /);
    expect(text).toContain("\n- `CrRendererMain` · 0 ms → 23 ms (23 ms) · 27 events ◆");
    expect(text).toContain("\n  - `ParseHTML` · 3.94 ms → 7.05 ms (3.1 ms) · https://www.python.org/ ◆");
    expect(text).toContain("\n- `ThreadPoolForegroundWorker #2` · ");
  });
});

describe("toMarkdown: Treemap", () => {
  it("lists groups largest first with size and share", () => {
    expect(
      specMarkdown(`Treemap([
        {path: "src/app.ts", bytes: 3000},
        {path: "src/lib/a.ts", bytes: 1000},
        {path: "README.md", bytes: 1000}
      ])`),
    ).toBe(
      ["**Treemap** · 4.88 KB · 2 items", "", "- src — 3.91 KB (80%)", "  - app.ts — 2.93 KB (60%)", "  - lib — 1,000 B (20%)", "- README.md — 1,000 B (20%)"].join("\n"),
    );
  });

  it("groups an esbuild metafile's node_modules by package", () => {
    const text = specMarkdown('Treemap(Load("data/esbuild-meta.json"))', "esbuild-meta.json");
    expect(text.split("\n")[0]).toMatch(/^\*\*Treemap\*\* · \d+ KB · 6 items$/);
    expect(text).toMatch(/\n- node_modules — \d+ KB \(\d+%\)\n {2}- sonner — /);
  });

  it("starts du output at its one top directory", () => {
    const text = specMarkdown('Treemap(Load("data/du-node-modules.txt"))', "du-node-modules.txt");
    expect(text.split("\n")[0]).toBe("**Treemap** · node_modules · 158 MB · 149 items");
    expect(text).toContain("\n- typescript — 22.8 MB (14%)\n  - lib — 22.8 MB (14%)");
    expect(text).toContain("_… and 134 more items_");
  });

  it("takes any unit word for nested trees", () => {
    expect(specMarkdown('Treemap([{name: "Compute", children: [{name: "EC2", size: 900}, {name: "Lambda", size: 100}]}], "$")')).toBe(
      ["**Treemap** · Compute · $1,000 · 2 items", "", "- EC2 — $900 (90%)", "- Lambda — $100 (10%)"].join("\n"),
    );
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
    expect(parts[0]).toBe("**Benchmark** · 20 runs · 19 measured · 1 failed · conditions differ: workload, FPS measure, display, thermal");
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
    expect(text).toContain("| Relaunch after the live match | failed | failed | failed | failed | Stopped during GPU warm-up; no crash or Jetsam report found |");
    expect(text).toContain("| Binary archive off | 45.46 fps | — | 41.67 ms | **3.778 GB** ★ | thermal Serious | Stable 120 Hz gate failed |");
    expect(parts.at(-1)).toBe("↑ higher is better · ↓ lower is better · ★ best of the measured runs per workload, among runs whose conditions differ");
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
