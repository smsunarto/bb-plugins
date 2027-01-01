// Keep the editor's runtime imports independent of the server's validation schemas.
import type { Rule } from "./rules.ts";
import type { Target } from "./targets.ts";

/**
 * The budget for composed rule text. Rules come first in what this plugin hands
 * `configure`, and it contributes no `contributeInstructions` section, so they
 * get the whole configure cap. The global docs are published to bb's user tier
 * as `<dataDir>/AGENTS.md` (catalog/publish.ts) and do not count against it.
 */
export const MAX_INSTRUCTIONS_LENGTH = 32768;
export const RULE_SEPARATOR = "\n\n";

// Count the separator only between non-empty pieces, as compose does.
const joinedLength = (left: number, right: number) =>
  left === 0 ? right : left + RULE_SEPARATOR.length + right;

/**
 * Providers whose rules can together pass bb's cap, with the longest text
 * `compose` could give them. Host, model, and project scope are ignored, so
 * this is an upper bound. `provider: null` means every provider.
 */
export function overflowingProviders(
  rules: readonly Rule[],
): { provider: string | null; characters: number }[] {
  // Accumulate lengths once instead of composing the full text for each provider.
  let anywhere = 0;
  const scoped = new Map<string, number>();
  for (const rule of rules) {
    if (!rule.enabled) continue;
    const size = rule.instructions.trim().length;
    if (size === 0) continue;
    if (rule.when.providers.length === 0) {
      anywhere = joinedLength(anywhere, size);
      continue;
    }
    for (const provider of new Set(rule.when.providers))
      scoped.set(provider, joinedLength(scoped.get(provider) ?? 0, size));
  }
  if (anywhere > MAX_INSTRUCTIONS_LENGTH) return [{ provider: null, characters: anywhere }];
  const results: { provider: string | null; characters: number }[] = [];
  for (const [provider, size] of scoped) {
    const characters = joinedLength(anywhere, size);
    if (characters > MAX_INSTRUCTIONS_LENGTH) results.push({ provider, characters });
  }
  return results;
}

export function newRuleId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return `rule_${Array.from(bytes, (byte) => (byte % 36).toString(36)).join("")}`;
}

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
