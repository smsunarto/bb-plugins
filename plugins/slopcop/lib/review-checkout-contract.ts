import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const checkoutResource = z.object({
  source: z.string().min(1),
  path: z.string().min(1),
  // Keyed by bb's workspace path key: the driving thread's id (`thr_`), or the
  // environment's (`env_`) when no thread drives it, with `-<attempt>` on a
  // per-attempt key.
  ref: z.string().regex(/^refs\/slopcop\/(env|thr)_[a-zA-Z0-9]+(-[0-9]+)?$/),
});

/**
 * The ref a review worktree pins its PR head with. `pathKey` is stable across
 * create retries, so a retry reuses the ref instead of leaving one behind, and
 * it names the worktree directory, so a follow-up review finds it from the path.
 */
export function reviewRef(pathKey: string): string {
  return `refs/slopcop/${pathKey}`;
}
export const reviewTarget = z.object({
  number: z.number().int().positive(),
  head: z.string().regex(/^[a-f0-9]{40}$/),
  // Optional so environments queued before this field existed still provision.
  base: z
    .string()
    .regex(/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/)
    .optional(),
});
export const reviewCheckoutContract = defineRpcContract({
  resolveSource: {
    input: z.object({ remote: z.string().min(1), preferred: z.string().min(1).nullable() }),
    output: z.object({ source: z.string() }),
  },
  prepare: {
    input: checkoutResource.extend(reviewTarget.shape),
    output: z.object({ path: z.string() }),
  },
  remove: { input: checkoutResource, output: z.object({}) },
  /** Moves an existing review worktree to a newer PR head for a follow-up review. */
  advance: {
    input: checkoutResource.pick({ path: true, ref: true }).extend(reviewTarget.shape),
    output: z.object({ path: z.string() }),
  },
});
