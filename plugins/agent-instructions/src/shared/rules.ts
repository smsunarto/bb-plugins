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
    /** A model family, such as `opus` or `sol`, or one model's id, such as `claude-opus-5-6`. */
    models: z.array(
      z
        .string()
        .trim()
        .min(1)
        .max(200)
        .refine((entry) => !entry.includes("*"), "name a model family or a model, not a pattern"),
    ),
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

/** Why a rule does not reach a session: the first condition that fails, or null when it does. */
export type Unread = "off" | "empty" | "host" | "provider" | "model" | "project";

/** Two rules with the same name, text, state and conditions. */
export const sameRule = (a: Rule, b: Rule): boolean =>
  JSON.stringify(ruleSchema.parse(a)) === JSON.stringify(ruleSchema.parse(b));

/**
 * One rule's edit. `previous` is the rule the editor loaded, or null for a new one, so an edit
 * made elsewhere is a conflict instead of being overwritten.
 */
export const ruleChangeSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("save"), previous: ruleSchema.nullable(), rule: ruleSchema }).strict(),
  z.object({ op: z.literal("delete"), previous: ruleSchema }).strict(),
]);
export type RuleChange = z.infer<typeof ruleChangeSchema>;

export const ruleChangeResultSchema = rulesStateSchema.extend({
  outcome: z.enum(["saved", "conflict"]),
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

/** A model id without its context suffix: `claude-opus-5-6[1m]` runs `claude-opus-5-6`. */
const bareModel = (id: string) => id.toLowerCase().replace(/\[[^\]]*\]$/, "");

/** `opus` matches every model with that word in its id; a full id matches only that model. */
export function modelMatches(entry: string, model: string): boolean {
  const wanted = entry.trim().toLowerCase();
  const id = bareModel(model);
  return wanted === id || bareModel(wanted) === id || id.split(/[^a-z0-9]+/).includes(wanted);
}

function allows(list: readonly string[], test: (entry: string) => boolean): boolean {
  return list.length === 0 || list.some(test);
}

/** The first reason `rule` does not reach `session`; a null `model` means any model. */
export function whyUnread(
  rule: Rule,
  session: Omit<Session, "provider"> & { provider: { id: string; model: string | null } },
): Unread | null {
  const { when } = rule;
  if (!rule.enabled) return "off";
  if (rule.instructions.trim().length === 0) return "empty";
  // A thread with no host matches only rules that name no host.
  if (!allows(when.hosts, (id) => id === session.host?.id)) return "host";
  if (!allows(when.providers, (id) => id === session.provider.id)) return "provider";
  const { model } = session.provider;
  if (!allows(when.models, (entry) => model !== null && modelMatches(entry, model))) return "model";
  if (!allows(when.projects, (id) => id === session.project.id)) return "project";
  return null;
}

export const ruleMatches = (rule: Rule, session: Session): boolean =>
  whyUnread(rule, session) === null;

/**
 * `rules` after a machine or project is removed: its id leaves every rule. A rule that named only
 * that target is dropped, because an empty list would send it to everyone.
 */
export function withoutTarget(
  rules: readonly Rule[],
  key: "hosts" | "projects",
  id: string,
): { kept: Rule[]; dropped: Rule[] } {
  const kept: Rule[] = [];
  const dropped: Rule[] = [];
  for (const rule of rules) {
    const left = rule.when[key].filter((entry) => entry !== id);
    if (left.length === rule.when[key].length) kept.push(rule);
    else if (left.length === 0) dropped.push(rule);
    else kept.push({ ...rule, when: { ...rule.when, [key]: left } });
  }
  return { kept, dropped };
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
