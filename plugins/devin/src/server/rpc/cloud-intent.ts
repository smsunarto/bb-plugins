import { z } from "zod";
import type { TargetsContext } from "../lib/targets.ts";

/** `expiresInMs` is relative, so a client whose clock differs from the server's still counts down right. */
export const cloudIntentSchema = z
  .object({
    armed: z.boolean(),
    expiresInMs: z.number().int().nonnegative().nullable(),
    native: z.literal(true).optional(),
  })
  .strict();

export const cloudIntentContract = {
  input: z.null(),
  output: cloudIntentSchema,
};

export function readCloudIntent(ctx: TargetsContext): z.input<typeof cloudIntentSchema> {
  const remaining = ctx.targets.cloudIntentRemainingMs();
  return { armed: remaining !== null, expiresInMs: remaining };
}

export async function cloudIntent(
  ctx: TargetsContext,
): Promise<z.input<typeof cloudIntentContract.output>> {
  return readCloudIntent(ctx);
}
