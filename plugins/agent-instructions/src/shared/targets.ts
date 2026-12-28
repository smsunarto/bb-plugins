import { z } from "zod";

const targetSchema = z.object({ id: z.string(), name: z.string() });

/** The fields bb draws a machine's icon from. */
const hostSchema = targetSchema.extend({
  connected: z.boolean(),
  kind: z.enum(["cloud", "desktop", "laptop", "server"]).nullable(),
  os: z
    .object({
      family: z.enum(["linux", "macos", "other", "windows"]),
      id: z.string().nullable(),
      idLike: z.array(z.string()),
    })
    .nullable(),
});

/** Everything a rule can be scoped to that bb knows about right now. */
export const targetsSchema = z.object({
  hosts: z.array(hostSchema),
  providers: z.array(targetSchema),
  projects: z.array(targetSchema),
});

export type Target = z.infer<typeof targetSchema>;
export type HostTarget = z.infer<typeof hostSchema>;
export type Targets = z.infer<typeof targetsSchema>;

/** One agent's models, read apart from the targets because an agent can be slow to list them. */
export const modelsSchema = z.object({ models: z.array(targetSchema) });
