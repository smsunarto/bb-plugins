import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { placeholders } from "@bb-plugins/instructions";
import { z } from "zod";
import { cases } from "./cases.ts";
import { runModel } from "./claude.ts";
import { prepare, type Case } from "./grade.ts";
import { header, modelId, trial } from "./results.ts";

const options = z.strictObject({
  action: z.literal("run"),
  out: z.string().min(1),
  model: modelId,
  prompt: z.string().optional(),
  runs: z
    .string()
    .regex(/^(?:[1-9]|10)$/u)
    .default("1")
    .transform(Number),
  case: z.array(z.string().min(1)).min(1).optional(),
  split: z.enum(["dev", "holdout", "all"]).optional(),
});
type Options = z.infer<typeof options>;
const fixed = "plugins/captain/instructions/captain.md";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

const suiteHash = () => fingerprint(["scripts/captain-eval", "plugins/captain/test"]);
const pluginHash = () =>
  fingerprint([
    "plugins/captain/src/server",
    "plugins/captain/src/contract",
    "plugins/captain/instructions",
    "plugins/captain/skills",
    "packages/instructions/src",
  ]);

function fingerprint(roots: string[]) {
  const files = roots.flatMap((root) =>
    readdirSync(root, { recursive: true, encoding: "utf8" }).map((f) => root + "/" + f),
  );
  const sum = createHash("sha256").update(readFileSync("bun.lock"));
  for (const path of files.sort()) {
    if (
      path === fixed ||
      !/\.(?:md|json|ts)$/u.test(path) ||
      /\.(?:spec|test)\.ts$|\/README\.md$/u.test(path)
    )
      continue;
    sum.update(path).update("\0").update(readFileSync(path)).update("\0");
  }
  return sum.digest("hex");
}

function select(opts: Options) {
  const names = opts.case;
  if (names && opts.split) throw new Error("Use --case or --split");
  const chosen = cases.filter((c) =>
    names ? names.includes(c.id) : opts.split === "all" || c.split === (opts.split ?? "dev"),
  );
  if (!chosen.length || (names && names.length !== chosen.length))
    throw new Error("Unknown or repeated case. See list.");
  return chosen;
}

function template(path: string) {
  const text = readFileSync(path, "utf8").trim();
  if (placeholders(text).sort().join() !== "drive,name" || text.includes("\0"))
    throw new Error("Use a Captain template with {{name}} and {{drive}}");
  return text;
}

export function plan(config: unknown) {
  const opts = options.parse(config);
  const chosen = select(opts);
  const prompt = template(opts.prompt ?? fixed);
  return { opts, chosen, prompt };
}

// Tokens in the notification are random, and must still round-trip through
// report show / ack. Normalize only for equality checks across repetitions.
export function inputKey(message: string, followup?: string) {
  return hash(
    JSON.stringify([message, followup]).replaceAll(
      /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/giu,
      "<uuid>",
    ),
  );
}

async function measure(sample: Case, run: number, opts: Options, prompt: string) {
  const t = await prepare(sample, opts.prompt ? prompt : undefined);
  try {
    const start = performance.now();
    const { reply, cliReply, exhausted, ...usage } = await runModel(
      t.io,
      t.spec.message,
      opts.model,
      t.advance,
    );
    const failed = t.grade(reply);
    if (exhausted) failed.push("turn budget");
    return trial.parse({
      id: sample.id,
      run,
      role: t.role,
      inputKey: inputKey(t.spec.message, t.spec.followup?.message),
      secondTurnAt: t.secondTurnAt,
      instructions: hash(t.io.instructions),
      failed,
      reply: reply.slice(0, 800),
      cliReply: cliReply.slice(0, 400),
      ...usage,
      elapsedMs: Math.round(performance.now() - start),
      calls: t.io.calls.map(({ op, argv, write, exitCode, output }) => ({
        op,
        argv: argv.map((a) => a.slice(0, 400)),
        write,
        exitCode,
        error: exitCode ? output.slice(0, 240) : undefined,
      })),
    });
  } finally {
    await t.dispose();
  }
}

export async function benchmark({ opts, chosen, prompt }: ReturnType<typeof plan>) {
  const meta = header.parse({
    version: 2,
    model: opts.model,
    runs: opts.runs,
    started: new Date().toISOString(),
    cli: execFileSync("claude", ["--version"], { encoding: "utf8", timeout: 10000 }).trim(),
    revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    suite: suiteHash(),
    plugin: pluginHash(),
    prompt: hash(prompt),
    cases: chosen.map(({ id, goal, split }) => ({ id, goal, split })),
  });
  const fd = openSync(opts.out, "wx", 0o600);
  const append = (value: unknown) => writeFileSync(fd, JSON.stringify(value) + "\n");
  try {
    append(meta);
    for (let run = 1; run <= opts.runs; run++) {
      for (const sample of chosen) {
        process.stdout.write(sample.id + " " + run + "/" + opts.runs + " … ");
        const row = await measure(sample, run, opts, prompt);
        append(row);
        process.stdout.write((row.failed.join(", ") || "pass") + "\n");
      }
    }
    if (
      meta.suite !== suiteHash() ||
      meta.plugin !== pluginHash() ||
      (!opts.prompt && hash(template(fixed)) !== meta.prompt)
    )
      throw new Error("Benchmark inputs changed during the run");
  } catch (error) {
    append({ error: "Run interrupted. Check the fixture and provider before retrying." });
    throw error;
  } finally {
    closeSync(fd);
  }
}
