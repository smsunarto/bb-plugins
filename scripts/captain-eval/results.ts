import { readFileSync } from "node:fs";
import { z } from "zod";

export const COMMUNICATION = "user communication";
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const count = z.int().nonnegative();
const id = z.string().regex(/^[a-z][a-z0-9-]*$/u);
export const modelId = z
  .string()
  .regex(/^claude-[a-z0-9-]+-\d+(?:-\d+)*$/u, "Supply a full Claude model ID");
const sample = z.strictObject({ id, split: z.enum(["dev", "holdout"]), goal: z.string().min(1) });
export const header = z.strictObject({
  version: z.literal(2),
  model: modelId,
  cli: z.string().min(1),
  revision: z.string().min(1),
  suite: hash,
  plugin: hash,
  prompt: hash,
  started: z.iso.datetime(),
  runs: z.int().min(1).max(10),
  cases: z.array(sample).min(1),
});
export type Header = z.infer<typeof header>;

export const trial = z.strictObject({
  id,
  run: z.int().positive(),
  role: z.enum(["captain", "implement", "review"]),
  inputKey: hash,
  instructions: hash,
  secondTurnAt: count.optional(),
  calls: z.array(
    z.strictObject({
      op: z.string(),
      argv: z.array(z.string()),
      exitCode: z.int(),
      write: z.boolean(),
      error: z.string().optional(),
    }),
  ),
  failed: z.array(z.string().min(1)),
  reply: z.string(),
  cliReply: z.string(),
  cliReprompts: count,
  excludedCliCalls: count,
  turns: count,
  input: count,
  output: count,
  costUsd: z.number().nonnegative(),
  elapsedMs: count,
});
export type Trial = z.infer<typeof trial>;
export type Report = { meta: Header; rows: Trial[] };

// Partial ledgers are useful evidence after an interruption, never a score.
// Require one and only one observation per scheduled (case, repetition).
export function validate(meta: Header, rows: Trial[]): Report {
  const ids = new Set(meta.cases.map((c) => c.id));
  if (ids.size !== meta.cases.length) throw new Error("Duplicate cases in schedule");
  const seen = new Set<string>();
  const inputs = new Map<string, string>();
  for (const row of rows) {
    const key = row.id + "/" + row.run;
    if (!ids.has(row.id) || row.run > meta.runs || seen.has(key))
      throw new Error("Unexpected or duplicate trial " + key);
    if (row.secondTurnAt !== undefined && row.secondTurnAt > row.calls.length)
      throw new Error("Invalid turn boundary " + key);
    seen.add(key);
    const input = [row.role, row.inputKey, row.instructions].join("/");
    if (inputs.has(row.id) && inputs.get(row.id) !== input)
      throw new Error("Mixed input or prompt for " + row.id);
    inputs.set(row.id, input);
  }
  if (seen.size !== ids.size * meta.runs)
    throw new Error("Incomplete run. Scoring requires every scheduled trial.");
  return { meta, rows };
}

export function loadReport(path: string) {
  const [first, ...lines] = readFileSync(path, "utf8").trim().split("\n");
  const meta = header.parse(JSON.parse(first ?? ""));
  const rows = lines.map((line) => {
    const value: unknown = JSON.parse(line);
    if (z.object({ error: z.string() }).safeParse(value).success)
      throw new Error("Infrastructure failure in " + path + ". No score.");
    return trial.parse(value);
  });
  return validate(meta, rows);
}

export function scores(rows: Trial[]) {
  const captains = rows.filter((r) => r.role === "captain");
  return {
    n: rows.length,
    passed: rows.filter((r) => !r.failed.length).length,
    actions: rows.filter((r) => r.failed.every((f) => f === COMMUNICATION)).length,
    communication: captains.filter((r) => !r.failed.includes(COMMUNICATION)).length,
    captains: captains.length,
    cliFollowups: rows.filter((r) => r.cliReprompts > 0).length,
    cliRecaps: rows.filter((r) => r.cliReply.trim()).length,
    excludedCliCalls: rows.reduce((n, r) => n + r.excludedCliCalls, 0),
    calls: rows.reduce((n, r) => n + r.calls.length, 0),
    nonzero: rows.reduce((n, r) => n + r.calls.filter((c) => c.exitCode !== 0).length, 0),
    input: rows.reduce((n, r) => n + r.input, 0),
    output: rows.reduce((n, r) => n + r.output, 0),
    cost: rows.reduce((n, r) => n + r.costUsd, 0),
  };
}

function line(title: string, rows: Trial[]) {
  const s = scores(rows);
  const chat = s.captains ? " · chat " + s.communication + "/" + s.captains : "";
  return `${title}   full ${s.passed}/${s.n} · actions ${s.actions}/${s.n}${chat} · ${s.calls} calls`;
}

function countBy(values: string[]) {
  const counts = new Map<string, number>();
  for (const key of values) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
}

function breakdown(values: string[]) {
  return [...countBy(values)].map(([key, n]) => key + (n > 1 ? " ×" + n : "")).join(", ");
}

function firstCall(row: Trial) {
  const first = row.calls[0];
  if (first?.op === "skill" && first.exitCode === 0) return first.argv[1] ?? first.op;
  return first?.op ?? "none";
}

export function summary({ meta, rows }: Report) {
  const lines = [
    meta.model +
      " · " +
      meta.cli +
      " · prompt " +
      meta.prompt.slice(0, 12) +
      " · suite " +
      meta.suite.slice(0, 12),
  ];
  for (const split of ["dev", "holdout"]) {
    const group = meta.cases.filter((c) => c.split === split);
    if (!group.length) continue;
    lines.push(
      line(
        split,
        rows.filter((r) => group.some((c) => c.id === r.id)),
      ),
    );
    for (const c of group) {
      const items = rows.filter((r) => r.id === c.id);
      const failed = breakdown(items.flatMap((r) => r.failed));
      lines.push(
        "  " +
          line(c.id, items) +
          " · first " +
          breakdown(items.map(firstCall)) +
          (failed ? "   [" + failed + "]" : ""),
      );
    }
  }
  const s = scores(rows);
  lines.push(
    `CLI follow-ups excluded from scoring in ${s.cliFollowups} trials (${s.cliRecaps} with text, ${s.excludedCliCalls} blocked calls).`,
    line("Total", rows) +
      ` (${s.nonzero} nonzero) · ${s.input} input, ${s.output} output tokens · $${s.cost.toFixed(3)} CLI estimate`,
  );
  return lines.join("\n");
}

function increasedFailures(before: Trial[], after: Trial[]) {
  const left = countBy(before.flatMap((r) => r.failed));
  const right = countBy(after.flatMap((r) => r.failed));
  return [...right].filter(([key, n]) => n > (left.get(key) ?? 0)).map(([key]) => key);
}

function match(a: Report, b: Report, allowPluginChanges: boolean) {
  const x = a.meta,
    y = b.meta;
  if (
    x.model !== y.model ||
    x.cli !== y.cli ||
    x.suite !== y.suite ||
    x.runs !== y.runs ||
    x.cases.length !== y.cases.length
  )
    throw new Error("Compare requires the same model, CLI, suite, cases and repetitions");
  if (x.plugin !== y.plugin && !allowPluginChanges)
    throw new Error(
      "Captain plugin changed. Use --allow-plugin-changes only for an intentional plugin experiment.",
    );
  for (const c of x.cases) {
    const first = a.rows.find((r) => r.id === c.id);
    const next = b.rows.find((r) => r.id === c.id);
    if (
      !y.cases.some(
        (other) => other.id === c.id && other.split === c.split && other.goal === c.goal,
      ) ||
      !first ||
      !next ||
      first.role !== next.role ||
      first.inputKey !== next.inputKey
    )
      throw new Error("Unmatched case or fixture " + c.id);
    if (
      x.plugin === y.plugin &&
      (first.role !== "captain" || x.prompt === y.prompt) &&
      first.instructions !== next.instructions
    )
      throw new Error("Unexpected instruction drift in " + c.id);
  }
}

export function compare(a: Report, b: Report, allowPluginChanges = false) {
  match(a, b, allowPluginChanges);
  const x = a.meta,
    y = b.meta;
  const lines = [
    x.model +
      " · prompt " +
      x.prompt.slice(0, 12) +
      " → " +
      y.prompt.slice(0, 12) +
      " · plugin " +
      x.plugin.slice(0, 12) +
      " → " +
      y.plugin.slice(0, 12),
    line("Baseline", a.rows),
    line("Candidate", b.rows),
  ];
  let regressions = 0;
  for (const c of x.cases) {
    const before = a.rows.filter((r) => r.id === c.id);
    const after = b.rows.filter((r) => r.id === c.id);
    const left = scores(before),
      right = scores(after);
    const losses = increasedFailures(before, after);
    const worse =
      losses.length > 0 ||
      right.passed < left.passed ||
      right.actions < left.actions ||
      right.communication < left.communication;
    if (worse) regressions++;
    const delta = (key: "passed" | "actions" | "communication" | "calls") =>
      left[key] + "→" + right[key];
    lines.push(
      [
        worse
          ? "REGRESSION"
          : right.passed > left.passed ||
              right.actions > left.actions ||
              right.communication > left.communication
            ? "GAIN"
            : "·",
        c.id,
        "full",
        delta("passed"),
        "actions",
        delta("actions"),
        "chat",
        delta("communication"),
        "calls",
        delta("calls"),
        ...losses,
      ].join(" "),
    );
  }
  return { regressions, text: lines.join("\n") };
}
