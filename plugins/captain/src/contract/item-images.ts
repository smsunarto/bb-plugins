/**
 * Images in an item's text. A Captain writes each on a line of its own, as ordinary
 * Markdown. The command stores a copy and keeps `![caption](captain-image:<id>-<w>x<h>)`.
 * A read turns that into Captain's own image address, and the app splits the text there.
 */

/** Its bound keeps every match to linear time, whatever the text. */
const CAPTION_MAX = 300;
const CAPTION = String.raw`!\[((?:\\.|[^\\\]\n]){0,${CAPTION_MAX}})\]`;
const ROUTE = "/api/v1/plugins/captain/http/image?";
const STORED = new RegExp(
  String.raw`${CAPTION}\(captain-image:([0-9a-f]{64})-(\d{1,6})x(\d{1,6})\)`,
  "gu",
);
/** An image as `withImageAddresses` writes it, from any Captain. */
const ADDRESSED = new RegExp(
  String.raw`${CAPTION}\(/api/v1/plugins/captain/http/image\?captainId=([\w-]+)&id=([0-9a-f]{64})&w=(\d{1,6})&h=(\d{1,6})(&failed=1)?\)`,
  "gu",
);

export type ItemImage = {
  id: string;
  /** The image's address on whichever host the page came from. */
  src: string;
  /** Its writer's words for it: the alt text and the tooltip. */
  caption: string;
  width: number;
  height: number;
  /** A page saved that it could not show this image. */
  failed: boolean;
};

/** Backslashes keep a caption from closing the image, or starting code or HTML. */
export const escapeCaption = (caption: string) => caption.replace(/[\\[\]`<]/gu, "\\$&");
export const unescapeMarkdown = (text: string) => text.replace(/\\([!-/:-@[-`{-~])/gu, "$1");

export const storedImage = (i: Pick<ItemImage, "id" | "caption" | "width" | "height">) =>
  `![${escapeCaption([...i.caption].slice(0, CAPTION_MAX / 2).join(""))}](captain-image:${i.id}-${i.width}x${i.height})`;

const address = (captainId: string, id: string, width: string, height: string) =>
  `${ROUTE}captainId=${captainId}&id=${id}&w=${width}&h=${height}`;

/** Stored text for a place that cannot show Captain's images, such as a task comment. */
export const withoutImages = (text: string) =>
  text.replace(STORED, (_, caption: string) =>
    caption ? `[image: ${unescapeMarkdown(caption)}]` : "[image]",
  );

/** Whether an item's text shows an image. */
export const hasImages = (text: string | null | undefined) => !!text?.includes(`](${ROUTE}`);

/** What a line inside a list, a quote or a footnote starts with. */
const LEAD = String.raw`(?:[ \t>]|(?:[-*+]|\d{1,9}[.)])(?=[ \t])|\[\^[^\]\n]+\]:)*`;
const FENCE = new RegExp(String.raw`^(${LEAD})(\x60{3,}(?!\x60|.*\x60)|~{3,})(.*)$`, "su");
const INDENTED = /^(?: {0,3}> )*(?: {4}|\t)/u;
const BLANK = /^[\s>]*$/u;

/** The lines of a code block, or a run of lines outside one. */
type Run = {
  lines: string[];
  /** The code block as a text of its own, which bb draws as code whatever surrounded it. */
  code?: string;
  /** bb would draw this block as a diagram that could load something, or might. */
  draws?: boolean;
};

function runsOf(text: string): Run[] {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  const runs: Run[] = [];
  for (let at = 0; at < lines.length;) {
    const code = fenceAt(lines, at) ?? indentedAt(lines, at);
    const last = runs.at(-1);
    if (code) runs.push(code);
    else if (last && last.code === undefined) last.lines.push(lines[at]!);
    else runs.push({ lines: [lines[at]!] });
    at += code?.lines.length ?? 1;
  }
  return runs;
}

function fenceAt(lines: string[], start: number): Run | null {
  const [, lead = "", fence, info = ""] = FENCE.exec(lines[start]!) ?? [];
  if (!fence) return null;
  // Its later lines carry the same quote or indent. The first that does not ends it.
  const indent = lead.replace(/[^\s>]/gu, " ");
  const closing = new RegExp(String.raw`^ {0,3}${fence[0]}{${fence.length},}[ \t]*$`, "u");
  const body: string[] = [];
  let end = start + 1;
  let closed = false;
  for (; end < lines.length && !closed; end++) {
    const line = lines[end]!;
    if (!line.startsWith(indent) && line.trim() !== "") break;
    closed = closing.test(line.slice(indent.length));
    if (!closed) body.push(line.slice(indent.length));
  }
  const language = info.trim().split(/\s/u, 1)[0]!.toLowerCase();
  const draws =
    /[&\\]/u.test(language) ||
    (language === "mermaid" && (!closed || namesAddress(body.join("\n"))));
  return {
    lines: lines.slice(start, end),
    code: [fence + (draws ? "mmd" : info), ...body, fence].join("\n"),
    draws,
  };
}

function indentedAt(lines: string[], start: number): Run | null {
  const starts = INDENTED.test(lines[start]!) && !BLANK.test(lines[start]!);
  if (!starts || !BLANK.test(lines[start - 1] ?? "")) return null;
  let end = start + 1;
  while (end < lines.length && (INDENTED.test(lines[end]!) || BLANK.test(lines[end]!))) end++;
  while (BLANK.test(lines[end - 1]!)) end--;
  return { lines: lines.slice(start, end), code: lines.slice(start, end).join("\n") };
}

/**
 * Whether a diagram could name an address: by a slash, a scheme, a tag, an image node,
 * settings, or a code that spells one. bb draws any other diagram, and shows this one's source.
 */
function namesAddress(diagram: string): boolean {
  const text = diagram.replace(/<br\s*\/?>/giu, "");
  return (
    /[/\\]|[&#]\w+;|<[a-z]|@\{|%%\{|^\s*---\s*$/imu.test(text) ||
    /(?:https?|wss?|ftp):/iu.test(text.replace(/\s/gu, ""))
  );
}

/** The images on `line` when it holds nothing else, at the top level of the text. */
const imagesOn = (line: string, image: RegExp) => {
  const found = /^ {0,3}!\[/u.test(line) ? [...line.matchAll(image)] : [];
  return line.replace(image, "").trim() === "" ? found : [];
};

/** `text` with `write` in place of each image that has its line to itself or to images. */
export const mapImages = (
  text: string,
  image: RegExp,
  write: (...found: string[]) => string,
): string =>
  runsOf(text)
    .flatMap(({ lines, code }) =>
      code === undefined
        ? lines.map((line) => (imagesOn(line, image).length ? line.replace(image, write) : line))
        : lines,
    )
    .join("\n");

/** An image outside code that shares its line with text, or whose target does not parse. */
export function strayImage(text: string, image: RegExp): string | null {
  const prose = runsOf(text)
    .flatMap(({ lines, code }) =>
      code === undefined ? lines.filter((line) => imagesOn(line, image).length === 0) : "",
    )
    .join("\n")
    .replace(SPAN_OR_ESCAPE, " ");
  return prose.match(image)?.[0] ?? /!\[[^\]]{0,300}\]\([^\n]{0,80}/u.exec(prose)?.[0] ?? null;
}

/** Stored text with each image at the address `captainId` may read it from. */
export const withImageAddresses = (
  text: string,
  captainId: string,
  failed: readonly { id: string }[],
): string =>
  text.includes("(captain-image:")
    ? mapImages(
        text,
        STORED,
        (_, caption, id, width, height) =>
          `![${caption}](${address(captainId, id!, width!, height!)}${failed.some((image) => image.id === id) ? "&failed=1" : ""})`,
      )
    : text;

/**
 * What makes bb's Markdown load something: an image, or a tag its HTML allowlist keeps.
 * That list is closed, and a tag loads nothing without an attribute. `image` is read as
 * `img`, and `code` with a class can be a diagram.
 */
const LOADS = /!\[|<(?:img|image|video|source|code)(?=[\s/]|$)/iu;
const MAY_DRAW = /mermaid|(?<![`~])(?:`{3}|~{3}).*[&\\]/iu;
const CODE_SPAN = String.raw`(?<![\\\x60])(\x60+)(?!\x60)((?:(?!\n[ \t]*\n)[\s\S]){0,2000}?[^\x60])\1(?!\x60)`;
const SPAN_OR_ESCAPE = new RegExp(`${CODE_SPAN}|\\\\[\\\\!]`, "gu");
const SPAN_OR_LOADS = new RegExp(`${CODE_SPAN}|\\\\[\\\\!]|${LOADS.source}`, "giu");

/** `text` with whatever would load in it shown as text. A code span shows the same code. */
const withoutLoads = (text: string) =>
  text.replace(SPAN_OR_LOADS, (found: string, _ticks?: string, code?: string) => {
    if (found[0] === "\\") return found;
    if (code === undefined) return (found[0] === "!" ? "&#33;" : "&lt;") + found.slice(1);
    return LOADS.test(found) ? `<code>${asEntities(code)}</code>` : found;
  });
const asEntities = (code: string) =>
  code
    .replace(/^ (.*\S.*) $/su, "$1")
    .replace(/[^\w\s]|_/gu, (character) => `&#${character.codePointAt(0)};`);

/** A part of an item's text: Markdown for bb to draw, or a row of Captain's images. */
export type ItemPiece = { text: string } | { images: ItemImage[] };

/**
 * `content` split where its images are, in pieces that load nothing but this Captain's
 * images. A code block that names something bb would load is a piece of its own: there it
 * is code by construction, so it needs no change.
 */
export function itemPieces(content: string, captainId: string): ItemPiece[] {
  if (!LOADS.test(content) && !MAY_DRAW.test(content)) return [{ text: content }];
  const pieces: ItemPiece[] = [];
  let text: string[] = [];
  let row: ItemImage[] | null = null;
  const endText = () => {
    const joined = text.join("\n");
    if (joined.trim()) pieces.push({ text: joined });
    text = [];
  };
  for (const { lines, code, draws } of runsOf(content)) {
    if (code !== undefined) {
      row = null;
      if (draws || LOADS.test(code)) {
        endText();
        pieces.push({ text: code });
      } else text.push(...lines);
      continue;
    }
    let plain: string[] = [];
    const endPlain = () => {
      if (plain.length > 0) text.push(withoutLoads(plain.join("\n")));
      plain = [];
    };
    for (const line of lines) {
      const images = imagesOn(line, ADDRESSED);
      if (images.length === 0 || images.some(([, , owner]) => owner !== captainId)) {
        plain.push(line);
        row = null;
        continue;
      }
      endPlain();
      endText();
      if (row === null) pieces.push({ images: (row = []) });
      row.push(...images.map(readImage));
    }
    endPlain();
  }
  endText();
  return pieces;
}

const readImage = ([, caption, captainId, id, width, height, failed]: RegExpExecArray) => ({
  id: id!,
  src: address(captainId!, id!, width!, height!),
  caption: unescapeMarkdown(caption!),
  width: Math.max(1, Number(width)),
  height: Math.max(1, Number(height)),
  failed: failed !== undefined,
});
