import { z } from "zod";
import { previewUrlSchema } from "./worktree-lifecycle.ts";

/** The most scripts one project keeps; the card lists every one in its menu. */
export const MAX_PROJECT_SCRIPTS = 20;

/** A shell command the thread details card runs in a terminal at the thread's checkout. */
export const projectScriptSchema = z.strictObject({
  id: z.string().min(1).max(64),
  name: z.string().trim().min(1).max(80),
  command: z.string().trim().min(1).max(4000),
  runOnWorktreeCreate: z.boolean().optional(),
  async: z.boolean().optional(),
  stopOnSettle: z.boolean().optional(),
  runOnSettle: z.boolean().optional(),
  previewUrl: previewUrlSchema.optional(),
  autoOpenPreview: z.boolean().optional(),
  /** Present on scripts inherited directly from repo-root `t3.json` without a saved override. */
  source: z.literal("t3.json").optional(),
});
export type ProjectScript = z.output<typeof projectScriptSchema>;

export const projectScriptsInputSchema = z.strictObject({
  projectId: z.string().min(1).max(200),
  environmentId: z.string().min(1).max(200).optional(),
});
export const projectScriptsOutputSchema = z.strictObject({
  scripts: z.array(projectScriptSchema).max(MAX_PROJECT_SCRIPTS),
});
export const saveProjectScriptOutputSchema = projectScriptsOutputSchema.extend({
  /** Nothing is saved any more and t3.json could not be read, so there may be scripts after all. */
  unread: z.literal(true).optional(),
});
/** One change to a project's scripts; the server applies it to the stored list. */
export const projectScriptEditSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("upsert"),
    script: projectScriptSchema,
    /** Where a new script goes, such as Undo restoring a deleted one; omitted appends. */
    index: z.number().int().min(0).max(MAX_PROJECT_SCRIPTS).optional(),
  }),
  z.strictObject({ kind: z.literal("delete"), scriptId: z.string().min(1).max(64) }),
]);
export type ProjectScriptEdit = z.output<typeof projectScriptEditSchema>;
export const saveProjectScriptInputSchema = z.strictObject({
  projectId: z.string().min(1).max(200),
  edit: projectScriptEditSchema,
});

export function projectScriptsKey(projectId: string): string {
  return `project-scripts:${projectId}`;
}
