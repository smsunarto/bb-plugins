export const MAX_ATTACHMENT_SIZE_BYTES = 25 * 1024 * 1024;

const DOWNLOAD_PATH = "/api/v1/plugins/scott-tasks/http/attachments/download";

/**
 * An attachment's download URL. An image's URL carries its pixel size as `w` and `h`, which the
 * download route ignores, so markdown that embeds it lets the editor reserve the image's box.
 */
export function attachmentDownloadUrl(
  attachmentId: string,
  size?: { width: number; height: number },
): string {
  const url = `${DOWNLOAD_PATH}?attachmentId=${encodeURIComponent(attachmentId)}`;
  return size ? `${url}&w=${size.width}&h=${size.height}` : url;
}

type Range = readonly [start: number, end: number];

function backtickRunEnd(text: string, from: number, end: number): number {
  let index = from;
  while (index < end && text[index] === "`") index += 1;
  return index;
}

/** The inline code spans in `text[start, end)`: a run of backticks closed by a run as long. */
function pushInlineCode(text: string, start: number, end: number, ranges: Range[]): void {
  let index = start;
  while (index < end) {
    const open = text.indexOf("`", index);
    if (open < 0 || open >= end) return;
    const openEnd = backtickRunEnd(text, open, end);
    index = openEnd;
    if (open > start && text[open - 1] === "\\") continue;
    let close = text.indexOf("`", openEnd);
    while (close >= 0 && close < end) {
      const closeEnd = backtickRunEnd(text, close, end);
      if (closeEnd - close === openEnd - open) {
        ranges.push([open, closeEnd]);
        index = closeEnd;
        break;
      }
      close = text.indexOf("`", closeEnd);
    }
  }
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const INDENTED = /^(?: {4}|\t)/;

/** Where markdown is code: fenced and indented blocks, and inline code spans in the prose. */
function codeRanges(markdown: string): Range[] {
  const ranges: Range[] = [];
  let fence: { char: string; length: number } | null = null;
  let proseStart = -1;
  let afterBlank = true;
  let inIndented = false;
  const endProse = (end: number) => {
    if (proseStart >= 0) pushInlineCode(markdown, proseStart, end, ranges);
    proseStart = -1;
  };
  let start = 0;
  for (const line of markdown.split("\n")) {
    const end = start + line.length;
    const open = FENCE.exec(line);
    if (fence !== null) {
      ranges.push([start, end]);
      const marker = open?.[1];
      if (
        marker?.[0] === fence.char &&
        marker.length >= fence.length &&
        !line.slice(open![0].length).trim()
      ) {
        fence = null;
      }
    } else if (open) {
      endProse(start);
      fence = { char: open[1]![0]!, length: open[1]!.length };
      ranges.push([start, end]);
    } else if (line.trim() === "") {
      endProse(start);
      afterBlank = true;
      start = end + 1;
      continue;
    } else if (INDENTED.test(line) && (afterBlank || inIndented)) {
      endProse(start);
      ranges.push([start, end]);
      inIndented = true;
      afterBlank = false;
      start = end + 1;
      continue;
    } else if (proseStart < 0) {
      proseStart = start;
    }
    afterBlank = false;
    inIndented = false;
    start = end + 1;
  }
  endProse(markdown.length);
  return ranges;
}

/**
 * An image whose destination is an unsized attachment URL: `![alt](url)` or `![alt](<url>)`,
 * with the URL ending where the destination does, so a URL that already has a size never matches.
 */
const UNSIZED_IMAGE = new RegExp(
  `(!\\[[^\\]\\n]*\\]\\(\\s*<?)${DOWNLOAD_PATH.replaceAll("/", "\\/")}\\?attachmentId=([0-9A-Za-z]+)(?=[\\s)>])`,
  "g",
);

function inside(ranges: readonly Range[], offset: number): boolean {
  return ranges.some(([start, end]) => offset >= start && offset < end);
}

/** Each unsized attachment image in prose, not in code: where it starts and its attachment id. */
function unsizedImages(markdown: string): { at: number; attachmentId: string }[] {
  if (!markdown.includes(DOWNLOAD_PATH)) return [];
  const code = codeRanges(markdown);
  const found: { at: number; attachmentId: string }[] = [];
  for (const match of markdown.matchAll(UNSIZED_IMAGE)) {
    if (!inside(code, match.index)) found.push({ at: match.index, attachmentId: match[2]! });
  }
  return found;
}

/** The attachment ids of the markdown's unsized images, so a reader can look their sizes up at once. */
export function unsizedImageAttachmentIds(markdown: string): string[] {
  return unsizedImages(markdown).map(({ attachmentId }) => attachmentId);
}

/**
 * The markdown with each unsized attachment image given the size `sizeOf` knows for it. Only an
 * image's destination changes: a URL in a code span or block, or in a link, stays as written.
 */
export function sizeAttachmentImages(
  markdown: string,
  sizeOf: (attachmentId: string) => { width: number; height: number } | undefined,
): string {
  const images = unsizedImages(markdown);
  if (images.length === 0) return markdown;
  const at = new Set(images.map((image) => image.at));
  return markdown.replace(
    UNSIZED_IMAGE,
    (whole, prefix: string, attachmentId: string, offset: number) => {
      if (!at.has(offset)) return whole;
      const size = sizeOf(attachmentId);
      return size ? `${prefix}${attachmentDownloadUrl(attachmentId, size)}` : whole;
    },
  );
}

/** The pixel size an image URL carries in `w` and `h`, if it carries one. */
export function imageUrlSize(src: string): { width: number; height: number } | undefined {
  const query = src.indexOf("?");
  if (query < 0) return undefined;
  const params = new URLSearchParams(src.slice(query + 1).split("#", 1)[0]);
  const width = Number(params.get("w"));
  const height = Number(params.get("h"));
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0
    ? { width, height }
    : undefined;
}
