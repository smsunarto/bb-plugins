import { z } from "zod";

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
 * What a rule can be scoped to. Every field is an allow-list: empty matches
 * anything, otherwise the session must match one entry. Fields combine with
 * AND, so `{ hosts: [mac], providers: [codex] }` means Codex on the Mac.
 */
export const conditionsSchema = z
  .object({
    /** Host ids. */
    hosts: z.array(z.string().min(1)),
    /** Provider ids, such as `codex` or `claude-code`. */
    providers: z.array(z.string().min(1)),
    /** Model globs, such as `claude-opus-*`. `*` matches any run of characters. */
    models: z.array(z.string().trim().min(1).max(200)),
    /** Project ids. */
    projects: z.array(z.string().min(1)),
  })
  .strict();

export const ruleSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().max(80),
    enabled: z.boolean(),
    instructions: z.string().max(MAX_INSTRUCTIONS_LENGTH),
    when: conditionsSchema,
  })
  .strict();

export const rulesSchema = z
  .array(ruleSchema)
  .refine(
    (rules) => new Set(rules.map((rule) => rule.id.toLowerCase())).size === rules.length,
    "rule ids must be unique",
  );

/**
 * The stored rules. Every write bumps `revision`, so a whole-list save from a
 * stale editor can be refused instead of deleting rules it never saw.
 */
export const rulesStateSchema = z.object({
  revision: z.number().int().nonnegative(),
  rules: rulesSchema,
  /** Why publishing and mirror sync are blocked, when they are; rules may still be served. */
  blocked: z.string().optional(),
  /** Set while edits are refused too: the rules are served read-only. */
  readOnly: z.boolean().optional(),
});

/** `saved: false` means the save was based on an old revision. The state is current. */
export const saveResultSchema = rulesStateSchema.extend({ saved: z.boolean() });

export type RulesState = z.infer<typeof rulesStateSchema>;

export type Conditions = z.infer<typeof conditionsSchema>;
export type Rule = z.infer<typeof ruleSchema>;

/** The parts of a thread's agent configuration that rules can match. */
export type Session = {
  /** `null` for a thread whose agent runs in the bb server, such as bb's harness. */
  host: { id: string } | null;
  provider: { id: string; model: string };
  project: { id: string };
};

export const ANYWHERE: Conditions = { hosts: [], providers: [], models: [], projects: [] };

/**
 * `*` matches any run of characters, case-insensitively. Linear backtracking
 * to the last `*` only, so no pattern can stall the thread-start path.
 */
export function globMatches(pattern: string, value: string): boolean {
  const glob = pattern.trim().toLowerCase();
  const text = value.toLowerCase();
  let g = 0;
  let t = 0;
  let star = -1;
  let resume = 0;
  while (t < text.length) {
    if (glob[g] === "*") {
      star = g++;
      resume = t;
    } else if (g < glob.length && glob[g] === text[t]) {
      g++;
      t++;
    } else if (star !== -1) {
      g = star + 1;
      t = ++resume;
    } else {
      return false;
    }
  }
  while (glob[g] === "*") g++;
  return g === glob.length;
}

function allows(list: readonly string[], test: (entry: string) => boolean): boolean {
  return list.length === 0 || list.some(test);
}

export function ruleMatches(rule: Rule, session: Session): boolean {
  const { when } = rule;
  return (
    rule.enabled &&
    rule.instructions.trim().length > 0 &&
    // A thread with no host matches only rules that name no host.
    allows(when.hosts, (id) => id === session.host?.id) &&
    allows(when.providers, (id) => id === session.provider.id) &&
    allows(when.models, (glob) => globMatches(glob, session.provider.model)) &&
    allows(when.projects, (id) => id === session.project.id)
  );
}

/** The instructions an agent in `session` receives, in rule order. */
export function compose(rules: readonly Rule[], session: Session): string | null {
  const text = rules
    .filter((rule) => ruleMatches(rule, session))
    .map((rule) => rule.instructions.trim())
    .join("\n\n");
  return text.length > 0 ? text : null;
}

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
