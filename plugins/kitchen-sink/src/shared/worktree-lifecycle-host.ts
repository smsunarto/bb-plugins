import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { devServerSchema, MAX_DEV_SERVERS } from "./worktree-lifecycle.ts";

/** Server <-> checkout-host RPC contract (imported by server and host entries only). */
export const kitchenSinkHostContract = defineRpcContract({
  probeDevServers: {
    input: z.strictObject({
      paths: z.array(z.string().min(1).max(4096)).min(1).max(16),
    }),
    output: z.strictObject({
      servers: z.array(devServerSchema).max(MAX_DEV_SERVERS),
    }),
  },
  stopDevServer: {
    input: z.strictObject({
      paths: z.array(z.string().min(1).max(4096)).min(1).max(16),
      port: z.number().int().min(1).max(65535),
      pid: z.number().int().min(1).optional(),
    }),
    output: z.strictObject({
      stopped: z.boolean(),
      port: z.number().int().min(1).max(65535),
    }),
  },
});
export type KitchenSinkHostContract = typeof kitchenSinkHostContract;
