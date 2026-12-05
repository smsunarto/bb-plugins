/**
 * The first prompt of a thread Linear starts. Its text lives in
 * instructions/thread-prompt.md, so the Agent Instructions plugin can edit it.
 */
import { instructionFiles } from "@bb-plugins/instructions";

const files = instructionFiles(import.meta.url);

export interface GuidanceRule {
  body: string;
  /** `Team` with a team name, or `Organization`. */
  origin: { type: string; team?: { key?: string; name?: string } | null };
}

export interface PromptInput {
  identifier: string;
  branchName: string | null;
  promptContext: string | null;
  guidance: readonly GuidanceRule[];
  title: string | null;
}

/** Neutralizes text that would close the wrapper tags early. */
const fence = (text: string) => text.replace(/<\/(linear-context|linear-guidance)>/gi, "<\\/$1>");

/**
 * Guidance appears inside `promptContext` already; it is repeated as its own
 * block, team rules first, only when `promptContext` lacks it.
 */
function guidanceBlock(input: PromptInput): string {
  if (input.guidance.length === 0) return "";
  if (input.promptContext?.includes("<guidance")) return "";
  const ordered = [...input.guidance].sort(
    (a, b) => Number(b.origin.type === "Team") - Number(a.origin.type === "Team"),
  );
  const rules = ordered.map((rule) => {
    const team = rule.origin.team?.name ?? rule.origin.team?.key;
    const origin = rule.origin.type === "Team" && team ? `team ${team}` : "workspace";
    return `<guidance-rule origin="${origin}">\n${fence(rule.body)}\n</guidance-rule>`;
  });
  return `\n<linear-guidance>\n${rules.join("\n")}\n</linear-guidance>`;
}

/** Linear's branch name, else the lower-cased identifier, which Linear also links by. */
export function branchFor(input: Pick<PromptInput, "identifier" | "branchName">): string {
  return input.branchName || input.identifier.toLowerCase();
}

export function threadPrompt(input: PromptInput): string {
  const context =
    input.promptContext?.trim() ||
    `<issue identifier="${input.identifier}"><title>${input.title ?? ""}</title></issue>`;
  return files.read("thread-prompt", {
    identifier: input.identifier,
    branchName: branchFor(input),
    promptContext: fence(context),
    guidance: guidanceBlock(input),
  });
}
