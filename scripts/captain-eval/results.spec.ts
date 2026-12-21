import { expect, test } from "vitest";
import { writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  COMMUNICATION,
  compare,
  loadReport,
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
    expect(() => compare(baseline, validate({ ...meta, ...change }, rows))).toThrow("same model");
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
