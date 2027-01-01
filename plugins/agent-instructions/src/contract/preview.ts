import { z } from "zod";
import { conditionsSchema, type Unread } from "../core/rules.ts";
import { sourceSchema } from "./documents.ts";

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
