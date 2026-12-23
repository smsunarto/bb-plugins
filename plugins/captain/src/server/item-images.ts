import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginCliContext } from "@get-bb/plugin-sdk";
import {
  escapeCaption,
  mapImages,
  proseOf,
  storedImage,
  unescapeMarkdown,
} from "../contract/item-images.ts";
import { asksTag, crewTag, notesTag } from "../contract/rpc.ts";
import type { PreviewFailure } from "../contract/preview.ts";
import { readCallerBytes } from "./caller.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { authorized, digest, imageType, localEvidence, maxFile } from "./evidence-store.ts";
import { refuseWith } from "./output.ts";

/**
 * The images in a question's, note's or ship reason's text. The command that writes the
 * text stores its own copy of each, named by the SHA-256 of its bytes, so an image outlives
 * the file it came from and a rerun of the command repairs a damaged copy.
 */

const MAX_IMAGES = 12;
const DAY_MS = 24 * 60 * 60_000;
/** Images no open item shows are dropped at this age, or sooner past `KEEP_BYTES`. */
const KEEP_MS = 30 * DAY_MS;
const KEEP_BYTES = 256 * 1024 * 1024;
/** A command stores its images before its item exists. */
const PLACING_MS = 60 * 60_000;
const HOW = "write it as ![caption](/absolute/path.png), with < > around a path that has spaces";

/** For the help of each option that takes an item's text. */
export const IMAGES_HELP =
  "An image goes on a line of its own, and images on one line or on lines in a row sit side by side: ![caption](/absolute/path.png), or the line bb captain report show prints";

/** `![caption](<path> "title")`, with the brackets a caption or a path may hold. */
const IMAGE =
  /!\[((?:\\[\s\S]|\[[^\]]{0,300}\]|[^[\]\\]){0,1000})\]\(\s{0,9}(<[^<>\n]{0,4096}>|(?:\\.|\([^\s()]{0,999}\)|[^\s()\\]){1,4096})(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)/gu;
/** An image this Captain placed before, as `bb captain ask --json` prints the text again. */
const PLACED = /^captain-image:([0-9a-f]{64})-/u;
/** What `bb captain report show` prints for an image of a report. */
const REPORT = /^report:([\w-]+)\/([\w-]+)$/u;
export const reportImage = (token: string, id: string, fileName: string) =>
  `![${escapeCaption(fileName)}](report:${token}/${id})`;

const fileOf = (bb: CommandDeps["bb"], id = "") =>
  join(bb.storage.experimental_directory(), "images", id);

/** A PNG, JPEG, GIF or WebP image's type and size in pixels, from its header; null otherwise. */
export function imageInfo(bytes: Buffer) {
  const mime = imageType(bytes);
  try {
    const [width, height] = mime ? pixels(bytes, mime) : [0, 0];
    return mime && width > 0 && height > 0 ? { mime, width, height } : null;
  } catch {
    // A read past the end: the header is cut short.
    return null;
  }
}
function pixels(b: Buffer, mime: string): [number, number] {
  if (mime === "image/png") return [b.readUInt32BE(16), b.readUInt32BE(20)];
  if (mime === "image/gif") return [b.readUInt16LE(6), b.readUInt16LE(8)];
  if (mime === "image/webp") {
    const kind = b.toString("latin1", 12, 16);
    if (kind === "VP8X") return [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1];
    if (kind === "VP8 ") return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
    const bits = kind === "VP8L" ? b.readUInt32LE(21) : null;
    return bits === null ? [0, 0] : [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
  }
  // A JPEG gives its size in its first frame header.
  for (let at = 2; b[at] === 0xff;) {
    const marker = b.readUInt8(at + 1);
    // A byte that fills up to the next marker, or a marker with nothing after it.
    if (marker === 0xff) at += 1;
    else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) at += 2;
    else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return [b.readUInt16BE(at + 7), b.readUInt16BE(at + 5)];
    else at += 2 + b.readUInt16BE(at + 2);
  }
  return [0, 0];
}

/** The bytes a writer's image names: placed before, in a crew report, or at a path. */
async function bytesOf(
  deps: CommandDeps,
  ctx: PluginCliContext,
  captainId: string,
  target: string,
): Promise<Buffer> {
  const placed = PLACED.exec(target)?.[1];
  const held =
    placed && deps.store.itemImage(captainId, placed) ? await intact(deps.bb, placed) : null;
  if (held) return held;
  const [, token, id] = REPORT.exec(target) ?? [];
  if (token && id) return reportBytes(deps, captainId, token, id);
  if (target === "" || /^(?:[a-z][a-z0-9+.-]+:|\/\/)/iu.test(target))
    refuseWith(`${JSON.stringify(target)} is not a path on this machine`, HOW);
  return readCallerBytes(deps.bb, ctx, target, maxFile);
}
async function reportBytes(deps: CommandDeps, captainId: string, token: string, id: string) {
  const file =
    authorized(deps.store, captainId, token, id) && (await localEvidence(deps.bb, token, id));
  return file
    ? file.bytes
    : refuseWith(
        `report:${token}/${id} is no file Captain holds from your crew's reports`,
        `copy the line bb captain report show ${token} prints, or save the file with the command it prints and use its path`,
      );
}

/**
 * The first image outside a code fence that has no line of its own or that `IMAGE` cannot
 * read: a path with a bare space, a reference to a path, or HTML. An unreadable one comes
 * first, as it is the one to fix.
 */
function misplacedImage(text: string): string | null {
  const prose = mapImages(proseOf(text), IMAGE, () => "");
  const unread = prose.replace(IMAGE, " ");
  const paths = new Set(
    [...unread.matchAll(/^ {0,3}\[([^\]\n]+)\]:[ \t]*(?![a-z][a-z0-9+.-]+:)\S/gimu)].map(
      ([, label]) => label!.toLowerCase(),
    ),
  );
  /** Open brackets of this paragraph: where each starts, and whether it opens an image. */
  let open: { at: number; image: boolean }[] = [];
  for (const { 0: mark, 1: label, index } of unread.matchAll(
    /\\[\s\S]|!?\[|\](?:\(|\[([^\]\n]*)\])?|\n[ \t]*\n/gu,
  )) {
    if (mark.startsWith("\\")) continue;
    if (mark.endsWith("\n")) open = [];
    else if (mark.endsWith("[")) open.push({ at: index, image: mark === "![" });
    else if (mark.startsWith("]")) {
      const start = open.pop();
      if (!start?.image) continue;
      const end = index + mark.length;
      if (mark === "](")
        return (
          unread.slice(start.at, end) + /^(?:\([^()\n]*\)|[^()\n])*\)?/u.exec(unread.slice(end))![0]
        );
      if (paths.size === 0) continue;
      const named = label || unread.slice(start.at + 2, index);
      if (paths.has(named.toLowerCase())) return unread.slice(start.at, end);
    }
  }
  return (
    /<img\s[^>]{0,2000}?\bsrc\s*=[^>]{0,2000}>?/iu.exec(unread)?.[0] ??
    prose.match(IMAGE)?.[0] ??
    null
  );
}

/**
 * `text` with a stored copy in place of each image's path. Refuses, storing nothing, an
 * image it cannot read or cannot place. A code fence is left as written.
 */
export async function placeImages(
  deps: CommandDeps,
  ctx: PluginCliContext,
  captainId: string,
  text: string,
): Promise<string> {
  const misplaced = misplacedImage(text);
  if (misplaced !== null)
    refuseWith(
      `${JSON.stringify(misplaced)} is not an image Captain can place`,
      `put each image on a line of its own, outside a sentence, list, quote or table, and ${HOW}. To show it as text, put it in a \`\`\` block`,
    );
  const targetOf = (raw: string) => unescapeMarkdown(raw.replace(/^<([\s\S]*)>$/u, "$1"));
  const targets: string[] = [];
  mapImages(text, IMAGE, (found, _, target) => {
    targets.push(targetOf(target!));
    return found!;
  });
  if (targets.length === 0) return text;
  if (targets.length > MAX_IMAGES)
    refuseWith(`the text has ${targets.length} images`, `keep the ${MAX_IMAGES} that matter most`);

  const files = new Map<
    string,
    { bytes: Buffer; id: string } & NonNullable<ReturnType<typeof imageInfo>>
  >();
  for (const target of new Set(targets)) {
    const bytes = await bytesOf(deps, ctx, captainId, target);
    const info =
      imageInfo(bytes) ??
      refuseWith(
        `${target} is not a PNG, JPEG, GIF or WebP image`,
        "convert it, or leave it on the task",
      );
    files.set(target, { ...info, bytes, id: digest(bytes) });
  }

  await mkdir(fileOf(deps.bb), { recursive: true });
  for (const { bytes, id, mime } of files.values()) {
    const partial = `${fileOf(deps.bb, id)}.${randomUUID()}`;
    await writeFile(partial, bytes, { flag: "wx", mode: 0o600 });
    // Its new date first, so another command's `prune` leaves the file alone.
    deps.store.putItemImage({ captainId, id, mime, size: bytes.length }, deps.now());
    await rename(partial, fileOf(deps.bb, id));
    saveResult(deps, captainId, id, null);
  }
  try {
    prune(deps);
  } catch {
    deps.bb.log.warn("Image cleanup failed");
  }
  return mapImages(text, IMAGE, (_, caption, target) =>
    storedImage({
      ...files.get(targetOf(target!))!,
      caption: unescapeMarkdown(caption!).replace(/\s+/gu, " ").trim(),
    }),
  );
}

/** Nothing here waits, so no command can store an image between the check and the removal. */
function prune({ bb, store, notes, now }: Pick<CommandDeps, "bb" | "store" | "notes" | "now">) {
  const shown = new Set(
    [...store.openImageTexts(), ...notes.imageTexts(now())].flatMap(
      (text) => text.match(/[0-9a-f]{64}/gu) ?? [],
    ),
  );
  let total = 0;
  // Newest first, so what goes past the byte limit is the oldest.
  for (const image of store.itemImages()) {
    total += image.size;
    const age = now() - image.storedAt;
    const old = age >= KEEP_MS || (total > KEEP_BYTES && age >= PLACING_MS);
    if (!old || shown.has(image.id)) continue;
    total -= image.size;
    store.dropItemImage(image.id);
    rmSync(fileOf(bb, image.id), { force: true });
  }
}

/** A stored image's bytes, or null when they are gone or no longer what was stored. */
async function intact(bb: CommandDeps["bb"], id: string) {
  const bytes = await readFile(fileOf(bb, id)).catch(() => null);
  return bytes && digest(bytes) === id ? bytes : null;
}

export function registerItemImages(bb: CommandDeps["bb"], store: CommandDeps["store"]) {
  type Serve = Parameters<typeof bb.http.route>[2];
  const serve = async (c: Parameters<Serve>[0], head: boolean) => {
    const { captainId = "", id = "" } = c.req.query();
    const image = store.itemImage(captainId, id);
    const bytes = image && (await intact(bb, id));
    if (!bytes) return c.json({ error: "Image unavailable" }, 404);
    // A browser asks each time, so access is checked each time, and keeps the bytes it has.
    const headers = { ETag: `"${id}"`, "Cache-Control": "private, no-cache" };
    // A proxy that compresses marks the tag weak.
    const held = c.req.header("If-None-Match")?.split(/\s*,\s*(?:W\/)?|^W\//u);
    if (held?.includes(headers.ETag)) return new Response(null, { status: 304, headers });
    const { buffer, byteOffset, length } = bytes as Buffer<ArrayBuffer>;
    return new Response(head ? null : new Uint8Array(buffer, byteOffset, length), {
      headers: {
        ...headers,
        "Content-Length": String(length),
        "Content-Type": image.mime,
        "Content-Disposition": "inline",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  };
  bb.http.route("GET", "/image", (c) => serve(c, false));
  // bb answers 404 to a HEAD without a route, and a page asks for a failed image's status alone.
  bb.http.route("HEAD", "/image", (c) => serve(c, true));
}

/** Save why the user's browser could not show an image, or that it now has. */
export async function recordImageResult(
  deps: Pick<CommandDeps, "bb" | "store">,
  captainId: string,
  id: string,
  reported: PreviewFailure | null,
) {
  if (!deps.store.itemImage(captainId, id)) throw new Error("No such image on this Captain");
  const reason = reported && ((await intact(deps.bb, id)) ? reported : "damaged on disk");
  if (saveResult(deps, captainId, id, reason) && reason)
    deps.bb.log.warn(`Image ${id.slice(0, 12)} did not load: ${reason}`);
}
function saveResult(
  { bb, store }: Pick<CommandDeps, "bb" | "store">,
  captainId: string,
  id: string,
  error: string | null,
) {
  const changed = store.setItemImageError(captainId, id, error);
  if (changed)
    bb.rpc.experimental_invalidate([crewTag(captainId), asksTag(captainId), notesTag(captainId)]);
  return changed;
}
