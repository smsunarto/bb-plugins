import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename, readdir, stat, rm, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import { PREVIEW_FAILED, PREVIEW_LIMIT } from "../contract/preview.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { parseColumn } from "./store/references.ts";

type BB = CommandDeps["bb"];
type Store = CommandDeps["store"];
// Captain v1 IDs never belong to the Tasks attachment store.
export const captainFile = (native: boolean, id: string) => native || id.startsWith("cap_");
export const maxFile = 10 * 1024 * 1024;
export const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const safe = (s: string) => /^[a-zA-Z0-9_-]{1,200}$/u.test(s);
const root = async (bb: BB) =>
  resolve(await realpath(bb.storage.experimental_directory()), "evidence");
function pathInside(dir: string, ...parts: string[]) {
  const path = resolve(dir, ...parts);
  if (!path.startsWith(dir + sep)) throw new Error("Invalid evidence path");
  return path;
}
const metadata = z.object({
  fileName: z.string(),
  size: z.number().int().positive().max(maxFile),
  sha256: z.string(),
  index: z.number().int().min(0).max(11),
});
export function raster(
  mime: string,
): mime is "image/png" | "image/jpeg" | "image/webp" | "image/gif" {
  return /^image\/(png|jpeg|gif|webp)$/u.test(mime);
}
function matches(bytes: Buffer, mime: string) {
  const hex = bytes.subarray(0, 12).toString("hex");
  switch (mime) {
    case "image/png":
      return hex.startsWith("89504e470d0a1a0a");
    case "image/jpeg":
      return hex.startsWith("ffd8ff");
    case "image/gif":
      return /^474946383[79]61/u.test(hex);
    case "image/webp":
      return /^52494646.{8}57454250/u.test(hex);
    default:
      return false;
  }
}
const types: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  mp4: "video/mp4",
  mov: "video/quicktime",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  log: "text/plain",
  csv: "text/csv",
  svg: "image/svg+xml",
  zip: "application/zip",
  tar: "application/x-tar",
  gz: "application/gzip",
  html: "text/html",
  htm: "text/html",
  xml: "application/xml",
  ts: "text/typescript",
  tsx: "text/typescript",
  js: "text/javascript",
  mjs: "text/javascript",
  py: "text/x-python",
  sh: "text/x-shellscript",
  yaml: "application/yaml",
  yml: "application/yaml",
  toml: "application/toml",
};
const binary = "application/octet-stream";
export function mimeFor(name: string) {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return Object.hasOwn(types, ext) ? types[ext]! : binary;
}
export function authorized(store: Store, captainId: string, token: string, id: string) {
  if (![captainId, token, id].every(safe)) return;
  const row = store.reportByToken(captainId, token);
  return row && parseColumn(row.declared ?? null, z.array(z.string()))?.includes(id)
    ? row
    : undefined;
}
async function readRecord(bb: BB, token: string, id: string) {
  if (!safe(token) || !safe(id)) return;
  try {
    const dir = await root(bb);
    const path = async (ext: string) =>
      pathInside(dir, await realpath(pathInside(dir, token, id + ext)));
    const meta = metadata.parse(JSON.parse(await readFile(await path(".json"), "utf8")));
    const mime = mimeFor(meta.fileName);
    const previewable = raster(mime) && meta.size <= PREVIEW_LIMIT;
    return { meta: { ...meta, mime, isImage: raster(mime), previewable }, path };
  } catch {
    return;
  }
}
/** What a stored file says it is, without reading its bytes. */
export const evidenceRecord = async (bb: BB, token: string, id: string) =>
  (await readRecord(bb, token, id))?.meta;
/** A stored file, or its record alone when the bytes on disk no longer match it. */
export async function readEvidence(bb: BB, token: string, id: string) {
  const record = await readRecord(bb, token, id);
  if (!record) return;
  const { meta, path } = record;
  const read = async () => {
    const bin = await path(".bin");
    return (await stat(bin)).size === meta.size ? readFile(bin) : null;
  };
  const bytes = await read().catch(() => null);
  if (bytes?.length !== meta.size || digest(bytes) !== meta.sha256)
    return { ...meta, state: "damaged" } as const;
  const isImage = matches(bytes, meta.mime);
  const previewable = isImage && meta.previewable;
  return { ...meta, state: "intact", bytes, isImage, previewable } as const;
}
export async function localEvidence(bb: BB, token: string, id: string) {
  const file = await readEvidence(bb, token, id);
  return file?.state === "intact" ? file : undefined;
}
export async function mirror(
  bb: BB,
  token: string,
  id: string,
  fileName: string,
  bytes: Buffer,
  index: number,
) {
  if (!safe(token) || !safe(id)) throw new Error("Invalid evidence identifier");
  const dir = pathInside(await root(bb), token);
  await mkdir(dir, { recursive: true });
  if ((await realpath(dir)) !== dir) throw new Error("Invalid evidence directory");
  async function put(ext: string, data: string | Buffer) {
    const dest = join(dir, id + ext);
    const tmp = dest + "." + randomUUID();
    await writeFile(tmp, data, { flag: "wx", mode: 0o600 });
    await rename(tmp, dest);
  }
  await put(".bin", bytes);
  await put(
    ".json",
    JSON.stringify({ fileName, size: bytes.length, sha256: digest(bytes), index }),
  );
}
export async function priorIds(bb: BB, token: string) {
  const ids: string[] = [];
  for (const name of await readdir(pathInside(await root(bb), token)).catch(() => [])) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    const prior = await localEvidence(bb, token, id);
    if (prior) ids[prior.index] = id;
  }
  return ids;
}
export async function prune(bb: BB, keep: string, store?: Store) {
  const dir = await root(bb);
  const reports = [];
  const pending = store?.native ? store.pendingReportTokens() : new Set<string>();
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !safe(entry.name)) continue;
    const path = pathInside(dir, entry.name);
    const { mtimeMs } = await stat(path);
    let size = 0;
    for (const file of await readdir(path)) size += (await stat(join(path, file))).size;
    total += size;
    if (entry.name !== keep)
      reports.push({ path, mtimeMs, size, pending: pending.has(entry.name) });
  }
  // Protect pending mirrors from age eviction and evict them last under the hard byte cap.
  reports.sort((a, b) => Number(a.pending) - Number(b.pending) || a.mtimeMs - b.mtimeMs);
  for (const report of reports) {
    if (
      total <= 256 * 1024 * 1024 &&
      (report.pending || Date.now() - report.mtimeMs <= 30 * 86400000)
    )
      break;
    await rm(report.path, { recursive: true, force: true });
    total -= report.size;
  }
}
/**
 * Drops saved failures that no longer describe the file. Builds before BBP-157 saved a
 * preview failure without a reason whenever a proxy dropped Content-Length, so one of
 * those on an intact image is stale. A failure with a reason is always kept.
 */
export async function healEvidence(bb: BB, store: Store) {
  for (const row of store.failedEvidence()) {
    for (const [key, error] of Object.entries(row.failures)) {
      const [, check, id] = /^(preview|metadata|download):(.+)$/u.exec(key) ?? [];
      if (!id || (check === "preview" && error !== PREVIEW_FAILED)) continue;
      const intact = !!row.token && !!(await localEvidence(bb, row.token, id))?.previewable;
      if (intact === (check === "preview")) store.evidenceError(row.id, null, key);
    }
  }
}
export function registerEvidence(bb: BB, store: Store) {
  bb.http.route("GET", "/evidence", async (c) => {
    const { captainId = "", token = "", id = "" } = c.req.query();
    const file = authorized(store, captainId, token, id) && (await localEvidence(bb, token, id));
    if (!file) return c.json({ error: "Evidence unavailable" }, 404);
    const { fileName, mime, isImage, bytes } = file;
    const encoded = encodeURIComponent(fileName).replace(
      /['()*]/gu,
      (ch) => "%" + ch.charCodeAt(0).toString(16),
    );
    const name = fileName.replace(/[^a-zA-Z0-9_. -]/gu, "_");
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Length": String(bytes.length),
        "Content-Type":
          !isImage && (raster(mime) || /html|svg|xml|javascript/u.test(mime)) ? binary : mime,
        "Content-Disposition": isImage
          ? "inline"
          : `attachment; filename="${name}"; filename*=UTF-8''${encoded}`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  });
}
