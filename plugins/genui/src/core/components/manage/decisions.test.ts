import { describe, expect, it } from "vite-plus/test";
import type { Value } from "../../language/types";
import {
  acceptEdits,
  applyEdits,
  decisionMessage,
  estimateTask,
  estimateTotals,
  formatQuantity,
  nudgeWeight,
  numberList,
  parseQuantity,
  planMessage,
  planTotal,
  readDecision,
  readEstimate,
  readPlan,
  weightMax,
  weightStep,
  Z80,
  Z90,
  type DecisionModel,
} from "./decisions";

const STEPS = readPlan([
  {
    title: "Add the limiter",
    files: ["web/limiter.ts", "server.ts:42"],
    risk: "low",
    estimate: "2h",
  },
  { title: "Wire it into Photon", estimate: "30 min" },
  { title: "Migrate the old rows", risk: "high", estimate: "1d", optional: true },
  { title: "Document it", estimate: "1 h" },
]).steps;

describe("readPlan", () => {
  it("reads steps, files with lines, risks and estimates; bare strings are titles; untitled items (streaming) are skipped", () => {
    const { steps, error } = readPlan([
      { title: "A", files: "core/data.ts:12:3", risk: "Med", estimate: "~1.5 d", detail: "why" },
      "B",
      { detail: "still streaming" },
      {
        title: "C",
        files: [{ path: "ui/render.tsx", line: 7 }, "", "README.md"],
        risk: "extreme",
        estimate: "half a day",
      },
    ]);
    expect(error).toBeNull();
    expect(steps.map((step) => step.title)).toEqual(["A", "B", "C"]);
    expect(steps[0]).toMatchObject({
      files: [{ path: "core/data.ts", line: 12 }],
      risk: "medium",
      amount: { value: 1.5, unit: "d" },
      detail: "why",
    });
    expect(steps[1]).toMatchObject({
      files: [],
      risk: null,
      estimate: null,
      amount: null,
      optional: false,
    });
    expect(steps[2]).toMatchObject({
      files: [
        { path: "ui/render.tsx", line: 7 },
        { path: "README.md", line: null },
      ],
      risk: null,
      estimate: "half a day",
      amount: null,
    });
  });
});

describe("planMessage", () => {
  it("names the steps to do and the skipped ones with their titles", () => {
    expect(planMessage(STEPS, [true, true, false, true])).toBe(
      "Go ahead with steps 1, 2 and 4. Skip 3 (Migrate the old rows).",
    );
    expect(planMessage(STEPS, [true, false, false, true])).toBe(
      "Go ahead with steps 1 and 4. Skip 2 (Wire it into Photon) and 3 (Migrate the old rows).",
    );
    expect(planMessage(STEPS, [false, false, true, false])).toBe(
      "Go ahead with step 3. Skip 1 (Add the limiter), 2 (Wire it into Photon) and 4 (Document it).",
    );
  });

  it("reads runs of three or more steps as ranges", () => {
    expect(numberList([1, 2, 4])).toBe("1, 2 and 4");
    expect(numberList([1, 2, 3, 4, 6, 8, 9, 10])).toBe("1–4, 6 and 8–10");
    expect(numberList([5])).toBe("5");
    expect(numberList([])).toBe("");
  });
});

describe("planTotal", () => {
  it("counts unparsed estimates and refuses to add points to hours", () => {
    const steps = readPlan([
      { title: "a", estimate: "3 pts" },
      { title: "b", estimate: "2h" },
      { title: "c", estimate: "a while" },
      { title: "d" },
    ]).steps;
    expect(planTotal(steps, [true, true, true, true])).toEqual({
      total: null,
      unparsed: 1,
      mixed: true,
    });
    expect(planTotal(steps, [true, false, true, true])).toEqual({
      total: { value: 3, unit: "pts" },
      unparsed: 1,
      mixed: false,
    });
    expect(planTotal(steps, [false, false, false, false])).toEqual({
      total: null,
      unparsed: 0,
      mixed: false,
    });
  });

  it("parses the estimate spellings agents write", () => {
    expect(parseQuantity("45m")).toEqual({ value: 45, unit: "m" });
    expect(parseQuantity("2 hrs")).toEqual({ value: 2, unit: "h" });
    expect(parseQuantity("1 week")).toEqual({ value: 1, unit: "w" });
    expect(parseQuantity("5 SP")).toEqual({ value: 5, unit: "pts" });
    expect(parseQuantity(4)).toEqual({ value: 4, unit: "" });
    expect(parseQuantity("2-3h")).toBeNull();
    expect(parseQuantity("3 apples")).toBeNull();
    expect(parseQuantity(-1)).toBeNull();
    expect(formatQuantity({ value: 1, unit: "pts" })).toBe("1 pt");
  });
});

describe("readDecision and rankOptions", () => {
  const criteria: Value = [
    "Throughput",
    { name: "Ops cost", weight: 2, note: "we are two people" },
    { name: "Ecosystem", weight: 1 },
  ];
  const read = readDecision(
    [
      { name: "BullMQ", scores: [4, 4, 5], pros: ["Redis we already run"], cons: "Redis memory" },
      { name: "Kafka", scores: { throughput: 5, "Ops cost": 1, Ecosystem: 5 } },
      { name: "SQS", scores: [3, 5, 3] },
    ],
    criteria,
  );
  if (!read.ok) throw new Error(read.error);
  const model: DecisionModel = read.model;

  it("sends the choice, with the user's weights when they changed any", () => {
    expect(decisionMessage(model, 0, [1, 2, 1])).toBe("Go with BullMQ.");
    expect(decisionMessage(model, 1, [3, 0, 1.25])).toBe(
      "Go with Kafka. My weights: Throughput 3, Ops cost 0, Ecosystem 1.25.",
    );
  });

  it("counts missing scores as 0 and explains bad input", () => {
    const result = readDecision(
      [
        { name: "A", scores: [4] },
        { name: "B", scores: { Speed: "x", Colour: 3 } },
        { name: "C", scores: [1, 2, 3] },
      ],
      [{ name: "Speed", weight: -1 }, "Cost"],
    );
    if (!result.ok) throw new Error(result.error);
    expect(result.model.options.map((option) => option.scores)).toEqual([
      [4, null],
      [null, null],
      [1, 2],
    ]);
    expect(result.model.issues).toEqual([
      "Weight -1 for Speed isn't a number of 0 or more; using 1.",
      "B: score x for Speed isn't a number of 0 or more.",
      "B scores “Colour”, which isn't a criterion.",
      "C has 3 scores for 2 criteria; the extra ones are ignored.",
      "3 scores are missing and count as 0.",
    ]);
  });

  it("steps weights on a grid that fits how they were written", () => {
    expect(weightStep([1, 2, 1])).toBe(1);
    expect(weightMax([1, 2, 1])).toBe(10);
    expect(weightStep([30, 50, 20])).toBe(5);
    expect(weightMax([30, 50, 20])).toBe(100);
    expect(weightStep([0.5, 0.3, 0.2])).toBe(0.05);
    expect(weightMax([0.5, 0.3, 0.2])).toBe(1);
    expect(nudgeWeight(0.3, 1, 0.05, 1)).toBe(0.35);
    expect(nudgeWeight(0, -1, 1, 10)).toBe(0);
    expect(nudgeWeight(10, 1, 1, 10)).toBe(10);
  });
});

describe("Estimate (PERT)", () => {
  it("reads tasks, numbers as text and the usual field aliases", () => {
    expect(
      readEstimate([
        { title: "API", low: 2, likely: "3", high: 6 },
        { name: "UI", optimistic: 1, pessimistic: 4 },
        "Docs",
      ]).tasks,
    ).toEqual([
      { title: "API", low: 2, likely: 3, high: 6 },
      { title: "UI", low: 1, likely: null, high: 4 },
      { title: "Docs", low: null, likely: null, high: null },
    ]);
    expect(readEstimate({}).error).toBe("Estimate needs a list of tasks");
  });

  it("explains invalid rows", () => {
    expect(estimateTask({ title: "a", low: 5, likely: null, high: 3 }).error).toBe(
      "low 5 is above high 3",
    );
    expect(estimateTask({ title: "a", low: 1, likely: 9, high: 3 }).error).toBe(
      "likely 9 is outside 1–3",
    );
    expect(estimateTask({ title: "a", low: null, likely: null, high: 3 }).error).toBe("needs low");
    expect(estimateTask({ title: "a", low: null, likely: null, high: null }).error).toBe(
      "needs low and high",
    );
    expect(estimateTask({ title: "a", low: -1, likely: null, high: 3 }).error).toBe(
      "estimates can't be negative",
    );
  });

  it("adds means and variances, P50/P80/P90 from the normal approximation, invalid rows left out", () => {
    const totals = estimateTotals(
      [
        { title: "a", low: 2, likely: 3, high: 6 },
        { title: "b", low: 1, likely: 2, high: 9 },
        { title: "c", low: 4, likely: 5, high: 12 },
        { title: "bad", low: 9, likely: null, high: 1 },
      ].map(estimateTask),
    );
    const sd = Math.sqrt((4 / 6) ** 2 + (8 / 6) ** 2 + (8 / 6) ** 2);
    const mean = 20 / 6 + 18 / 6 + 36 / 6;
    expect(totals.count).toBe(3);
    expect(totals.excluded).toBe(1);
    expect(totals.low).toBe(7);
    expect(totals.high).toBe(27);
    expect(totals.mean).toBeCloseTo(mean, 10);
    expect(totals.sd).toBeCloseTo(sd, 10);
    expect(totals.p50).toBeCloseTo(mean, 10);
    expect(totals.p80).toBeCloseTo(mean + Z80 * sd, 10);
    expect(totals.p90).toBeCloseTo(mean + Z90 * sd, 10);
    // By hand: mean 74/6 ≈ 12.33, σ = √(4/9 + 16/9 + 16/9) = 2, P90 ≈ 12.33 + 1.28 × 2.
    expect(totals.sd).toBeCloseTo(2, 10);
    expect(totals.p90).toBeCloseTo(14.9, 2);
  });

  it("applies the user's inline edits and accepts only well-formed stored edits", () => {
    const tasks = readEstimate([
      { title: "a", low: 1, likely: 2, high: 3 },
      { title: "b", low: 1, high: 3 },
    ]).tasks;
    expect(applyEdits(tasks, { "0": { likely: null, high: 5 }, "1": { low: 2 } })).toEqual([
      { title: "a", low: 1, likely: null, high: 5 },
      { title: "b", low: 2, likely: null, high: 3 },
    ]);
    expect(acceptEdits({ "0": { low: 2 } })).toEqual({ "0": { low: 2 } });
    expect(acceptEdits({ "0": { low: "x" } })).toBeNull();
    expect(acceptEdits({ "0": { mean: 2 } })).toBeNull();
    expect(acceptEdits([1])).toBeNull();
  });
});
