import type { ComposerDraftSnapshot, ComposerMention } from "@get-bb/plugin-sdk/app";
import { commandMentionTarget, isBuiltinHandoff, shiftMention } from "./mentions";

type Prompt = Pick<ComposerDraftSnapshot, "text" | "mentions">;

export interface LeadingHandoff {
  draft: Prompt;
  /**
   * What followed the command, when it starts with whitespace. bb trims that from the draft it
   * then opens for the follow-up, and `restoreFollowUp` puts it back.
   */
  followUp: string | null;
}

/**
 * The draft with its `/handoff` in front, where bb reads it: a picked one moves there from anywhere
 * in the draft, and a typed one that leads the draft becomes bb's command. Null without either.
 */
export function leadWithHandoff({ text, mentions }: Prompt): LeadingHandoff | null {
  const picked = mentions.find(
    (mention) => mention.kind === "command" && isBuiltinHandoff(mention, mention.trigger),
  );
  if (!picked) {
    const typed = /^\s*\/handoff(?=\s|$)/i.exec(text);
    if (!typed) return null;
    const to = typed[0].length;
    if (mentions.some((mention) => mention.from < to)) return null;
    const command = commandMentionTarget(
      { name: "handoff", source: "command", origin: "builtin", argumentHint: null },
      "/",
    );
    const from = to - "/handoff".length;
    return { draft: { text, mentions: [{ ...command, from, to }, ...mentions] }, followUp: null };
  }

  const { from, to } = picked;
  const followUp = text.slice(0, from) + text.slice(to);
  const prefix = `${text.slice(from, to)} `;
  const moved: ComposerMention[] = [shiftMention(picked, -from)];
  for (const mention of mentions) {
    if (mention === picked) continue;
    moved.push(shiftMention(mention, prefix.length - (mention.from >= to ? to - from : 0)));
  }
  return {
    draft: { text: prefix + followUp, mentions: moved },
    followUp: followUp === followUp.trimStart() ? null : followUp,
  };
}

/** The draft bb opened for the follow-up of `threadId`, with the whitespace bb trimmed off it. */
export function restoreFollowUp(
  { text, mentions }: Prompt,
  threadId: string,
  followUp: string,
): Prompt | null {
  const [source, ...rest] = mentions;
  if (source?.kind !== "thread" || source.threadId !== threadId) return null;
  const trimmed = followUp.trimStart();
  if (text.slice(source.to) !== `\n\n${trimmed}`) return null;
  const shift = followUp.length - trimmed.length;
  return {
    text: `${text.slice(0, source.to)}\n\n${followUp}`,
    mentions: [source, ...rest.map((mention) => shiftMention(mention, shift))],
  };
}
