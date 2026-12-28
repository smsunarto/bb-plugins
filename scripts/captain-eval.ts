/** Standalone prompt benchmark. Only an explicit run invokes a model. */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { compare, loadReport, scores, summary, matrix } from "./captain-eval/results.ts";

const usage = `bun scripts/captain-eval.ts list
bun scripts/captain-eval.ts check
bun scripts/captain-eval.ts run --model <full-model-id> --effort medium|high|xhigh|max --out <new.jsonl>
    [--split dev|holdout|all | --case <id> ...] [--runs 1..10] [--prompt <captain.md>]
    [--workers simulate|record] [--resume-from <incomplete.jsonl>]
bun scripts/captain-eval.ts summary <run.jsonl>
bun scripts/captain-eval.ts matrix <run.jsonl> <run.jsonl> ... [--json]
bun scripts/captain-eval.ts compare-workers <record.jsonl> <simulate.jsonl>
bun scripts/captain-eval.ts compare <baseline.jsonl> <candidate.jsonl> [--allow-plugin-changes]

Only run calls a provider. Use a Claude model ID, gemini-4-neon or gpt-6.3-astra.
Defaults to simulated workers, the dev split and one repetition.
Only Claude accepts xhigh, max or an omitted effort. Neon and Astra require medium or high.`;

function invoke(action: "check" | "list" | "run", options: object = {}) {
  const result = spawnSync(
    resolve(import.meta.dir, "../node_modules/.bin/bun"),
    [
      "test",
      "--isolate",
      "--dots",
      "--define",
      '__BB_PLUGIN_ID__:"captain"',
      "--preload",
      "@bb-plugins/testing/sqlite-preload",
      "--preload",
      "./scripts/captain-eval/isolate.ts",
      action === "check" ? "./scripts/captain-eval" : "./scripts/captain-eval/driver.ts",
    ],
    {
      cwd: resolve(import.meta.dir, ".."),
      stdio: "inherit",
      env: { ...process.env, CAPTAIN_EVAL: JSON.stringify({ action, ...options }) },
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Captain eval " + action + " did not complete");
}

function showMatrix(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { json: { type: "boolean" } },
  });
  const runs = matrix(positionals.map(loadReport));
  if (values.json) console.log(JSON.stringify(runs, null, 2));
  else
    for (const s of runs) {
      const chat = s.captains ? " · chat " + s.communication + "/" + s.captains : "";
      console.log(
        `${s.model} ${s.effort} · actions ${s.actions}/${s.n} (${s.stable}/${s.cases.length} every run) · full ${s.passed}/${s.n}${chat} · median ${(s.medianMs / 1000).toFixed(1)}s`,
      );
    }
  return 0;
}

function main([action, ...args]: string[]) {
  if (!action || action === "--help") {
    console.log(usage);
    return 0;
  }
  if (action === "summary" && args.length === 1) {
    console.log(summary(loadReport(args[0]!)));
    return 0;
  }
  if (action === "matrix") return showMatrix(args);
  if (action === "compare-workers" && args.length === 2) {
    console.log(compare(loadReport(args[0]!), loadReport(args[1]!), "workers").text);
    return 0;
  }
  if (
    action === "compare" &&
    (args.length === 2 || (args.length === 3 && args[2] === "--allow-plugin-changes"))
  ) {
    const result = compare(loadReport(args[0]!), loadReport(args[1]!), args.length === 3);
    console.log(result.text);
    return result.regressions ? 1 : 0;
  }
  if ((action === "check" || action === "list") && !args.length) {
    invoke(action);
    return 0;
  }
  if (action !== "run") throw new Error(usage);
  return run(args);
}

function run(args: string[]) {
  const {
    values: { "resume-from": resumeFrom, ...values },
  } = parseArgs({
    args,
    options: {
      model: { type: "string" },
      effort: { type: "string" },
      workers: { type: "string" },
      out: { type: "string" },
      case: { type: "string", multiple: true },
      split: { type: "string" },
      runs: { type: "string" },
      prompt: { type: "string" },
      "resume-from": { type: "string" },
    },
  });
  if (
    !values.out ||
    !values.model ||
    values.prompt === "" ||
    (values.split !== undefined && values.case)
  )
    throw new Error(usage);
  const out = resolve(values.out);
  invoke("run", {
    ...values,
    out,
    resumeFrom: resumeFrom && resolve(resumeFrom),
    prompt: values.prompt && resolve(values.prompt),
  });
  const report = loadReport(out);
  console.log(summary(report));
  return scores(report.rows).passed === report.rows.length ? 0 : 1;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
