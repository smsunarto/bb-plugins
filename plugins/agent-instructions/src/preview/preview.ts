import { z } from "zod";
import { sourceSchema } from "../documents/model.ts";
import { conditionsSchema, type Unread } from "../shared/rules.ts";

/** What one agent reads before the first message, in the order bb and the agent give it. */

export const previewInput = z
  .object({
    provider: z.string().min(1),
    hostId: z.string().min(1),
    /** Null means any model, so a rule for some models is listed as not read. */
    model: z.string().min(1).nullable(),
    /** The checkout, or null for no project. */
    source: sourceSchema.nullable(),
  })
  .strict();
export type PreviewInput = z.infer<typeof previewInput>;

const itemSchema = z.object({
  id: z.string(),
  /** Null for text before the first heading. */
  name: z.string().nullable(),
  text: z.string(),
  /** The page that edits it. */
  subPath: z.string().nullable(),
  when: conditionsSchema.nullable(),
});
export type PreviewItem = z.infer<typeof itemSchema>;

const sectionSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** The section exactly as the agent gets it; the items are the same text in parts. */
  raw: z.string(),
  items: z.array(itemSchema),
  /** Why this part could not be read, or what it leaves out. */
  note: z.string().nullable(),
});
export type PreviewSection = z.infer<typeof sectionSchema>;

export const previewSchema = z.object({
  sections: z.array(sectionSchema),
  notRead: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      subPath: z.string(),
      why: z.enum([
        "off",
        "empty",
        "host",
        "provider",
        "model",
        "project",
      ]) satisfies z.ZodType<Unread>,
      when: conditionsSchema.nullable(),
    }),
  ),
});
export type Preview = z.infer<typeof previewSchema>;

export const previewContracts = { preview: { input: previewInput, output: previewSchema } };

/** Splits Markdown at its top headings, ignoring `#` lines inside code fences. */
export function splitHeadings(markdown: string): { name: string | null; text: string }[] {
  const lines = markdown.split("\n");
  let fence: string | null = null;
  const heads: { line: number; level: number; name: string }[] = [];
  for (const [line, text] of lines.entries()) {
    const mark = /^\s{0,3}(`{3,}|~{3,})/.exec(text)?.[1];
    if (mark !== undefined) {
      if (fence === null) fence = mark;
      else if (mark[0] === fence[0] && mark.length >= fence.length) fence = null;
      continue;
    }
    const head = fence === null ? /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(text) : null;
    if (head) heads.push({ line, level: head[1]!.length, name: head[2]! });
  }
  // A lone H1 is the document's title, so its H2s are the parts.
  const levels = heads.map(({ level }) => level).sort((a, b) => a - b);
  const top = levels.length > 1 && levels[0] !== levels[1] ? levels[1] : levels[0];
  const cuts = heads.filter(({ level }) => top !== undefined && level <= top);
  const parts: { name: string | null; text: string }[] = [];
  const before = lines
    .slice(0, cuts[0]?.line ?? lines.length)
    .join("\n")
    .trim();
  if (before !== "") parts.push({ name: null, text: before });
  for (const [index, { line, name }] of cuts.entries()) {
    const text = lines
      .slice(line + 1, cuts[index + 1]?.line)
      .join("\n")
      .trim();
    parts.push({ name, text });
  }
  return parts;
}
