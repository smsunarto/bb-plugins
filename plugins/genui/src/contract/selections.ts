import * as z from "zod";
import { isModelState, type ModelState } from "../core/reply/modelState";

/** What one block's visible, opted-in controls hold. `client` and `revision` order a window's updates. */
export const selectionInputSchema = z.strictObject({
  threadId: z.string().min(1).max(128),
  block: z.string().min(1).max(512),
  client: z.string().min(1).max(80),
  revision: z.number().int().positive(),
  values: z.custom<ModelState>(isModelState),
});
export type SelectionInput = z.infer<typeof selectionInputSchema>;

export const selectionSnapshotSchema = selectionInputSchema
  .pick({ block: true, values: true })
  .extend({ updatedAt: z.number() });
export type SelectionSnapshot = z.infer<typeof selectionSnapshotSchema>;
