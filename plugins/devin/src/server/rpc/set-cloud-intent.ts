import { z } from "zod";
import type { TargetsContext } from "../lib/targets.ts";
import { cloudIntentSchema, readCloudIntent } from "./cloud-intent.ts";

export const setCloudIntentContract = {
  input: z.object({ armed: z.boolean() }).strict(),
  output: cloudIntentSchema,
};

export async function setCloudIntent(
  ctx: TargetsContext,
  { armed }: z.output<typeof setCloudIntentContract.input>,
): Promise<z.input<typeof setCloudIntentContract.output>> {
  ctx.targets.setCloudArmed(armed);
  return readCloudIntent(ctx);
}
