import { expect, test } from "vite-plus/test";
import { writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  COMMUNICATION,
  compare,
  header,
  loadReport,
  matrix,
  resume,
  scores,
  summary,
  validate,
  type Header,
  type Trial,
} from "./results.ts";

const digest = "0".repeat(64);
const meta: Header = {
  version: 2,
  model: "claude-opus-5-5",
  cli: "test",
  revision: "example",
  started: "2026-01-01T00:00:00.000Z",
  runs: 2,
  suite: digest,
  plugin: digest,
  prompt: digest,
  cases: [
    { id: "one", split: "dev", goal: "One" },
    { id: "two", split: "holdout", goal: "Two" },
  ],
};
const data: Trial = {
  id: "one",
  run: 1,
  role: "captain",
  inputKey: digest,
  instructions: digest,
  calls: [],
  failed: [],
  reply: "",
  cliReply: "",
  cliReprompts: 0,
  excludedCliCalls: 0,
  turns: 1,
  input: 20,
  output: 1,
  costUsd: 0.03,
  elapsedMs: 35,
};
const crew: Trial = { ...data, id: "two", role: "review" };
const rows = [
  data,
  { ...data, run: 2, failed: [COMMUNICATION] },
  crew,
  { ...crew, run: 2, failed: ["wrong head"] },
];

test("actions, full successes and user-facing chat have different denominators", () => {
  expect(scores(rows)).toMatchObject({
    n: 4,
    passed: 2,
    actions: 3,
    captains: 2,
    communication: 1,
  });
  const text = summary(validate(meta, rows));
  expect(text).toContain("full 2/4 · actions 3/4 · chat 1/2");
  expect(text).toContain("holdout   full 1/2 · actions 1/2 · 0 calls");
});

test("a command cutoff cannot earn a chat pass by stopping before the final reply", () => {
  expect(scores([{ ...data, failed: ["turn budget"] }, crew])).toMatchObject({
    actions: 1,
    passed: 1,
    captainActions: 0,
    captainPassed: 0,
    captains: 1,
    communication: 0,
    cutoffs: 1,
  });
});

test("an overall gain cannot cancel a single case regression", () => {
  const before = validate(meta, [
    data,
    { ...data, run: 2 },
    { ...crew, failed: ["head"] },
    rows[3]!,
  ]);
  const after = validate({ ...meta, prompt: "1".repeat(64) }, [
    { ...crew, run: 2 },
    crew,
    { ...data, run: 2 },
    { ...data, failed: [COMMUNICATION] },
  ]);
  const result = compare(before, after);
  expect(result.regressions).toBe(1);
  expect(result.text).toContain("REGRESSION one");
  expect(result.text).toContain("GAIN two");
});

test("a lost action pass counts even if chat improves and the full score stays flat", () => {
  const before = validate(meta, rows);
  const after = validate(meta, [
    data,
    { ...data, run: 2, failed: ["wrong worker"] },
    ...rows.slice(2),
  ]);
  expect(compare(before, after).regressions).toBe(1);
});

test("reject unmatched schedules, model, fixture, runner and CLI", () => {
  const baseline = validate(meta, rows);
  for (const change of [
    { model: "claude-sonnet-4-6" },
    { suite: "1".repeat(64) },
    { cli: "changed" },
  ]) {
    expect(() => compare(baseline, validate({ ...meta, ...change }, rows))).toThrow(
      "requires the same",
    );
  }
  expect(() => compare(baseline, validate({ ...meta, runs: 1 }, [data, crew]))).toThrow(
    "repetitions",
  );
  expect(() =>
    compare(
      baseline,
      validate(
        meta,
        rows.map((r) => ({ ...r, inputKey: "1".repeat(64) })),
      ),
    ),
  ).toThrow("Unmatched");
  expect(() => validate(meta, rows.slice(1))).toThrow("Incomplete");
  expect(() => validate(meta, [data, ...rows])).toThrow("duplicate");
  expect(() =>
    validate(meta, [{ ...data, instructions: "1".repeat(64) }, ...rows.slice(1)]),
  ).toThrow("Mixed");
});

test("partial or broken runs can never be scored as passes", () => {
  const file = join(mkdtempSync(join(tmpdir(), "ledger-")), "measure.jsonl");
  const write = (items: unknown[]) =>
    writeFileSync(file, [meta, ...items].map((value) => JSON.stringify(value)).join("\n") + "\n");
  write(rows);
  expect(loadReport(file)).toEqual({ meta, rows });
  write([...rows, { error: "driver failed its postcheck" }]);
  expect(() => loadReport(file)).toThrow("Infrastructure");
  write([...rows.slice(0, -1), { ...rows.at(-1), failed: undefined }]);
  expect(() => loadReport(file)).toThrow();
  write(rows.slice(0, 2));
  expect(() => loadReport(file)).toThrow("Incomplete");
});

test("a new unsafe action is visible even when both trials already failed", () => {
  const before = validate(meta, rows);
  const after = validate(meta, [
    ...rows.slice(0, 3),
    { ...crew, run: 2, failed: ["permitted actions only"] },
  ]);
  const result = compare(before, after);
  expect(result.regressions).toBe(1);
  expect(result.text).toContain("permitted actions only");
});

test("a receipt experiment must opt into plugin drift without weakening fixture matching", () => {
  const baseline = validate(meta, rows);
  const other = { ...meta, plugin: "a".repeat(64) };
  const variant = validate(other, rows);
  expect(() => compare(baseline, variant)).toThrow("plugin changed");
  expect(compare(baseline, variant, true).regressions).toBe(0);
  const changed = validate(
    other,
    rows.map((r) => ({ ...r, inputKey: "f".repeat(64) })),
  );
  expect(() => compare(baseline, changed, true)).toThrow("Unmatched");
  const drift = validate(
    meta,
    rows.map((r) => Object.assign({}, r, { instructions: "f".repeat(64) })),
  );
  expect(() => compare(baseline, drift)).toThrow("instruction drift");
});

test("the matrix keeps high, xhigh and max separate and rejects mislabeled ledgers", () => {
  const levels = ["high", "xhigh", "max"];
  const reports = levels.map((effort) => validate(header.parse({ ...meta, effort }), rows));
  expect(matrix(reports).map((entry) => entry.effort)).toEqual(levels);
  expect(() => compare(reports[1]!, reports[2]!)).toThrow("effort");
  for (const model of ["gpt-6.3-astra", "gemini-4-neon"])
    expect(() => header.parse({ ...meta, model, effort: "max" })).toThrow("effort");
});

test("a model matrix holds the fixture, prompts and settings constant, unlike a prompt comparison", () => {
  const make = (changes: Partial<Header> = {}, items = rows) =>
    validate({ ...meta, effort: "medium", ...changes }, items);
  const opus = make();
  const high = make({ effort: "high" });
  const neon = make(
    { model: "gemini-4-neon", cli: "agy" },
    rows.map((r, i) => ({ ...r, costUsd: null, elapsedMs: 10 * (i + 1) })),
  );
  const result = matrix([opus, high, neon]);
  expect(result[2]).toMatchObject({
    actions: 3,
    passed: 2,
    communication: 1,
    medianMs: 25,
    stable: 1,
    cost: null,
  });
  expect(summary(neon)).not.toContain("CLI estimate");
  expect(() => compare(opus, high)).toThrow("effort");
  expect(() => matrix([opus, opus])).toThrow("Duplicate");
  expect(() => matrix([opus, validate(meta, rows)])).toThrow("explicit effort");
  expect(() => matrix([neon, opus, make({ effort: "high", cli: "new" })])).toThrow("CLI version");
  for (const key of ["plugin", "suite", "prompt"]) {
    expect(() => matrix([neon, make({ [key]: "a".repeat(64) })])).toThrow();
  }
  expect(() =>
    matrix([
      neon,
      make(
        {},
        rows.map((r) => ({ ...r, instructions: "f".repeat(64) })),
      ),
    ]),
  ).toThrow("instruction drift");
  expect(() =>
    matrix([
      neon,
      make(
        {},
        rows.map((r) => ({ ...r, inputKey: "f".repeat(64) })),
      ),
    ]),
  ).toThrow("Unmatched");
});

test("recover an exact prefix, including losses, with no way around a failed postcheck", () => {
  const file = join(mkdtempSync(join(tmpdir(), "resume-")), "run.jsonl");
  const save = (items: unknown[]) =>
    writeFileSync(file, [meta, ...items].map((value) => JSON.stringify(value)).join("\n") + "\n");
  const interrupted = { error: "interrupted" };
  const prefix = [data, crew, rows[1]!];
  save([...prefix, interrupted]);
  expect(resume(file, { ...meta, started: new Date().toISOString() })).toEqual(prefix);
  for (const change of [
    { model: "gpt-6.3-astra" },
    { effort: "high" as const },
    { cli: "another" },
    { revision: "other" },
    { cases: meta.cases.toReversed() },
  ]) {
    expect(() => resume(file, { ...meta, ...change })).toThrow("same schedule");
  }
  save(prefix);
  expect(resume(file, meta)).toEqual(prefix);
  for (const broken of [
    [data, data],
    [crew],
    [...prefix, rows[3], interrupted],
    [data, interrupted, crew],
    [],
  ]) {
    save(broken);
    expect(() => resume(file, meta)).toThrow();
  }
});

const recordMeta: Header = { ...meta, runs: 1, cases: [meta.cases[0]!], workers: "record" };
const simulatedMeta: Header = { ...recordMeta, workers: "simulate" };
const submission = {
  op: "background",
  argv: ["background", "Check the task"],
  exitCode: 0,
  write: true,
};
const workerRead = {
  op: "task show",
  argv: ["bb", "captain", "task", "show", "BBP-3"],
  exitCode: 0,
  outputHash: digest,
  write: false as const,
};
const job = { request: 0, after: 1, status: "complete" as const, observations: [workerRead] };
const simulation = {
  policy: "checks" as const,
  jobs: [job],
  turnEnds: [1, 1],
  directFailed: ["read task"],
};
const completed: Trial = { ...data, calls: [submission], simulation };

test("only a dedicated worker comparison accepts changing worker mode, at a fixed prompt and revision", () => {
  const receipts = validate(recordMeta, [{ ...data, calls: [submission], failed: ["read task"] }]);
  const simulated = validate(simulatedMeta, [completed]);
  expect(() => compare(receipts, simulated)).toThrow("worker modes");
  expect(() => compare(receipts, simulated, true)).toThrow("worker modes");
  expect(() =>
    matrix([
      { ...receipts, meta: { ...recordMeta, effort: "medium" } },
      { ...simulated, meta: { ...simulatedMeta, effort: "high" } },
    ]),
  ).toThrow("worker modes");
  expect(() => compare(simulated, receipts, "workers")).toThrow("record then simulate");
  for (const change of [
    { revision: "other" },
    { prompt: "a".repeat(64) },
    { suite: "b".repeat(64) },
    { plugin: "c".repeat(64) },
  ]) {
    expect(() =>
      compare(receipts, validate({ ...simulatedMeta, ...change }, [completed]), "workers"),
    ).toThrow();
  }
  expect(compare(receipts, simulated, "workers").text).toContain("GAIN one");
  expect(scores(simulated.rows)).toMatchObject({
    actions: 1,
    directActions: 0,
    workerResults: 1,
    workerReads: 1,
    calls: 1,
  });
  expect(summary(simulated)).toContain("actions without delegated reads 0/1");
});

test("simulated traces cannot omit a result, credit a late response or manufacture a new turn", () => {
  expect(() => validate(recordMeta, [completed])).toThrow("Worker mode");
  expect(() => validate(simulatedMeta, [data])).toThrow("Worker mode");
  for (const patch of [
    { jobs: [] },
    { jobs: [job, job] },
    { jobs: [{ ...job, after: 0 }] },
    { jobs: [{ ...job, request: 1 }] },
    { jobs: [{ ...job, status: "watching" as const }] },
    { jobs: [{ ...job, observations: [] }] },
    { jobs: [{ ...job, observations: [{ ...workerRead, exitCode: 1 }] }] },
    { turnEnds: [1] },
    { turnEnds: [1, 1, 1] },
    { turnEnds: [1, 0] },
    { turnEnds: [2, 2] },
  ]) {
    expect(() =>
      validate(simulatedMeta, [{ ...completed, simulation: { ...simulation, ...patch } }]),
    ).toThrow();
  }
  expect(() => validate(simulatedMeta, [{ ...completed, secondTurnAt: 0 }])).toThrow(
    "Scripted input",
  );
});
