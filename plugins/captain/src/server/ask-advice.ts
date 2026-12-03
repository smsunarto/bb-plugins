/**
 * Why a new ask may be hard for the user to read at a glance, as one tip for
 * the Captain. Advice only: the ask is already open as written. One bounded
 * linear pass over a prefix with fixed-width patterns; code, links and paths
 * are skipped, since the Captain marked or linked them on purpose.
 */

export type AskAdviceCode = "prose_choices" | "numbered_steps" | "raw_ids" | "wall_of_text";

/** Highest priority first; only the first that fires is said. */
const TIPS: ReadonlyArray<readonly [AskAdviceCode, string]> = [
  [
    "prose_choices",
    "the choices read as prose; give each as --option so they show as buttons the user clicks",
  ],
  [
    "numbered_steps",
    "the detail lists numbered steps for the user; give them with --steps-file so the banner walks them one at a time",
  ],
  [
    "raw_ids",
    "the ask line names a raw ID or hash; say in plain words what it is, and put the ID in --detail",
  ],
  [
    "wall_of_text",
    "the detail is one long block; lead with what is blocked, then use short lines or a list",
  ],
];

const SCAN_LIMIT = 8_000;
/** Detail past this many characters with no line break, list or heading reads as a wall. */
const WALL_CHARS = 600;

// Choices spelled out in prose: "Reply yes or no", "Options: (a) …", "A) …", "Option 2", "A/B".
const PROSE_CHOICES = [
  /\b(?:reply|answer|say)\s+(?:with\s+)?["“'`*]/iu,
  /\b(?:pick(?: one)?|choose|options?)\s*:/iu,
  /\(\s*[a-dA-D1-4]\s*\)\s/u,
  /(?:^|\s)[A-D]\)\s/mu,
  /\bOption [A-D1-4]\b/u,
  /\b[A-D]\/[A-D]\b/u,
  /\(recommended\)/iu,
];
/** Two or more numbered list lines: a manual task written out as prose steps. */
const NUMBERED_LINE = /^[ \t]*\d{1,2}[.)][ \t]+\S/gmu;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/iu;
const HEX_RUN = /\b[0-9a-f]{12,}\b/iu;
// bb and Captain internals: thread, project, environment ids and the like.
const INTERNAL_ID = /\b(?:thr|proj|env|ctx|msg|run|int|wf)_[0-9a-z]{8,}\b/iu;
const FENCE = /```[^`]*```/gu;
const INLINE_CODE = /`[^`\n]*`/gu;
const URL = /\bhttps?:\/\/\S+/giu;
const PATH = /(?:^|\s)(?:~|\.{1,2})?\/[\w.@-]+(?:\/[\w.@-]+)+/gmu;

/** The text with code, links and paths blanked out, so only prose is judged. */
function prose(text: string): string {
  return text
    .slice(0, SCAN_LIMIT)
    .replace(FENCE, " ")
    .replace(INLINE_CODE, " ")
    .replace(URL, " ")
    .replace(PATH, " ");
}

/** Every code that fires for an ask, highest priority first. */
export function askAdviceCodes(
  text: string,
  detail: string,
  options: readonly string[],
  /** `steps`: the ask already has `--steps-file`. */
  context: { steps?: boolean } = {},
): AskAdviceCode[] {
  const line = prose(text);
  const body = prose(detail);
  const codes = new Set<AskAdviceCode>();
  if (options.length < 2 && PROSE_CHOICES.some((pattern) => pattern.test(`${line}\n${body}`))) {
    codes.add("prose_choices");
  }
  if (
    !context.steps &&
    options.length < 2 &&
    (detail.slice(0, SCAN_LIMIT).match(NUMBERED_LINE)?.length ?? 0) >= 2
  ) {
    codes.add("numbered_steps");
  }
  if (UUID.test(line) || HEX_RUN.test(line) || INTERNAL_ID.test(line)) codes.add("raw_ids");
  const trimmed = detail.trim();
  if (trimmed.length > WALL_CHARS && !/\n/u.test(trimmed)) codes.add("wall_of_text");
  return TIPS.map(([code]) => code).filter((code) => codes.has(code));
}

/** One tip for the ask's highest-priority issue, or null when it reads well. */
export function askAdvice(
  text: string,
  detail: string,
  options: readonly string[],
  context: { steps?: boolean } = {},
): string | null {
  const first = askAdviceCodes(text, detail, options, context)[0];
  return first === undefined ? null : (TIPS.find(([code]) => code === first)?.[1] ?? null);
}
