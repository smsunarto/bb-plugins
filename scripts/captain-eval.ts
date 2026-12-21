/** Standalone prompt benchmark. Only an explicit run invokes a model. */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { compare, loadReport, scores, summary } from "./captain-eval/results.ts";

const usage = `bun scripts/captain-eval.ts list
bun scripts/captain-eval.ts check
bun scripts/captain-eval.ts run --model <full-claude-id> --out <new.jsonl>
    [--split dev|holdout|all | --case <id> ...] [--runs 1..10] [--prompt <captain.md>]
bun scripts/captain-eval.ts summary <run.jsonl>
bun scripts/captain-eval.ts compare <baseline.jsonl> <candidate.jsonl> [--allow-plugin-changes]

Only run uses Claude Code. Defaults to the dev split, one repetition.`;

function invoke(action: string, options: object = {}) {
  const result = spawnSync(
    "node",
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--config",
      "scripts/captain-eval/vitest.config.ts",
      "--reporter=dot",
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

function main([action, ...args]: string[]) {
  if (!action || action === "--help") {
    console.log(usage);
    return 0;
  }
  if (action === "summary" && args.length === 1) {
    console.log(summary(loadReport(args[0]!)));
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
  const { values } = parseArgs({
    args,
    options: {
      model: { type: "string" },
      out: { type: "string" },
      case: { type: "string", multiple: true },
      split: { type: "string" },
      runs: { type: "string" },
      prompt: { type: "string" },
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
  invoke("run", { ...values, out, prompt: values.prompt && resolve(values.prompt) });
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
