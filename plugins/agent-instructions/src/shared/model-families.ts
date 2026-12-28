import type { Target } from "./targets.ts";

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
