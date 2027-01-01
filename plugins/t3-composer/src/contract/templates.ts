import { defineRpcContract } from "@get-bb/plugin-sdk";
import * as z from "zod";
import { normalizeEntry, type PromptStashEntry } from "../core/templates";

const title = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\r\n]+$/u);
const entry = z.custom<PromptStashEntry>((value) => {
  const parsed = normalizeEntry(value);
  if (!parsed) return false;
  const raw = value as PromptStashEntry;
  return (
    title.safeParse(raw.title).success &&
    Array.isArray(raw.attachments) &&
    Array.isArray(raw.mentions) &&
    parsed.mentions.length === raw.mentions.length &&
    parsed.attachments.length === raw.attachments.length
  );
});
const target = { id: z.string().min(1), revision: z.number().int().nonnegative() };
export const changeSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("save"), entries: z.tuple([entry]) }),
  z.object({ type: z.literal("add"), entries: z.array(entry) }),
  z.object({ type: z.literal("edit"), ...target, title, text: z.string() }),
  z.object({ type: z.literal("delete"), ...target }),
]);
export const imports = z.array(z.object({ title, text: z.string().refine((s) => !!s.trim()) }));
export type TemplateChange = z.infer<typeof changeSchema>;
export type TemplateImport = z.infer<typeof imports>[number];
export const templateContract = defineRpcContract({
  templates: { input: z.null(), output: z.array(entry), tags: () => ["templates"] },
  changeTemplates: { input: changeSchema, output: z.number() },
  importTemplates: { input: imports, output: z.number() },
});
