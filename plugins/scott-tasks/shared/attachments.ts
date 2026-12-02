import MarkdownIt, { type Token } from "markdown-it";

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

/**
 * An image whose destination is an unsized attachment URL: `![alt](url)` or `![alt](<url>)`,
 * with the URL ending where the destination does, so a URL that already has a size never matches.
 * A match is only a candidate: Markdown decides whether it is an image (see `unsizedImages`).
 */
const UNSIZED_IMAGE = new RegExp(
  `(!\\[[^\\]\\n]*\\]\\(\\s*<?)${DOWNLOAD_PATH.replaceAll("/", "\\/")}\\?attachmentId=([0-9A-Za-z]+)(?=[\\s)>])`,
  "g",
);

let parser: MarkdownIt | undefined;

/** markdown-it configured as the description editor's tiptap-markdown parser is. */
function markdownParser(): MarkdownIt {
  parser ??= new MarkdownIt({ html: true, linkify: true, breaks: false });
  return parser;
}

/** The `src` of every image the parser makes of the tokens. An image's own children are its alt text. */
function collectImageSources(tokens: readonly Token[], sources: Set<string>): void {
  for (const token of tokens) {
    if (token.type === "image") {
      const src = token.attrGet("src");
      if (src !== null) sources.add(src);
    } else if (token.children) {
      collectImageSources(token.children, sources);
    }
  }
}

/**
 * Each unsized attachment image the editor would draw: where it starts and its attachment id. A
 * candidate in code, after an escaped `!`, or in any other text Markdown does not read as an
 * image stays text. Each candidate's id becomes a marker absent from the text, the copy is parsed,
 * and a candidate is an image when an image's `src` is its marked URL.
 */
export interface UnsizedImage {
  at: number;
  attachmentId: string;
}

const MARKER_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const MARKER_TAG_LENGTH = 16;
const MARKER_TAG_TRIES = 4;

function markerTag(markdown: string): string | null {
  for (let attempt = 0; attempt < MARKER_TAG_TRIES; attempt += 1) {
    const bytes = crypto.getRandomValues(new Uint8Array(MARKER_TAG_LENGTH));
    const tag = Array.from(bytes, (byte) => MARKER_ALPHABET[byte % MARKER_ALPHABET.length]).join(
      "",
    );
    if (!markdown.includes(tag)) return tag;
  }
  return null;
}

export function unsizedImages(markdown: string): UnsizedImage[] {
  if (!markdown.includes(DOWNLOAD_PATH)) return [];
  const candidates = [...markdown.matchAll(UNSIZED_IMAGE)].map((match) => ({
    at: match.index,
    idAt: match.index + match[0].length - match[2]!.length,
    attachmentId: match[2]!,
  }));
  if (candidates.length === 0) return [];

  // A fixed-length random tag the text does not hold, so each marker's length is bounded and the
  // marked copy stays as long as the text. A text holding every tag tried stays unsized.
  const tag = markerTag(markdown);
  if (tag === null) return [];
  const marker = (index: number) => `${tag}${index}x`;
  const parts: string[] = [];
  let from = 0;
  candidates.forEach((candidate, index) => {
    parts.push(markdown.slice(from, candidate.idAt), marker(index));
    from = candidate.idAt + candidate.attachmentId.length;
  });
  parts.push(markdown.slice(from));
  const marked = parts.join("");

  const sources = new Set<string>();
  collectImageSources(markdownParser().parse(marked, {}), sources);
  return candidates
    .filter((_candidate, index) => sources.has(attachmentDownloadUrl(marker(index))))
    .map(({ at, attachmentId }) => ({ at, attachmentId }));
}

/** The attachment ids of the markdown's unsized images, so a reader can look their sizes up at once. */
export function unsizedImageAttachmentIds(markdown: string): string[] {
  return unsizedImages(markdown).map(({ attachmentId }) => attachmentId);
}

/**
 * The markdown with each unsized attachment image given the size `sizeOf` knows for it. Only an
 * image's destination changes: a URL in code, in a link, or in text that is not an image stays
 * as written, and the rest of the text is never re-serialised.
 */
export function sizeAttachmentImages(
  markdown: string,
  sizeOf: (attachmentId: string) => { width: number; height: number } | undefined,
): string {
  return spliceImageSizes(markdown, unsizedImages(markdown), sizeOf);
}

/** `sizeAttachmentImages` for images `unsizedImages` already found, so the text is parsed once. */
export function spliceImageSizes(
  markdown: string,
  images: readonly UnsizedImage[],
  sizeOf: (attachmentId: string) => { width: number; height: number } | undefined,
): string {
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
