import type { Rule } from "./rules.ts";

/**
 * Publishes the enabled global instructions, matching rules, and enabled skills
 * into one host's Devin config directory: `<devinDir>/AGENTS.md` links to a
 * read-only content-addressed copy of the composed text, and `<devinDir>/skills/<name>`
 * links to the skill folder in the host's mirror (or the server's source).
 *
 * Devin scans plain files and symlinks alike but has no content-addressed skill
 * tier, so skill links point straight at the synced skill folders. A link whose
 * target lives under this plugin's own folders is ours; anything else belongs
 * to the user and is never touched. Every run derives its work from what is on
 * disk, so a run after a crash at any point converges.
 */

export const DEVIN_PROVIDER_ID = "devin";

function devinRuleMatches(rule: Rule, hostId: string | null): boolean {
  const { when } = rule;
  return (
    rule.enabled &&
    when.models.length === 0 &&
    when.projects.length === 0 &&
    (when.hosts.length === 0 || (hostId !== null && when.hosts.includes(hostId))) &&
    (when.providers.length === 0 || when.providers.includes(DEVIN_PROVIDER_ID))
  );
}

/**
 * The text Devin agents get: enabled docs in order, then enabled rules that
 * match this host and Devin globally, or null when there is nothing to publish.
 */
export function composeDevinAgentsMd(
  docs: readonly { body: string; enabled: boolean }[],
  rules: readonly Rule[],
  hostId: string | null,
): string | null {
  const chunks: string[] = [];
  for (const doc of docs) {
    const body = doc.body.trim();
    if (doc.enabled && body.length > 0) chunks.push(body);
  }
  for (const rule of rules) {
    if (!devinRuleMatches(rule, hostId)) continue;
    const text = rule.instructions.trim();
    if (text.length > 0) chunks.push(text);
  }
  return chunks.length > 0 ? `${chunks.join("\n\n")}\n` : null;
}
