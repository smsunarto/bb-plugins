/**
 * Images in an item's text. A Captain writes each on a line of its own, as ordinary
 * Markdown. The command stores a copy and keeps `![caption](captain-image:<id>-<w>x<h>)`.
 * A read turns that into Captain's own image address, and the app splits the text there.
 */

/** Its bound keeps every match to linear time, whatever the text. */
const CAPTION_MAX = 300;
/** Only a caption that `escapeCaption` wrote. */
const CAPTION = String.raw`!\[((?:\\[\\[\]${"`"}<]|[^\\[\]${"`"}<\n]){0,${CAPTION_MAX}})\]`;
const ROUTE = "/api/v1/plugins/captain/http/image?";
const STORED = new RegExp(
  String.raw`${CAPTION}\(captain-image:([0-9a-f]{64})-(\d{1,6})x(\d{1,6})\)`,
  "gu",
);
/** An image as `withImageAddresses` writes it, from any Captain. */
const ADDRESSED = new RegExp(
  String.raw`${CAPTION}\(${ROUTE.replace("?", "\\?")}captainId=([\w-]+)&id=([0-9a-f]{64})&w=(\d{1,6})&h=(\d{1,6})(&failed=1)?\)`,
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
  /** Its place among the text's images and its address, which tell two copies apart. */
  key: string;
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

/** A code fence's marks, with the list markers it may open after. No two parts can match one space. */
const FENCE = /^(?:( {0,3}(?:(?:[-*+]|\d{1,9}[.)]) +)+)| {0,3})(`{3,}|~{3,})(.*)$/su;

/** `line` with each tab as the spaces up to the next fourth column, as Markdown counts it. */
function untabbed(line: string) {
  let added = 0;
  return line.replace(/\t/gu, (_, at: number) => {
    const width = 4 - ((at + added) % 4);
    added += width - 1;
    return " ".repeat(width);
  });
}

/** The lines of `text`, and whether each is outside a code fence. */
function linesOf(text: string) {
  let fence = "";
  /** How far in the text of the fence's list item starts. The fence ends with the item. */
  let inset = 0;
  return text.split("\n").map((line) => {
    const wide = untabbed(line);
    if (wide.trim() !== "" && wide.search(/\S/u) < inset) fence = "";
    const outside = fence === "";
    if (outside) inset = 0;
    const [, item = "", marks = "", info = ""] = FENCE.exec(wide.slice(inset)) ?? [];
    if (outside && !(marks.startsWith("`") && info.includes("`"))) {
      fence = marks;
      inset = marks ? item.length : 0;
    } else if (item === "" && marks.startsWith(fence) && info.trim() === "") fence = "";
    return { line, prose: fence === "" && outside };
  });
}

/** `text` with a blank line in place of each line of a code fence. */
export const proseOf = (text: string) =>
  linesOf(text)
    .map(({ line, prose }) => (prose ? line : ""))
    .join("\n");

/** The images on `line`, when it holds nothing else. */
const imagesOn = (line: string, image: RegExp) => {
  const found = /^ {0,3}!\[/u.test(line) ? [...line.matchAll(image)] : [];
  return line.replace(image, "").trim() === "" ? found : [];
};

/** `text` with `write` in place of each image on a line that holds only images. */
export const mapImages = (
  text: string,
  image: RegExp,
  write: (...found: string[]) => string,
): string =>
  linesOf(text)
    .map(({ line, prose }) =>
      prose && imagesOn(line, image).length > 0 ? line.replace(image, write) : line,
    )
    .join("\n");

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

/** A part of an item's text: Markdown for bb, or a row of images. */
export type ItemPiece = { text: string } | { images: ItemImage[] };

/** `content` split where this Captain's images are. The text between them is as written. */
export function itemPieces(content: string, captainId: string): ItemPiece[] {
  if (!content.includes(`](${ROUTE}captainId=${captainId}&`)) return [{ text: content }];
  const pieces: ItemPiece[] = [];
  let count = 0;
  for (const { line, prose } of linesOf(content)) {
    const found = prose ? imagesOn(line, ADDRESSED) : [];
    const mine = found.length > 0 && found.every(([, , owner]) => owner === captainId);
    const last = pieces.at(-1);
    if (mine) {
      const images = found.map((image) => readImage(image, count++));
      if (last && "images" in last) last.images.push(...images);
      else pieces.push({ images });
    } else if (last && "text" in last) last.text += `\n${line}`;
    else pieces.push({ text: line });
  }
  return pieces.length === 1 ? pieces : pieces.filter((p) => "images" in p || p.text.trim() !== "");
}

function readImage(
  [, caption, captainId, id, width, height, failed]: RegExpExecArray,
  place: number,
): ItemImage {
  const src = address(captainId!, id!, width!, height!);
  return {
    id: id!,
    src,
    caption: unescapeMarkdown(caption!),
    width: Math.max(1, Number(width)),
    height: Math.max(1, Number(height)),
    failed: failed !== undefined,
    key: `${place} ${src}`,
  };
}

/** An item's text up to its first image, and how many images it has. */
export function beforeImages(text: string, captainId: string) {
  const pieces = itemPieces(text, captainId);
  const [first] = pieces;
  return {
    start: first && "text" in first ? first.text : "",
    images: pieces.flatMap((piece) => ("images" in piece ? piece.images : [])).length,
  };
}

/** Whether an item's text draws an image. */
export const hasImages = (text: string | null | undefined, captainId: string) =>
  !!text && itemPieces(text, captainId).some((piece) => "images" in piece);
