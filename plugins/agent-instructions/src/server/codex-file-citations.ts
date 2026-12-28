import { instructionFiles, type InstructionFiles } from "@bb-plugins/instructions";

const pluginText = instructionFiles(import.meta.url);

/**
 * Adds the text that has Codex link files instead of citing them with a directive bb prints raw.
 * It goes last, so rule text long enough to reach bb's cap still arrives as `preview` prints it.
 */
export function withCodexFileCitations(
  rules: string | null,
  providerId: string,
  files: Pick<InstructionFiles, "read"> = pluginText,
): string | null {
  if (providerId !== "codex") return rules;
  const citations = files.read("codex-file-citations");
  // Blanking the file on its Plugins page turns the text off.
  if (citations === "") return rules;
  return rules === null ? citations : `${rules}\n\n${citations}`;
}
