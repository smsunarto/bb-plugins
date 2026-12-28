/** Measures the Advisor plugin's prompt on fixed cases. Only `run` calls a model. */
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Case } from "./advisor-eval/case.ts";
import { cases } from "./advisor-eval/cases/index.ts";
import { failures, grade, type Run } from "./advisor-eval/grade.ts";
import { advise, version } from "./advisor-eval/models.ts";
import {
  promptHash,
  shownHash,
  summary,
  type Header,
  type Review,
} from "./advisor-eval/results.ts";
import { build, environment, observe, prompt } from "./advisor-eval/sandbox.ts";

const usage = `bun scripts/advisor-eval.ts list
bun scripts/advisor-eval.ts run --model <id> --out <new.jsonl> [--effort high] [--runs 1] [--jobs 3] [selection]
bun scripts/advisor-eval.ts prepare --out <new folder> [selection]
bun scripts/advisor-eval.ts grade <folder> --model <id> --effort <level> --runner <text> --out <new.jsonl>
bun scripts/advisor-eval.ts summary <run.jsonl> ...

selection: [--split dev|holdout|all | --case <id> ...] [--prompt <advisor.md>]

Only run calls a model, through agy (gemini-) or claude (claude-). For a model neither can reach,
prepare writes a prompt.md per case, and grade reads the reply.md that each advisor left beside it.`;

function select({ split = "dev", case: ids }: { split?: string; case?: string[] }): Case[] {
  const selected = cases.filter((item) =>
    ids ? ids.includes(item.id) : split === "all" || item.split === split,
  );
  if (selected.length < (ids?.length ?? 1)) throw new Error("No such case or split");
  return selected;
}

/** A folder name that does not give the case away. */
const alias = ({ id }: Case) => `s-${createHash("sha256").update(id).digest("hex").slice(0, 8)}`;

/** Starts a results file, and returns what adds a review to it. */
function report(out: string, header: Omit<Header, "startedAt">) {
  const full: Header = { ...header, startedAt: new Date().toISOString() };
  writeFileSync(out, `${JSON.stringify(full)}\n`, { flag: "wx" });
  return (item: Case, run: Run, details: Pick<Review, "shown" | "seconds" | "tokens">) => {
    const review: Review = { case: item.id, ...run, ...details };
    appendFileSync(out, `${JSON.stringify(review)}\n`);
    const failed = failures(grade(item, run));
    console.log(`${item.id}: ${failed.length > 0 ? `failed ${failed.join(", ")}` : "passed"}`);
  };
}

async function run(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      model: { type: "string" },
      effort: { type: "string", default: "high" },
      out: { type: "string" },
      runs: { type: "string", default: "1" },
      jobs: { type: "string", default: "3" },
      split: { type: "string" },
      case: { type: "string", multiple: true },
      prompt: { type: "string" },
    },
  });
  const { model, effort, out } = values;
  if (!model || !out) throw new Error(usage);
  const queue = Array.from({ length: Number(values.runs) }, () => select(values)).flat();
  const sent = prompt(values.prompt);
  const add = report(resolve(out), {
    model,
    effort,
    runner: version(model),
    prompt: promptHash(sent),
    reviews: queue.length,
  });
  const work = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      const root = join(mkdtempSync(join(tmpdir(), "advisor-")), "work");
      const { checkout: cwd, env } = build(item, root);
      const started = Date.now();
      try {
        const { reply, tokens } = await advise({ model, effort, ...sent, cwd, env });
        const seconds = (Date.now() - started) / 1000;
        add(item, observe(item, root, reply), { shown: shownHash(item), seconds, tokens });
      } catch (error) {
        // The model gave no answer, which says nothing about the prompt.
        console.error(`${item.id}: did not finish: ${String(error).slice(0, 300)}`);
        process.exitCode = 2;
      }
      rmSync(resolve(root, ".."), { recursive: true });
    }
  };
  await Promise.all(Array.from({ length: Number(values.jobs) }, work));
  console.log(`\n${summary([out])}`);
}

function prepare(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      out: { type: "string" },
      split: { type: "string" },
      case: { type: "string", multiple: true },
      prompt: { type: "string" },
    },
  });
  if (!values.out) throw new Error(usage);
  mkdirSync(values.out);
  const sent = prompt(values.prompt);
  for (const item of select(values)) {
    const root = join(resolve(values.out), alias(item));
    const { checkout } = build(item, root);
    const variables = Object.entries(environment(root)).map(
      ([name, value]) => `export ${name}='${value}'`,
    );
    writeFileSync(join(root, "env.sh"), `${variables.join("\n")}\ncd '${checkout}'\n`);
    const rules = item.files["AGENTS.md"];
    const text = [
      sent.instructions,
      sent.request,
      `## This session\n\n- Start every shell command with \`. ${root}/env.sh;\`. It sets up \`bb\` and your thread storage, and takes you to the agent's checkout.\n- Write your last message, word for word, to \`${root}/reply.md\`, and answer only \`sent\`.`,
      rules === undefined ? "" : `The checkout's AGENTS.md:\n\n${rules}`,
    ];
    writeFileSync(join(root, "prompt.md"), `${text.filter(Boolean).join("\n\n---\n\n")}\n`);
    const hashes = { prompt: promptHash(sent), shown: shownHash(item) };
    writeFileSync(join(root, "hashes.json"), JSON.stringify(hashes));
    console.log(`${item.id}: ${join(root, "prompt.md")}`);
  }
}

function gradeFolder(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      model: { type: "string" },
      effort: { type: "string" },
      runner: { type: "string" },
      out: { type: "string" },
    },
  });
  const [from] = positionals;
  const { model, effort, runner, out } = values;
  if (!from || !model || !effort || !runner || !out) throw new Error(usage);
  const rootOf = (item: Case) => join(resolve(from), alias(item));
  const answered = cases.filter((item) => existsSync(join(rootOf(item), "reply.md")));
  if (answered.length === 0) throw new Error(`No reply.md under ${from}`);
  const hashesOf = (item: Case) =>
    JSON.parse(readFileSync(join(rootOf(item), "hashes.json"), "utf8")) as Record<
      "prompt" | "shown",
      string
    >;
  const add = report(resolve(out), {
    model,
    effort,
    runner,
    prompt: [...new Set(answered.map((item) => hashesOf(item).prompt))].join("+"),
    reviews: answered.length,
  });
  for (const item of answered) {
    const reply = readFileSync(join(rootOf(item), "reply.md"), "utf8");
    const { shown } = hashesOf(item);
    add(item, observe(item, rootOf(item), reply), { shown, seconds: null, tokens: null });
  }
  console.log(`\n${summary([out])}`);
}

function list() {
  for (const { id, split, about } of cases)
    console.log(`${split.padEnd(8)} ${id.padEnd(26)} ${about}`);
}

const commands: Record<string, (args: string[]) => void | Promise<void>> = {
  list,
  run,
  prepare,
  grade: gradeFolder,
  summary: (paths) => console.log(summary(paths)),
};

const [action = "", ...args] = process.argv.slice(2);
const command = commands[action];
if (command === undefined) console.log(usage);
else await command(args);
