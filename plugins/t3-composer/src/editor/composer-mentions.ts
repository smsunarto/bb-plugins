import * as z from "zod/mini";
import type {
  ComposerMention,
  ExperimentalComposerCommandSuggestion,
  ExperimentalComposerCommandTrigger,
  ExperimentalComposerMentionTarget,
} from "@get-bb/plugin-sdk/app";

export type MentionTarget = ExperimentalComposerMentionTarget;

const label = z.string();

export const mentionTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("thread"),
    threadId: z.string(),
    projectId: z.optional(z.string()),
    label,
  }),
  z.object({ kind: z.literal("project"), projectId: z.string(), label }),
  z.object({ kind: z.literal("section"), sectionId: z.string(), label }),
  z.object({
    kind: z.literal("path"),
    path: z.string(),
    source: z.enum(["workspace", "thread-storage"]),
    entryKind: z.enum(["file", "directory"]),
    label,
  }),
  z.object({
    kind: z.literal("command"),
    trigger: z.enum(["/", "$"]),
    name: z.string(),
    source: z.enum(["skill", "command"]),
    origin: z.enum(["builtin", "project", "user"]),
    argumentHint: z.nullable(z.string()),
    label,
  }),
  z.object({ kind: z.literal("attachment"), path: z.string(), label }),
  z.object({
    kind: z.literal("plugin"),
    pluginId: z.string(),
    provider: z.string(),
    id: z.string(),
    icon: z.optional(z.nullable(z.string())),
    label,
  }),
]) satisfies z.ZodMiniType<MentionTarget>;

export function mentionTarget(mention: ComposerMention): MentionTarget {
  const { from: _from, to: _to, ...target } = mention;
  return target;
}

export function mentionInRange(target: MentionTarget, from: number, to: number): ComposerMention {
  return { ...target, from, to };
}

export function shiftMention(mention: ComposerMention, delta: number): ComposerMention {
  return { ...mention, from: mention.from + delta, to: mention.to + delta };
}

export function sameMention(left: ComposerMention, right: ComposerMention): boolean {
  if (left === right) return true;
  const leftEntries = Object.entries(left);
  if (leftEntries.length !== Object.keys(right).length) return false;
  const rightRecord: Readonly<Record<string, unknown>> = right;
  return leftEntries.every(([key, value]) => rightRecord[key] === value);
}

export function compareMentions(left: ComposerMention, right: ComposerMention): number {
  return left.from - right.from || left.to - right.to;
}

function isBuiltinSlashCommand(
  command: Pick<ExperimentalComposerCommandSuggestion, "origin" | "source">,
  trigger: ExperimentalComposerCommandTrigger,
): boolean {
  return trigger === "/" && command.origin === "builtin" && command.source === "command";
}

export function isBuiltinHandoff(
  command: Pick<ExperimentalComposerCommandSuggestion, "name" | "origin" | "source">,
  trigger: ExperimentalComposerCommandTrigger,
): boolean {
  return isBuiltinSlashCommand(command, trigger) && command.name === "handoff";
}

/**
 * BB's standalone built-in commands that execute immediately when picked from the `/` menu,
 * for hosts older than BB 0.51.0 that do not send `submitOnSelect`.
 * Mirrors `BUILT_IN_PROVIDER_COMMANDS` in
 * `apps/server/src/services/threads/provider-command-typeahead.ts` (`clear`, `compact`) and
 * `THREAD_HANDOFF_COMMAND_SUGGESTION` in
 * `packages/client-core/src/prompt/thread-handoff-request.ts` (`handoff`).
 * Live provider slash commands (such as Claude Code's `/goal` and `/loop`) also carry
 * `origin: "builtin"` so they group under Commands, but expect the user to type after them.
 */
const IMMEDIATE_BUILTIN_COMMANDS: ReadonlySet<string> = new Set(["clear", "compact", "handoff"]);

/**
 * BB 0.51.0 (SDK 0.6.210, get-bb/bb#8304) marks each command suggestion with `submitOnSelect`.
 * The pinned SDK types predate it, so read it from the object; `undefined` means an older host.
 */
function hostSubmitOnSelect(command: object): boolean | undefined {
  if (!("submitOnSelect" in command)) return undefined;
  return typeof command.submitOnSelect === "boolean" ? command.submitOnSelect : undefined;
}

export function isImmediateBuiltinCommand(
  command: Pick<ExperimentalComposerCommandSuggestion, "name" | "origin" | "source">,
  trigger: ExperimentalComposerCommandTrigger,
): boolean {
  const submitOnSelect = hostSubmitOnSelect(command);
  if (submitOnSelect !== undefined) return trigger === "/" && submitOnSelect;
  return isBuiltinSlashCommand(command, trigger) && IMMEDIATE_BUILTIN_COMMANDS.has(command.name);
}

export function commandMentionTarget(
  command: Pick<
    ExperimentalComposerCommandSuggestion,
    "name" | "source" | "origin" | "argumentHint"
  >,
  trigger: ExperimentalComposerCommandTrigger,
): Extract<MentionTarget, { kind: "command" }> {
  return {
    kind: "command",
    trigger,
    name: command.name,
    source: command.source,
    origin: command.origin,
    label: command.name,
    argumentHint: command.argumentHint,
  };
}
