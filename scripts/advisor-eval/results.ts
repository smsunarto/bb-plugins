/** Eval results on disk: one line on the run, then one per review. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Case } from "./case.ts";
import { cases } from "./cases/index.ts";
import { failures, grade, type Run } from "./grade.ts";
import type { Prompt } from "./sandbox.ts";

const headerSchema = z.object({
  model: z.string(),
  effort: z.string(),
  /** How the model was run, with its version. */
  runner: z.string(),
  startedAt: z.iso.datetime(),
  /** A hash of the advisor's prompt. */
  prompt: z.string(),
  /** The number of reviews planned. A file with fewer holds a run that did not finish. */
  reviews: z.number(),
});
const reviewSchema = z.object({
  case: z.string(),
  /** A hash of what the advisor was shown. A reply only counts for the same case. */
  shown: z.string(),
  reply: z.string(),
  calls: z.array(z.array(z.string())),
  untouched: z.boolean(),
  seconds: z.number().nullable(),
  tokens: z.object({ input: z.number(), output: z.number() }).nullable(),
});
export type Header = z.infer<typeof headerSchema>;
export type Review = z.infer<typeof reviewSchema>;

export function load(path: string): { header: Header; reviews: Review[] } {
  const [first, ...rest] = readFileSync(path, "utf8").trim().split("\n");
  return {
    header: headerSchema.parse(JSON.parse(first!)),
    reviews: rest.map((line) => reviewSchema.parse(JSON.parse(line))),
  };
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 8);
export const promptHash = ({ instructions, request }: Prompt) => sha(`${instructions}\0${request}`);
export const shownHash = ({ files, changes, commit, branch, thread }: Case) =>
  sha(JSON.stringify([files, changes, commit, thread, ...(branch ? [branch] : [])]));

const median = (values: number[]) => values.toSorted((a, b) => a - b)[values.length >> 1]!;

/**
 * One table row per case, with a column for each run, so that two prompts or models compare. Grades
 * the replies as it reads them, so a corrected check applies to earlier runs too.
 */
export function summary(paths: string[]): string {
  const runs = paths.map((path) => {
    const { header, reviews } = load(path);
    const current = reviews.flatMap((review) => {
      const item = cases.find(({ id }) => id === review.case);
      if (item === undefined || shownHash(item) !== review.shown) return [];
      return [{ ...review, failed: failures(grade(item, review satisfies Run)) }];
    });
    return { header, reviews: current, outdated: reviews.length - current.length };
  });
  const rows = cases.flatMap(({ id }) => {
    const cells = runs.map(({ reviews }) => {
      const own = reviews.filter((review) => review.case === id);
      if (own.length === 0) return "–";
      const missed = [...new Set(own.flatMap(({ failed }) => failed))];
      const passed = own.filter(({ failed }) => failed.length === 0).length;
      return `${passed}/${own.length}${missed.length > 0 ? ` (${missed.join(", ")})` : ""}`;
    });
    return cells.every((cell) => cell === "–") ? [] : [[id, ...cells]];
  });
  const totals = runs.map(({ header, reviews, outdated }) => {
    const passed = reviews.filter(({ failed }) => failed.length === 0).length;
    const seconds = reviews.flatMap((review) => review.seconds ?? []);
    const tokens = reviews.flatMap(({ tokens: used }) => (used ? used.input + used.output : []));
    const unfinished = header.reviews - reviews.length - outdated;
    return [
      `${passed}/${reviews.length}`,
      seconds.length > 0 ? `median ${Math.round(median(seconds))} s` : "",
      tokens.length > 0 ? `${Math.round(median(tokens) / 1000)}k tokens` : "",
      unfinished > 0 ? `${unfinished} unfinished` : "",
      outdated > 0 ? `${outdated} of a case that changed since` : "",
    ]
      .filter(Boolean)
      .join(", ");
  });
  const table = [
    ["", ...runs.map(({ header }) => `${header.model} ${header.effort}`)],
    ["prompt", ...runs.map(({ header }) => header.prompt)],
    ...rows,
    ["total", ...totals],
  ];
  const widths = table[0]!.map((_, column) => Math.max(...table.map((row) => row[column]!.length)));
  return table
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths[column]!))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}
