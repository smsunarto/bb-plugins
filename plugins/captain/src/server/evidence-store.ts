import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename, readdir, stat, rm, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import type { CommandDeps } from "./commands/deps.ts";
import { parseColumn } from "./store/references.ts";

type BB = CommandDeps["bb"];
type Store = CommandDeps["store"];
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
/** What an image's first bytes say it is, whatever its name says. */
export function imageType(bytes: Buffer) {
  const hex = bytes.subarray(0, 12).toString("hex");
  if (hex.startsWith("89504e470d0a1a0a")) return "image/png";
  if (hex.startsWith("ffd8ff")) return "image/jpeg";
  if (/^474946383[79]61/u.test(hex)) return "image/gif";
  return /^52494646.{8}57454250/u.test(hex) ? "image/webp" : null;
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
export async function localEvidence(bb: BB, token: string, id: string) {
  if (!safe(token) || !safe(id)) return;
  try {
    const dir = await root(bb);
    const path = async (ext: string) =>
      pathInside(dir, await realpath(pathInside(dir, token, id + ext)));
    const meta = metadata.parse(JSON.parse(await readFile(await path(".json"), "utf8")));
    const bin = await path(".bin");
    if ((await stat(bin)).size !== meta.size) return;
    const bytes = await readFile(bin);
    if (digest(bytes) !== meta.sha256) return;
    const mime = mimeFor(meta.fileName);
    return { ...meta, bytes, mime, isImage: imageType(bytes) === mime };
  } catch {
    return;
  }
}
async function put(bb: BB, token: string, name: string, data: string | Buffer) {
  if (!safe(token)) throw new Error("Invalid evidence identifier");
  const dir = pathInside(await root(bb), token);
  await mkdir(dir, { recursive: true });
  if ((await realpath(dir)) !== dir) throw new Error("Invalid evidence directory");
  const dest = join(dir, name);
  const tmp = dest + "." + randomUUID();
  await writeFile(tmp, data, { flag: "wx", mode: 0o600 });
  await rename(tmp, dest);
}
const uploadFile = async (bb: BB, token: string, index: number) =>
  pathInside(await root(bb), token, index + ".url");
/** Keep the address of an uploaded file until Linear has its attachment. */
export const keepUpload = (bb: BB, token: string, index: number, url: string) =>
  put(bb, token, index + ".url", url);
export async function keptUpload(bb: BB, token: string, index: number) {
  const kept = await readFile(await uploadFile(bb, token, index), "utf8").catch(() => null);
  return z.url().safeParse(kept).data ?? null;
}
export const dropUpload = async (bb: BB, token: string, index: number) =>
  rm(await uploadFile(bb, token, index), { force: true });
export async function mirror(
  bb: BB,
  token: string,
  id: string,
  fileName: string,
  bytes: Buffer,
  index: number,
) {
  if (!safe(id)) throw new Error("Invalid evidence identifier");
  await put(bb, token, id + ".bin", bytes);
  await put(
    bb,
    token,
    id + ".json",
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
  const pending = store?.pendingReportTokens() ?? new Set<string>();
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
