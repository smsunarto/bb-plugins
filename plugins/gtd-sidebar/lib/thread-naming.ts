import { instructionFiles } from "@bb-plugins/instructions";

const MAX_PROJECT_INSTRUCTIONS_LENGTH = 8_000;
const MAX_GENERATED_TITLE_LENGTH = 96;
const titleSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Rename prompts, editable in Agent Instructions → Plugin prompts. Read per call so an
// edit applies to the next thread without a reload.
const files = instructionFiles(import.meta.url);

/** Whole lines of the project's rules, up to 500 characters: what a title prompt carries. */
export function selectProjectTitleRules(projectInstructions: string): string {
  return normalizeProjectTitleInstructions(projectInstructions)
    .split("\n")
    .reduce(
      (selected, line) =>
        selected.length + line.length + 1 <= 500 ? `${selected}\n${line}` : selected,
      "",
    )
    .trim();
}

/**
 * The thread instructions that let an agent rename its own thread in one call.
 * `projectRules` is `undefined` when they were not loaded in time.
 */
export function renderAgentRenameInstructions(projectRules: string | undefined): string {
  const selected = projectRules === undefined ? undefined : selectProjectTitleRules(projectRules);
  return files.read("agent-rename", {
    titleRules: files.read("thread-title-format"),
    projectRules:
      selected === undefined
        ? files.read("agent-rename-rules-unloaded")
        : selected === ""
          ? "This project has no extra title rules."
          : `Project title rules, from .agents/GTD_NAMING.md:\n${selected}`,
  });
}

export function normalizeProjectTitleInstructions(value: string): string {
  return value.replace(/\r\n?/gu, "\n").trim().slice(0, MAX_PROJECT_INSTRUCTIONS_LENGTH);
}

function normalizeGeneratedTitle(value: string): string {
  return value
    .replace(/^(?:\s*(?:📝|🛠️?|🐛|🧪|📦|⚙️?|♻️?|🔎|🚀|☑️?))+/u, "")
    .trim()
    .replace(/\s+/gu, " ");
}

export function sanitizeGeneratedTitle(value: string): string | null {
  const normalized = normalizeGeneratedTitle(value);
  const title = Array.from(titleSegmenter.segment(normalized), ({ segment }) => segment)
    .slice(0, MAX_GENERATED_TITLE_LENGTH)
    .join("")
    .trimEnd();
  const task = title.replace(/^[^\p{L}\p{N}[]+/u, "").replace(/^(?:\[[^\]]*\]\s*)+/u, "");
  return /[\p{L}\p{N}]/u.test(task) ? title : null;
}
