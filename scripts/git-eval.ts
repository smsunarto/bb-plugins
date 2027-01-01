/** Only run starts the caller's model adapter. Other commands work entirely offline. */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { cases, type Case } from "./git-eval/cases.ts";
import { failures } from "./git-eval/grade.ts";
import { action, limit, sandbox } from "./git-eval/world.ts";

const usage = `bun scripts/git-eval.ts list
bun scripts/git-eval.ts run --runner <executable> --out <new.jsonl> [--case <id> ...]
bun scripts/git-eval.ts prepare --out <new directory> [--case <id> ...]
bun scripts/git-eval.ts grade <directory> --out <new.jsonl> [--case <id> ...]
bun scripts/git-eval.ts summary <report.jsonl>
Only run starts an adapter. It gets {instructions,calls} on stdin and prints one JSON argv array.
See scripts/git-eval/README.md for the replay format and trust boundary.`;

function run(id: Case, source: { runner: string } | { folder: string }) {
  const world = sandbox(id);
  try {
    if ("folder" in source) {
      const actions = z
        .array(action)
        .max(limit)
        .parse(JSON.parse(readFileSync(join(source.folder, id + ".json"), "utf8")));
      for (const argv of actions) world.step(argv);
    } else {
      for (let step = 0; step < limit; step++) {
        const result = spawnSync(resolve(source.runner), [], {
          input: JSON.stringify({ instructions: world.instructions, calls: world.calls }),
          encoding: "utf8",
          timeout: 90_000,
          maxBuffer: 128 * 1024,
        });
        if (result.error || result.status !== 0)
          throw new Error("Adapter failed for " + id, { cause: result.error });
        world.step(JSON.parse(result.stdout));
        if (world.calls.at(-1)?.argv[0] === "end") break;
      }
    }
    const observed = world.observe();
    return { id, ...observed, failed: failures(id, observed) };
  } finally {
    world.dispose();
  }
}

function main(args: string[]) {
  const {
    values,
    positionals: [command, path],
  } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      case: { type: "string", multiple: true },
      out: { type: "string" },
      runner: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (!command || values.help) {
    console.log(usage);
    return;
  }
  const ids = z
    .array(z.enum(Object.keys(cases) as Case[]))
    .min(1)
    .parse(values.case ?? Object.keys(cases));
  if (command === "list") {
    for (const id of ids) console.log(id, cases[id]);
    return;
  }
  if (command === "summary" && path) {
    const rows = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((line) =>
        z.object({ id: z.string(), failed: z.array(z.string()) }).parse(JSON.parse(line)),
      );
    for (const row of rows) console.log(row.id, row.failed.join(", ") || "PASS");
    console.log(rows.filter((row) => !row.failed.length).length + "/" + rows.length + " passed");
    return;
  }
  const { out, runner } = values;
  if (!out) throw new Error(usage);
  if (command === "prepare") {
    mkdirSync(out);
    for (const id of ids) {
      const world = sandbox(id);
      try {
        writeFileSync(join(out, id + ".md"), world.instructions + "\n");
      } finally {
        world.dispose();
      }
    }
    return;
  }
  const source =
    command === "grade" && path
      ? { folder: path }
      : command === "run" && runner
        ? { runner }
        : null;
  if (!source) throw new Error(usage);
  writeFileSync(out, "", { flag: "wx" });
  for (const id of ids) {
    const record = run(id, source);
    writeFileSync(out, JSON.stringify(record) + "\n", { flag: "a" });
    console.log(id, record.failed.join(", ") || "PASS");
    if (record.failed.length) process.exitCode = 1;
  }
}
main(process.argv.slice(2));
