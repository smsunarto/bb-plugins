import { z } from "zod";
import { sourceSchema } from "./documents.ts";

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
