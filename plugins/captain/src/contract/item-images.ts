/**
 * Images in an item's text: how a stored image is written, and how the app reads one back.
 *
 * A Captain writes ordinary Markdown images. The command stores a copy of each and keeps
 * `![caption](captain-image:<id>-<width>x<height>)`. A read turns that into Captain's own
 * image address, which any Markdown renderer shows, and `readItemText` finds it again.
 */

/** Its bound keeps every match below to linear time, whatever the text. */
const CAPTION_MAX = 300;
const CAPTION = String.raw`(?:\\.|[^\\\]]){0,${CAPTION_MAX}}`;
/** What Captain stores for an image, in place of the path its writer gave. */
const STORED = new RegExp(
  String.raw`!\[(${CAPTION})\]\(captain-image:([0-9a-f]{64})-(\d+)x(\d+)\)`,
  "gu",
);
const ROUTE = "/api/v1/plugins/captain/http/image?";

export type ItemImage = {
  id: string;
  /** The image's address on whichever host the page came from. */
  src: string;
  /** Its writer's words for it: the alt text and the tooltip. */
  caption: string;
  width: number;
  height: number;
};

/** Backslashes keep a caption from closing the image, or starting code or HTML. */
const escapeCaption = (caption: string) => caption.replace(/[\\[\]`<]/gu, "\\$&");
export const unescapeMarkdown = (text: string) => text.replace(/\\([!-/:-@[-`{-~])/gu, "$1");

export const storedImage = (i: Pick<ItemImage, "id" | "caption" | "width" | "height">) =>
  `![${escapeCaption([...i.caption].slice(0, CAPTION_MAX).join(""))}](captain-image:${i.id}-${i.width}x${i.height})`;

/** Stored text with each image at the address `captainId` may read it from. */
export const withImageAddresses = (text: string, captainId: string) =>
  text.replace(STORED, (_, caption: string, id: string, width: string, height: string) => {
    const query = new URLSearchParams({ captainId, id, w: width, h: height });
    return `![${caption}](${ROUTE}${query})`;
  });

/** Stored text for a place that cannot show Captain's images, such as a task comment. */
export const withoutImages = (text: string) =>
  text.replace(STORED, (_, caption: string) => `[image: ${caption || "no caption"}]`);

/** The same text with each image reduced to its caption, for a stand-in that draws no images. */
export const imageCaptions = (text: string) =>
  text.replace(
    new RegExp(String.raw`!\[(${CAPTION})\]\(/api/v1/plugins/captain/http/image\?[^)]*\)`, "gu"),
    (_, caption: string) => unescapeMarkdown(caption) || "Image",
  );

/** Images with nothing but space between them, which sit side by side. */
export type ImageRow = {
  images: ItemImage[];
  /** They have their lines to themselves, so the row takes the text's whole width. */
  block: boolean;
};
type ReadText = { text: string; rows: ImageRow[] };

/** What `readItemText` leaves in the text for a row: inline code no writer would type. */
const markerOf = (row: number) => `\`\u2063captain-images-${row}\u2063\``;
/** The row a rendered marker stands for, or null. */
export function rowOfMarker(text: string | null): number | null {
  const row = /^\u2063captain-images-(\d+)\u2063$/u.exec(text ?? "")?.[1];
  return row === undefined ? null : Number(row);
}

/** `text` with every character in a code block or code span blanked, at the same length. */
export const maskCode = (text: string) =>
  text
    .replace(
      // A fence, whatever list or quote it sits in, up to its closing line or the end.
      /^([ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)*)(`{3,}(?=[^`\n]*$)|~{3,})[^\n]*(?:\n(?![ \t>]*\2[`~]*[ \t]*$)[^\n]*)*(?:\n[^\n]*)?/gmu,
      blank,
    )
    .replace(/(?<![\\`])(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\1(?!`)/gu, blank);
const blank = (code: string) => code.replace(/[^\n]/gu, " ");

/** Invisible, and enough to stop the `!` of an image or the `<` of a tag from meaning anything. */
const BREAK = "\u2060";
/**
 * Tags bb's Markdown draws from an address, or could. `image` is an old name every browser
 * reads as `img`.
 */
const LOADING_TAG =
  "<(?=/?(?:img|image|picture|source|video|audio|track|iframe|frame|embed|object|svg|link|style|input|base|meta)(?![\\w-]))";
/**
 * Everything a mermaid diagram can load something with: a CSS address or import, an image
 * node, and the escapes that could spell one. Such a diagram shows as its source.
 */
const DIAGRAM_LOADS = /\burl\s*\(|@import|\bimg\b|\bsrc\b|\\(?![n"])|#\d+;|&#/iu;

/**
 * Item text ready for bb's Markdown: each of this Captain's images becomes a marker, and
 * nothing else in it can make the page load anything. Any other image is left as a link.
 */
export function readItemText(content: string, captainId: string): ReadText {
  const rows: ImageRow[] = [];
  const address = `${ROUTE}${new URLSearchParams({ captainId })}`.replace(
    /[.*+?^${}()|[\]\\]/gu,
    "\\$&",
  );
  const image = String.raw`!\[${CAPTION}\]\(${address}&id=[0-9a-f]{64}&w=\d+&h=\d+\)`;
  const row = String.raw`${image}(?:[ \t]*(?:\n[ \t]*)?${image})*`;
  const code = maskCode(content);
  const text = content.replace(
    new RegExp(String.raw`(${row})|${LOADING_TAG}|!(?=!*\[)`, "giu"),
    (found: string, images: string | undefined, at: number) => {
      const inCode = code[at] === " ";
      if (images === undefined || inCode)
        // Outside code an image that is not ours loses its `!`, which leaves its link.
        return found.startsWith("!") && !inCode && content[at + 1] === "["
          ? ""
          : found[0] + BREAK + found.slice(1);
      const line = content.slice(content.lastIndexOf("\n", at - 1) + 1, at);
      const block =
        /^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)*$/u.test(line) &&
        /^[ \t]*(?:\n|$)/u.test(content.slice(at + images.length));
      rows.push({ images: imagesOf(images), block });
      return markerOf(rows.length - 1);
    },
  );
  return { text: withoutLoadingDiagrams(text), rows };
}

const imagesOf = (row: string): ItemImage[] =>
  [
    ...row.matchAll(
      new RegExp(String.raw`!\[(${CAPTION})\]\(([^)]*&id=([0-9a-f]{64})&w=(\d+)&h=(\d+))\)`, "gu"),
    ),
  ].map(([, caption, src, id, width, height]) => ({
    id: id!,
    src: src!,
    caption: unescapeMarkdown(caption!),
    width: Math.max(1, Number(width)),
    height: Math.max(1, Number(height)),
  }));

/** How many images `readItemText` finds. */
export const imageCount = (content: string, captainId: string) =>
  readItemText(content, captainId).rows.reduce((sum, { images }) => sum + images.length, 0);

/** Breaks the language's name, and the number codes that could spell it, so bb shows the source. */
const withoutLoadingDiagrams = (text: string) =>
  DIAGRAM_LOADS.test(text) && /mermaid|&#/iu.test(text)
    ? text
        .replace(/mermaid/giu, (name) => name[0] + BREAK + name.slice(1))
        .replace(/&(?=#)/gu, "&" + BREAK)
    : text;
