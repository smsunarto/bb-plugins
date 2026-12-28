import { z } from "zod";
import { sourceSchema } from "../documents/model.ts";

/** Text and skills kept in two places. MCP duplicates come from the MCP scan instead. */

export const lineHome = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("doc"), id: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("rule"), id: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("file"), source: sourceSchema, path: z.string().min(1) }).strict(),
]);
export type LineHome = z.infer<typeof lineHome>;

const lineSchema = z.object({
  text: z.string(),
  keep: lineHome,
  keepName: z.string(),
  copy: lineHome,
  copyName: z.string(),
});
export type DuplicateLine = z.infer<typeof lineSchema>;

const skillSchema = z.object({
  name: z.string(),
  /** The project's own copy, as a folder such as `.agents/skills/changelog`. */
  directory: z.string(),
  source: sourceSchema,
  /** Lines of SKILL.md that differ; 0 means the same text. */
  differing: z.number(),
  files: z.number(),
});
export type DuplicateSkill = z.infer<typeof skillSchema>;

export const duplicateContracts = {
  /** Lines repeated between the global files and rules. */
  duplicateLines: { input: z.null(), output: z.object({ lines: z.array(lineSchema) }) },
  /** What one checkout repeats from the global files, rules and skills. */
  projectDuplicates: {
    input: sourceSchema,
    output: z.object({ lines: z.array(lineSchema), skills: z.array(skillSchema) }),
  },
  removeLine: {
    input: z.object({ text: z.string().min(1), from: lineHome }).strict(),
    output: z.object({ outcome: z.enum(["removed", "missing", "conflict"]) }),
  },
  removeProjectSkill: {
    input: z.object({ source: sourceSchema, directory: z.string().min(1) }).strict(),
    output: z.null(),
  },
};

/** Shorter lines repeat by chance, such as "Run the tests." */
const MIN_LENGTH = 24;

/** A line as it is compared: no list mark, emphasis or spacing, in lower case. */
export function comparable(line: string): string | null {
  const text = line
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "")
    .replace(/[*_]{1,3}/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length < MIN_LENGTH || /^(?:#|\||<|```|~~~|@)/.test(text)) return null;
  return text.toLowerCase();
}

/** Every comparable line outside code fences, by its compared form, as it is written. */
export function comparableLines(markdown: string): Map<string, string> {
  const lines = new Map<string, string>();
  let fenced = false;
  for (const line of markdown.split("\n")) {
    if (/^\s{0,3}(?:`{3,}|~{3,})/.test(line)) fenced = !fenced;
    else if (!fenced) {
      const key = comparable(line);
      if (key !== null && !lines.has(key))
        lines.set(key, line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim());
    }
  }
  return lines;
}

/** `markdown` without the lines that compare equal to `text`, or null when it has none. */
export function withoutLine(markdown: string, text: string): string | null {
  const wanted = comparable(text);
  let fenced = false;
  const lines = markdown.split("\n");
  const kept = lines.filter((line) => {
    if (/^\s{0,3}(?:`{3,}|~{3,})/.test(line)) fenced = !fenced;
    return fenced || wanted === null || comparable(line) !== wanted;
  });
  if (kept.length === lines.length) return null;
  // A paragraph of one line leaves two blank lines behind; keep one.
  return kept.join("\n").replace(/\n{3,}/g, "\n\n");
}

/** How many lines two texts do not share. */
export function differingLines(a: string, b: string): number {
  const count = (text: string) => {
    const lines = new Map<string, number>();
    for (const line of text.split("\n").map((entry) => entry.trim()))
      if (line !== "") lines.set(line, (lines.get(line) ?? 0) + 1);
    return lines;
  };
  const left = count(a);
  const right = count(b);
  let only = 0;
  let other = 0;
  for (const [line, times] of left) only += Math.max(0, times - (right.get(line) ?? 0));
  for (const [line, times] of right) other += Math.max(0, times - (left.get(line) ?? 0));
  return Math.max(only, other);
}
