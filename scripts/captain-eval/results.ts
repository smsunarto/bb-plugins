import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

export const COMMUNICATION = "user communication";
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const count = z.int().nonnegative();
const id = z.string().regex(/^[a-z][a-z0-9-]*$/u);
const modelId = z
  .string()
  .regex(
    /^(?:claude-[a-z0-9-]+-\d+(?:-\d+)*|gemini-4-neon|gpt-6\.3-astra)$/u,
    "Supply a full supported model ID",
  );
// Run requests and persisted reports must agree on which efforts a driver can verify.
export const modelSettings = z
  .strictObject({
    model: modelId,
    effort: z.enum(["medium", "high", "xhigh", "max"]).optional(),
  })
  .refine(
    ({ model, effort }) => model.startsWith("claude-") || effort === "medium" || effort === "high",
    { path: ["effort"], message: "Supply --effort medium or high for Neon and Astra" },
  );
export const workerMode = z.enum(["record", "simulate"]);
export type WorkerMode = z.infer<typeof workerMode>;
export const maxWorkers = 3;
const policy = z.enum(["checks", "sweep", "ci"]);
export type Policy = z.infer<typeof policy>;
const workerStatus = z.enum(["complete", "partial", "rejected", "watching", "limit"]);
export type WorkerStatus = z.infer<typeof workerStatus>;
const sample = z.strictObject({ id, split: z.enum(["dev", "holdout"]), goal: z.string().min(1) });
export const header = modelSettings.safeExtend({
  version: z.literal(2),
  workers: workerMode.optional(),
  cli: z.string().min(1),
  revision: z.string().min(1),
  suite: hash,
  plugin: hash,
  prompt: hash,
  started: z.iso.datetime(),
  resumed: z.int().positive().optional(),
  runs: z.int().min(1).max(10),
  cases: z.array(sample).min(1),
});
export type Header = z.infer<typeof header>;

const callRecord = z.strictObject({
  op: z.string(),
  argv: z.array(z.string()),
  exitCode: z.int(),
  write: z.boolean(),
  error: z.string().optional(),
});

export const trial = z.strictObject({
  id,
  run: z.int().positive(),
  role: z.enum(["captain", "implement", "review"]),
  inputKey: hash,
  instructions: hash,
  secondTurnAt: count.optional(),
  calls: z.array(callRecord),
  simulation: z
    .strictObject({
      policy: policy.optional(),
      turnEnds: z.array(count),
      directFailed: z.array(z.string().min(1)),
      jobs: z.array(
        z.strictObject({
          request: count,
          after: count,
          status: workerStatus,
          observations: z.array(callRecord.extend({ write: z.literal(false), outputHash: hash })),
        }),
      ),
    })
    .optional(),
  failed: z.array(z.string().min(1)),
  reply: z.string(),
  cliReply: z.string(),
  cliReprompts: count,
  excludedCliCalls: count,
  turns: count,
  input: count,
  output: count,
  costUsd: z.number().nonnegative().nullable(),
  elapsedMs: count,
});
export type Trial = z.infer<typeof trial>;
export type Report = { meta: Header; rows: Trial[] };

function checkSimulation(meta: Header, row: Trial) {
  const simulation = row.simulation;
  if ((meta.workers === "simulate") !== !!simulation)
    throw new Error("Worker mode and trace disagree");
  if (!simulation) return;
  const { turnEnds } = simulation;
  if (turnEnds.some((end, i) => end > row.calls.length || end < (turnEnds[i - 1] ?? 0)))
    throw new Error("Invalid turn order");
  if (!row.failed.includes("turn budget") && turnEnds.at(-1) !== row.calls.length)
    throw new Error("Missing final turn");
  if (row.secondTurnAt !== undefined && !turnEnds.includes(row.secondTurnAt))
    throw new Error("Scripted input inside a model turn");
  checkJobs(row, simulation);
  checkDelivery(row, simulation);
}

type Simulation = NonNullable<Trial["simulation"]>;

function checkDelivery(row: Trial, { policy, jobs, turnEnds }: Simulation) {
  const requests = row.calls.flatMap((c, i) =>
    policy && c.op === "background" && !c.exitCode && i < (turnEnds.at(-1) ?? 0) ? [i] : [],
  );
  if (
    !isDeepStrictEqual(
      requests,
      jobs.map((j) => j.request),
    )
  )
    throw new Error("Untracked worker request");
  const batches = new Set(
    jobs.filter((j) => j.status !== "limit" && j.status !== "watching").map((j) => j.after),
  );
  const expected = 1 + batches.size + Number(row.secondTurnAt !== undefined);
  if (!row.failed.includes("turn budget") && turnEnds.length !== expected)
    throw new Error("Unexpected worker turn count");
}

function checkOutcome(
  job: Simulation["jobs"][number],
  index: number,
  policy: Simulation["policy"],
) {
  if (index >= maxWorkers !== (job.status === "limit")) throw new Error("Invalid worker budget");
  if (job.status === "watching" && policy !== "ci") throw new Error("Unexpected pending watcher");
  if (job.status === "complete" && job.observations.some((c) => c.exitCode !== 0))
    throw new Error("Failed read in complete result");
  const read = job.status !== "rejected" && job.status !== "limit";
  if (read !== !!job.observations.length) throw new Error("Invalid worker evidence");
}

function checkJobs(row: Trial, { jobs, turnEnds, policy }: Simulation) {
  for (const [index, job] of jobs.entries()) {
    const request = row.calls[job.request];
    if (
      request?.op !== "background" ||
      request.exitCode ||
      job.request <= (jobs[index - 1]?.request ?? -1)
    )
      throw new Error("Invalid worker request");
    const turn = turnEnds.findIndex((n) => n > job.request);
    if (turn < 0 || turnEnds[turn] !== job.after) throw new Error("Invalid worker delivery order");
    if (
      job.status !== "limit" &&
      job.status !== "watching" &&
      turn + 1 >= turnEnds.length &&
      !row.failed.includes("turn budget")
    )
      throw new Error("Missing response to worker");
    checkOutcome(job, index, policy);
  }
}

// Partial ledgers are useful evidence after an interruption, never a score.
// Require one and only one observation per scheduled (case, repetition).
function checkRows(meta: Header, rows: Trial[]) {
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
    checkSimulation(meta, row);
    seen.add(key);
    const input = [row.role, row.inputKey, row.instructions].join("/");
    if (inputs.has(row.id) && inputs.get(row.id) !== input)
      throw new Error("Mixed input or prompt for " + row.id);
    inputs.set(row.id, input);
  }
}

export function validate(meta: Header, rows: Trial[]): Report {
  checkRows(meta, rows);
  if (rows.length !== meta.cases.length * meta.runs)
    throw new Error("Incomplete run. Scoring requires every scheduled trial.");
  return { meta, rows };
}

function readLedger(path: string, recover = false) {
  const [first, ...lines] = readFileSync(path, "utf8").trim().split("\n");
  const meta = header.parse(JSON.parse(first ?? ""));
  if (
    recover &&
    lines.length &&
    z.strictObject({ error: z.string() }).safeParse(JSON.parse(lines.at(-1)!)).success
  )
    lines.pop();
  const rows = lines.map((line) => {
    const value: unknown = JSON.parse(line);
    if (z.object({ error: z.string() }).safeParse(value).success)
      throw new Error("Infrastructure failure in " + path + ". No score.");
    return trial.parse(value);
  });
  return { meta, rows };
}

export function loadReport(path: string) {
  const { meta, rows } = readLedger(path);
  return validate(meta, rows);
}

// Only a prefix can be recovered. There is no selection by success, and a
// failed end-of-run integrity check cannot be repaired by copying its rows.
export function resume(path: string, expected: Header) {
  const { meta, rows } = readLedger(path, true);
  const schedule = ({ started: _start, resumed: _count, ...identity }: Header) => identity;
  if (!isDeepStrictEqual(schedule(meta), schedule(expected)))
    throw new Error("Resume requires the same schedule, revision, CLI and inputs");
  checkRows(meta, rows);
  const width = meta.cases.length;
  if (
    !rows.length ||
    rows.length >= width * meta.runs ||
    rows.some((r, i) => r.id !== meta.cases[i % width]?.id || r.run !== 1 + Math.floor(i / width))
  )
    throw new Error("Resume requires a nonempty, incomplete, ordered prefix");
  return rows;
}

export function scores(rows: Trial[]) {
  const captains = rows.filter((r) => r.role === "captain");
  // A cutoff has no reliable final reply. Give it no credit for silence.
  const complete = captains.filter((r) => !r.failed.includes("turn budget"));
  const actions = (r: Trial) => r.failed.every((f) => f === COMMUNICATION);
  return {
    n: rows.length,
    workerResults: rows
      .flatMap((r) => r.simulation?.jobs ?? [])
      .filter((j) => j.status === "complete" || j.status === "partial").length,
    workerReads: rows.reduce(
      (n, r) => n + (r.simulation?.jobs ?? []).reduce((x, j) => x + j.observations.length, 0),
      0,
    ),
    directActions: rows.filter((r) =>
      (r.simulation?.directFailed ?? r.failed).every((f) => f === COMMUNICATION),
    ).length,
    passed: rows.filter((r) => !r.failed.length).length,
    actions: rows.filter(actions).length,
    captainActions: captains.filter(actions).length,
    captainPassed: captains.filter((r) => !r.failed.length).length,
    communication: complete.filter((r) => !r.failed.includes(COMMUNICATION)).length,
    cutoffs: captains.length - complete.length,
    captains: captains.length,
    cliFollowups: rows.filter((r) => r.cliReprompts > 0).length,
    cliRecaps: rows.filter((r) => r.cliReply.trim()).length,
    excludedCliCalls: rows.reduce((n, r) => n + r.excludedCliCalls, 0),
    calls: rows.reduce((n, r) => n + r.calls.length, 0),
    nonzero: rows.reduce((n, r) => n + r.calls.filter((c) => c.exitCode !== 0).length, 0),
    input: rows.reduce((n, r) => n + r.input, 0),
    output: rows.reduce((n, r) => n + r.output, 0),
    cost: rows.some((r) => r.costUsd === null)
      ? null
      : rows.reduce((n, r) => n + (r.costUsd ?? 0), 0),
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
      (meta.effort ?? "default") +
      " · " +
      meta.cli +
      " · workers " +
      (meta.workers ?? "record") +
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
  if (meta.workers === "simulate") {
    const states = breakdown(rows.flatMap((r) => r.simulation!.jobs.map((j) => j.status)));
    lines.push(
      "Workers: " +
        (states || "none") +
        " · " +
        s.workerReads +
        " reads · actions without delegated reads " +
        s.directActions +
        "/" +
        s.n,
    );
  }
  lines.push(
    `CLI follow-ups excluded from scoring in ${s.cliFollowups} trials (${s.cliRecaps} with text, ${s.excludedCliCalls} blocked calls).`,
    line("Total", rows) +
      ` (${s.nonzero} nonzero) · ${s.input} input, ${s.output} output tokens` +
      (s.cost === null ? "" : " · $" + s.cost.toFixed(3) + " CLI estimate"),
  );
  return lines.join("\n");
}

function increasedFailures(before: Trial[], after: Trial[]) {
  const left = countBy(before.flatMap((r) => r.failed));
  const right = countBy(after.flatMap((r) => r.failed));
  return [...right].filter(([key, n]) => n > (left.get(key) ?? 0)).map(([key]) => key);
}

type Comparison = "prompt" | "plugin" | "models" | "workers";
function matchMeta(x: Header, y: Header, mode: Comparison) {
  if (mode !== "models" && (x.model !== y.model || x.effort !== y.effort || x.cli !== y.cli))
    throw new Error("Compare requires the same model, effort and CLI");
  if (x.suite !== y.suite || x.runs !== y.runs || x.cases.length !== y.cases.length)
    throw new Error("Compare requires the same suite, cases and repetitions");
  if (mode === "models" && x.prompt !== y.prompt)
    throw new Error("Model comparisons require the same prompt");
  if (x.plugin !== y.plugin && mode !== "plugin")
    throw new Error(
      "Captain plugin changed. Use --allow-plugin-changes only for an intentional plugin experiment.",
    );
}

function matchWorkers(x: Header, y: Header, mode: Comparison) {
  if (mode === "workers") {
    if (
      x.workers !== "record" ||
      y.workers !== "simulate" ||
      x.prompt !== y.prompt ||
      x.revision !== y.revision
    )
      throw new Error(
        "Worker comparison requires record then simulate at the same prompt and revision",
      );
  } else if ((x.workers ?? "record") !== (y.workers ?? "record"))
    throw new Error("Different worker modes. Use compare-workers to measure simulations.");
}

function match(a: Report, b: Report, mode: Comparison) {
  const x = a.meta,
    y = b.meta;
  matchMeta(x, y, mode);
  matchWorkers(x, y, mode);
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

export function compare(a: Report, b: Report, allowPluginChanges: boolean | "workers" = false) {
  match(
    a,
    b,
    allowPluginChanges === "workers" ? "workers" : allowPluginChanges ? "plugin" : "prompt",
  );
  const x = a.meta,
    y = b.meta;
  const lines = [
    x.model +
      " · " +
      (x.effort ?? "default") +
      " · prompt " +
      x.prompt.slice(0, 12) +
      " → " +
      y.prompt.slice(0, 12) +
      " · plugin " +
      x.plugin.slice(0, 12) +
      " → " +
      y.plugin.slice(0, 12),
    line("Baseline (" + (x.workers ?? "record") + ")", a.rows),
    line("Candidate (" + (y.workers ?? "record") + ")", b.rows),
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

export function matrix(reports: Report[]) {
  const baseline = reports[0];
  if (!baseline || reports.length < 2) throw new Error("Supply at least two complete reports");
  const versions = new Map<string, string>();
  const labels = new Set<string>();
  return reports.map((report) => {
    const { meta, rows } = report;
    if (!meta.effort) throw new Error("Use an explicit effort for every model");
    const label = meta.model + " " + meta.effort;
    if (labels.has(label)) throw new Error("Duplicate condition " + label);
    labels.add(label);
    const provider = meta.model.split("-")[0]!;
    if (versions.has(provider) && versions.get(provider) !== meta.cli)
      throw new Error("CLI version changed for " + provider);
    versions.set(provider, meta.cli);
    match(baseline, report, "models");
    const durations = rows.map((r) => r.elapsedMs).sort((a, b) => a - b);
    const middle = Math.floor(rows.length / 2);
    const medianMs = (durations[middle]! + durations[Math.floor((rows.length - 1) / 2)]!) / 2;
    const cases = meta.cases.map((c) => ({
      id: c.id,
      ...scores(rows.filter((r) => r.id === c.id)),
    }));
    const stable = cases.filter((c) => c.actions === meta.runs).length;
    return {
      model: meta.model,
      workers: meta.workers ?? "record",
      effort: meta.effort,
      cli: meta.cli,
      ...scores(rows),
      medianMs,
      stable,
      cases,
    };
  });
}
