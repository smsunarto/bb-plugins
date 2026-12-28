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

/** Words that name a maker, a size or a mode in many ids, so they pick out no family. */
const GENERIC = new Set(
  "claude gpt gemini openai anthropic google model models latest preview alias default auto fast mini low medium high xhigh max thinking reasoning instruct chat code codex pro".split(
    " ",
  ),
);

/** Words such as `opus` or `sol` that at least two of `models` share. */
export function modelFamilies(models: readonly Target[]): string[] {
  const uses = new Map<string, number>();
  for (const id of new Set(models.map((model) => model.id.toLowerCase())))
    for (const word of new Set(id.replace(/\[[^\]]*\]$/, "").split(/[^a-z0-9]+/)))
      if (/^[a-z]{3,}$/.test(word) && !GENERIC.has(word)) uses.set(word, (uses.get(word) ?? 0) + 1);
  return [...uses]
    .filter(([, count]) => count > 1)
    .map(([word]) => word)
    .sort();
}
