// The blocks a reply's text shows as UI: ```ui and ```app fences, and the
// `::ui{id="…"}` lines render_ui returns. Every reader of a reply's text
// (markdown rendering, repairs, usage counts) finds them here.

export type FenceLanguage = "ui" | "app";

/** What a `::ui` line shows: the spec or page render_ui stored under its id. */
export interface StoredUi {
  readonly source: string;
  readonly language: FenceLanguage;
}

/** Finds a stored UI the reply's thread may show, or null. */
export type FindUi = (id: string) => Promise<StoredUi | null>;

export const UI_ID = /^[a-z0-9]{10}$/;

/**
 * The line for a stored UI. One that waits for the user says so in words, for
 * readers that see a reply's text and not its UI: GTD Sidebar's auto-settle
 * keeps a thread whose last reply says "your turn".
 */
export function uiDirective(id: string, asks: boolean): string {
  return `::ui{id="${id}"${asks ? ' status="your turn"' : ""}}`;
}

interface Lines {
  /** Line indexes of the block's first and last line. */
  readonly open: number;
  readonly close: number;
}

export type ReplyBlock = Lines &
  (
    | {
        readonly kind: "fence";
        readonly language: FenceLanguage;
        readonly source: string;
        /** False for a cut-off reply, whose last fence never closed. */
        readonly closed: boolean;
      }
    /** `id` as written: "" when the line has none. */
    | { readonly kind: "directive"; readonly id: string }
  );

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)/;
const DIRECTIVE = /^ {0,3}::ui(?:\{([^}]*)\}|\s*$)/;
const DIRECTIVE_ID = /(?:^|\s)id\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/;

/** One test over the whole text, so a reply without a block costs nothing more. */
const ANY_BLOCK = /^ {0,3}(?:(?:`{3,}|~{3,})\s*(?:ui|app)(?![A-Za-z0-9_-])|::ui(?:\{|\s*$))/im;

/** Whether the text may hold a block. False means `replyBlocks` finds none. */
export function mayHaveBlocks(text: string): boolean {
  return ANY_BLOCK.test(text);
}

/**
 * A reply's blocks in order. Fences close by CommonMark's rule (the same
 * character, at least as long), and one inside another language's fence is
 * that fence's text.
 */
export function replyBlocks(text: string): ReplyBlock[] {
  if (!mayHaveBlocks(text)) return [];
  const lines = text.split("\n");
  const blocks: ReplyBlock[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const directive = DIRECTIVE.exec(line);
    if (directive !== null) {
      const id = DIRECTIVE_ID.exec(directive[1] ?? "");
      blocks.push({
        kind: "directive",
        id: id?.[1] ?? id?.[2] ?? id?.[3] ?? "",
        open: index,
        close: index,
      });
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open === null) continue;
    const marker = open[1] ?? "```";
    const closing = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}\\s*$`);
    let close = index + 1;
    while (close < lines.length && !closing.test(lines[close] ?? "")) close++;
    const language = (open[2] ?? "").toLowerCase();
    if (language === "ui" || language === "app") {
      blocks.push({
        kind: "fence",
        language,
        source: lines.slice(index + 1, close).join("\n"),
        closed: close < lines.length,
        open: index,
        close,
      });
    }
    index = close;
  }
  return blocks;
}
