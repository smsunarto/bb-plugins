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
 * The webhook's structured guidance as its own block, team rules first. It is
 * always included: whether `promptContext` also carries it cannot be told
 * from text the issue's author controls.
 */
function guidanceBlock(input: PromptInput): string {
  if (input.guidance.length === 0) return "";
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

/** The git rule for Linear's branch name (thread-prompt-branch.md); none when Linear gave none. */
const branchRule = (branchName: string | null) =>
  branchName ? `\n${files.read("thread-prompt-branch", { branchName }).trimEnd()}` : "";

export function threadPrompt(input: PromptInput): string {
  const context =
    input.promptContext?.trim() ||
    `<issue identifier="${input.identifier}"><title>${input.title ?? ""}</title></issue>`;
  return files.read("thread-prompt", {
    identifier: input.identifier,
    branchRule: branchRule(input.branchName),
    promptContext: fence(context),
    guidance: guidanceBlock(input),
  });
}
