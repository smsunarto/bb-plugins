import { defineRpcContract } from "@get-bb/plugin-sdk";
import * as z from "zod";

export const SCOTT_SECRETS_PLUGIN_ID = "scott-secrets";

export const storedEphemeralSecretSchema = z.object({
  name: z.string(),
  filePath: z.string(),
  expiresAt: z.number(),
});
export type StoredEphemeralSecret = z.infer<typeof storedEphemeralSecretSchema>;

/**
 * This plugin's copy of `storeEphemeralSecrets` in `plugins/scott-secrets/src/server/server.ts`,
 * since plugins do not import each other. The server enforces strict `variableNameSchema` and
 * single-line secret validation at the boundary; keeping this client mirror to basic Zod
 * shapes avoids pulling extra Zod validator modules into the composer bundle.
 */
export const scottSecretsEphemeralContract = defineRpcContract({
  storeEphemeralSecrets: {
    input: z.object({
      threadId: z.string().optional(),
      environmentId: z.string().optional(),
      hostId: z.string().optional(),
      projectId: z.string().optional(),
      secrets: z.array(
        z.object({
          name: z.string(),
          value: z.string(),
        }),
      ),
    }),
    output: z.object({
      stored: z.array(storedEphemeralSecretSchema),
    }),
  },
});
