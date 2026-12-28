import type { Rule } from "./rules.ts";

// What the app uses of rules. It imports no schema, which would put all of zod in its bundle.

/** bb truncates the text one plugin's `configure` returns past this length. */
export const CONFIGURE_INSTRUCTIONS_MAX_CHARS = 32768;

/**
 * The budget for composed rule text. Rules come first in what this plugin hands
 * `configure`, and it contributes no `contributeInstructions` section, so they
 * get the whole configure cap. The global docs are published to bb's user tier
 * as `<dataDir>/AGENTS.md` (catalog/publish.ts) and do not count against it.
 */
export const MAX_INSTRUCTIONS_LENGTH = CONFIGURE_INSTRUCTIONS_MAX_CHARS;

/**
 * Providers whose rules can together pass bb's cap, with the longest text
 * `compose` could give them. Host, model, and project scope are ignored, so
 * this is an upper bound. `provider: null` means every provider.
 */
export function overflowingProviders(
  rules: readonly Rule[],
): { provider: string | null; characters: number }[] {
  const live = rules.filter((rule) => rule.enabled && rule.instructions.trim().length > 0);
  const length = (allows: (rule: Rule) => boolean) =>
    live
      .filter(allows)
      .map((rule) => rule.instructions.trim())
      .join("\n\n").length;
  const anywhere = length((rule) => rule.when.providers.length === 0);
  if (anywhere > MAX_INSTRUCTIONS_LENGTH) return [{ provider: null, characters: anywhere }];
  const results: { provider: string | null; characters: number }[] = [];
  for (const provider of new Set(live.flatMap((rule) => rule.when.providers))) {
    const characters = length(
      (rule) => rule.when.providers.length === 0 || rule.when.providers.includes(provider),
    );
    if (characters > MAX_INSTRUCTIONS_LENGTH) results.push({ provider, characters });
  }
  return results;
}

export function newRuleId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return `rule_${Array.from(bytes, (byte) => (byte % 36).toString(36)).join("")}`;
}
