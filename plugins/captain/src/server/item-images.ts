import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginCliContext } from "@get-bb/plugin-sdk";
import { maskCode, storedImage, unescapeMarkdown } from "../contract/item-images.ts";
import { crewTag } from "../contract/rpc.ts";
import type { PreviewFailure } from "../contract/preview.ts";
import { readCallerBytes } from "./caller.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { authorized, imageType, localEvidence, maxFile } from "./evidence-store.ts";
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
  "An image on its own line shows there, and images on one line sit side by side: ![caption](/absolute/path.png), or the line bb captain report show prints";

/** `![caption](<path> "title")`, with the brackets a caption or a path may hold. */
const IMAGE =
  /!\[((?:\\[\s\S]|\[[^\]]{0,300}\]|[^[\]\\]){0,1000})\]\(\s{0,9}(<[^<>\n]{0,4096}>|(?:\\.|\([^\s()]{0,999}\)|[^\s()\\]){1,4096})(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)/gu;
/** An image this Captain placed before, as `bb captain ask --json` prints the text again. */
const PLACED = /^captain-image:([0-9a-f]{64})-/u;
/** What `bb captain report show` prints for an image of a report. */
const REPORT = /^report:([\w-]+)\/([\w-]+)$/u;
export const reportImage = (token: string, id: string, fileName: string) =>
  `![${fileName.replace(/[\\[\]]/gu, "\\$&")}](report:${token}/${id})`;

const fileOf = async (bb: CommandDeps["bb"], id = "") =>
  join(await bb.storage.experimental_directory(), "images", id);

/** A PNG, JPEG, GIF or WebP image's type and size in pixels, from its header; null otherwise. */
export function imageInfo(bytes: Buffer) {
  const mime = imageType(bytes);
  const size = mime && bytes.length >= 30 ? pixels(bytes, mime) : null;
  return mime && size && size[0] > 0 && size[1] > 0
    ? { mime, width: size[0], height: size[1] }
    : null;
}
function pixels(b: Buffer, mime: string): [number, number] | null {
  if (mime === "image/png") return [b.readUInt32BE(16), b.readUInt32BE(20)];
  if (mime === "image/gif") return [b.readUInt16LE(6), b.readUInt16LE(8)];
  if (mime === "image/webp") {
    const kind = b.toString("latin1", 12, 16);
    if (kind === "VP8X") return [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1];
    if (kind === "VP8 ") return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
    const bits = b.readUInt32LE(21);
    return kind === "VP8L" ? [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1] : null;
  }
  // A JPEG gives its size in its first frame header.
  for (let at = 2; at + 9 < b.length && b[at] === 0xff; at += 2 + b.readUInt16BE(at + 2)) {
    const marker = b[at + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return [b.readUInt16BE(at + 7), b.readUInt16BE(at + 5)];
  }
  return null;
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
 * `text` with a stored copy in place of each image's path. Refuses, storing nothing, an
 * image it cannot read or cannot show. Images in code are left as written.
 */
export async function placeImages(
  deps: CommandDeps,
  ctx: PluginCliContext,
  captainId: string,
  text: string,
): Promise<string> {
  const code = maskCode(text);
  // Matched in the text, so that a caption or a path may hold a code span's backtick.
  const found = [...text.matchAll(IMAGE)].filter((match) => code[match.index] === "!");
  const rest = found.reduce(
    (left, { index, 0: { length } }) =>
      left.slice(0, index) + " ".repeat(length) + left.slice(index + length),
    code,
  );
  const unread = /(?:!\[[^\]\n]*\][([]|<img\b)[^\n]{0,80}/iu.exec(rest)?.[0];
  if (unread !== undefined)
    refuseWith(`${JSON.stringify(unread)} is not an image Captain can read`, HOW);
  if (found.length > MAX_IMAGES)
    refuseWith(`the text has ${found.length} images`, `keep the ${MAX_IMAGES} that matter most`);

  const files = new Map<
    string,
    { bytes: Buffer; id: string } & NonNullable<ReturnType<typeof imageInfo>>
  >();
  const targets = found.map((match) => unescapeMarkdown(match[2]!.replace(/^<([\s\S]*)>$/u, "$1")));
  for (const target of targets) {
    if (files.has(target)) continue;
    const bytes = await bytesOf(deps, ctx, captainId, target);
    const info =
      imageInfo(bytes) ??
      refuseWith(
        `${target} is not a PNG, JPEG, GIF or WebP image`,
        "convert it, or leave it on the task",
      );
    files.set(target, { ...info, bytes, id: createHash("sha256").update(bytes).digest("hex") });
  }
  if (files.size === 0) return text;

  await mkdir(await fileOf(deps.bb), { recursive: true });
  for (const { bytes, id, mime } of files.values()) {
    const path = await fileOf(deps.bb, id);
    const partial = `${path}.${randomUUID()}`;
    await writeFile(partial, bytes, { flag: "wx", mode: 0o600 });
    await rename(partial, path);
    deps.store.putItemImage({ captainId, id, mime, size: bytes.length }, deps.now());
  }
  await prune(deps).catch(() => deps.bb.log.warn("Image cleanup failed"));

  let end = 0;
  const parts = found.map((match, i) => {
    const before = text.slice(end, match.index);
    end = match.index + match[0].length;
    const caption = unescapeMarkdown(match[1]!).replace(/\s+/gu, " ").trim();
    return before + storedImage({ ...files.get(targets[i]!)!, caption });
  });
  return parts.join("") + text.slice(end);
}

async function prune({ bb, store, now }: Pick<CommandDeps, "bb" | "store" | "now">) {
  let total = 0;
  // Newest first, so what goes past the byte limit is the oldest.
  for (const image of store.itemImages()) {
    total += image.size;
    const age = now() - image.storedAt;
    if (image.shown || age < PLACING_MS || (age < KEEP_MS && total <= KEEP_BYTES)) continue;
    total -= image.size;
    if (store.dropItemImage(image.id)) await rm(await fileOf(bb, image.id), { force: true });
  }
}

/** A stored image's bytes, or null when they are gone or no longer what was stored. */
async function intact(bb: CommandDeps["bb"], id: string) {
  const bytes = await readFile(await fileOf(bb, id)).catch(() => null);
  return bytes && createHash("sha256").update(bytes).digest("hex") === id ? bytes : null;
}

export function registerItemImages(bb: CommandDeps["bb"], store: CommandDeps["store"]) {
  bb.http.route("GET", "/image", async (c) => {
    const { captainId = "", id = "" } = c.req.query();
    const image = store.itemImage(captainId, id);
    const bytes = image && (await intact(bb, id));
    if (!bytes) return c.json({ error: "Image unavailable" }, 404);
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Length": String(bytes.length),
        "Content-Type": image.mime,
        "Content-Disposition": "inline",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  });
}

/** Save why the user's browser could not show an image, or that it now has. */
export async function recordImageResult(
  { bb, store }: Pick<CommandDeps, "bb" | "store">,
  captainId: string,
  id: string,
  reported: PreviewFailure | null,
) {
  if (!store.itemImage(captainId, id)) throw new Error("No such image on this Captain");
  const reason = reported && ((await intact(bb, id)) ? reported : "damaged on disk");
  if (!store.setItemImageError(captainId, id, reason)) return;
  if (reason) bb.log.warn(`Image ${id.slice(0, 12)} did not load: ${reason}`);
  bb.rpc.experimental_invalidate([crewTag(captainId)]);
}
