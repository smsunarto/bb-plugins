import { createHash, randomBytes } from "node:crypto";

/** Top-level folders inside the synced source tree (and every host mirror). */
export const SYNC_ROOTS = ["instructions", "rules", "skills", "conflicts"] as const;
export type SyncRoot = (typeof SYNC_ROOTS)[number];

/** Top-level folders always created when initializing a source tree or mirror. */
export const INIT_SYNC_ROOTS = ["instructions", "rules", "skills"] as const;

/** Maximum single file size synced across machines (matches the catalog tree budget). */
export const MAX_SYNC_FILE_BYTES = 5 * 1024 * 1024;
/** Maximum total files walked or synced in one tree. */
export const MAX_SYNC_FILES = 5_000;
/** Maximum total byte budget walked or synced across one entire tree. */
export const MAX_SYNC_TOTAL_BYTES = 50 * 1024 * 1024;
/** Raw-byte target per host read RPC call (base64 expands by 4/3; daemon cap is 8 MiB). */
export const READ_BATCH_BYTES = 2 * 1024 * 1024;
/** Raw-byte target per host write RPC call (daemon input cap is 32 MiB). */
export const WRITE_BATCH_BYTES = 4 * 1024 * 1024;
/** Maximum length of one relative sync path in bytes. */
export const MAX_SYNC_PATH_BYTES = 512;

export type FileDigest = {
  sha256: string;
  executable: boolean;
  size: number;
};

export type SyncManifest = Record<string, FileDigest>;

export type WalkResult = {
  manifest: SyncManifest;
  symlinks: string[];
  tooLarge: string[];
  truncated: boolean;
};

const SYNC_ROOT_SET = new Set<string>(SYNC_ROOTS);
// eslint-disable-next-line no-control-regex -- intentionally rejects NUL and ASCII control chars
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

export function sha256Bytes(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Whether a single directory/file basename is transient editor or OS junk. */
export function isIgnoredEntryName(name: string): boolean {
  if (name === ".DS_Store" || name === ".git") return true;
  if (name.startsWith("._") || name.startsWith(".#") || name.startsWith(".sync-tmp-")) return true;
  if (name.endsWith(".swp") || name.endsWith(".swo") || name.endsWith("~") || name.endsWith(".tmp"))
    return true;
  return false;
}

/**
 * Validates a POSIX relative path inside the synced source tree.
 * Only paths under `instructions/`, `rules/`, `skills/`, or `conflicts/` are allowed.
 */
export function isSafeSyncPath(relPath: string): boolean {
  if (relPath.length === 0 || Buffer.byteLength(relPath, "utf8") > MAX_SYNC_PATH_BYTES)
    return false;
  if (relPath.includes("\\") || CONTROL_CHARS.test(relPath)) return false;
  if (relPath.startsWith("/") || relPath.endsWith("/")) return false;
  const segments = relPath.split("/");
  if (segments.length < 2) return false;
  if (!SYNC_ROOT_SET.has(segments[0]!)) return false;
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") return false;
    if (isIgnoredEntryName(segment)) return false;
  }
  return true;
}

/** Safe lowercase slug derived from a host name or id, for conflict folder names. */
export function sanitizeSlug(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || "host";
}

/** Compact UTC timestamp `YYYYMMDD-HHmmss` for conflict copy paths. */
export function conflictTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  );
}

/** Slices `text` to at most `maxBytes` UTF-8 bytes without splitting a multi-byte character. */
function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "";
  let used = 0;
  for (const ch of text) {
    const len = Buffer.byteLength(ch, "utf8");
    if (used + len > maxBytes) break;
    out += ch;
    used += len;
  }
  return out;
}

/**
 * Where a host's conflicting copy of `relPath` is saved inside `source/conflicts/`.
 * Strips nested conflict prefixes, disambiguates same-second collisions, and guarantees
 * the resulting path stays within `MAX_SYNC_PATH_BYTES`.
 */
export function conflictPathFor(
  relPath: string,
  hostSlug: string,
  timestamp: string,
  disambiguator = randomBytes(3).toString("hex"),
): string {
  // Strip any existing `conflicts/<folder>/` prefix so repeated conflicts never nest.
  let inner = relPath;
  while (inner.startsWith("conflicts/")) {
    const rest = inner.slice("conflicts/".length);
    const slash = rest.indexOf("/");
    if (slash <= 0 || slash === rest.length - 1) {
      inner = rest;
      break;
    }
    inner = rest.slice(slash + 1);
  }
  const suffix = sanitizeSlug(disambiguator).slice(0, 12) || randomBytes(3).toString("hex");
  const prefix = `conflicts/${sanitizeSlug(hostSlug)}-${timestamp}-${suffix}/`;
  const candidate = `${prefix}${inner}`;
  if (Buffer.byteLength(candidate, "utf8") <= MAX_SYNC_PATH_BYTES && isSafeSyncPath(candidate)) {
    return candidate;
  }

  // Bound overly long inner paths by keeping a hash + safe tail/extension within 512 bytes.
  const hash = sha256Bytes(inner).slice(0, 12);
  const lastSlash = inner.lastIndexOf("/");
  const baseName = lastSlash >= 0 ? inner.slice(lastSlash + 1) : inner;
  const dot = baseName.lastIndexOf(".");
  const rawExt = dot > 0 && baseName.length - dot <= 16 ? baseName.slice(dot) : "";
  const ext = isIgnoredEntryName(`x${rawExt}`) ? "" : rawExt;
  const budget = MAX_SYNC_PATH_BYTES - Buffer.byteLength(prefix, "utf8");
  const tail = `-${hash}${ext}`;
  const stemBudget = Math.max(1, budget - Buffer.byteLength(tail, "utf8"));
  // Trim directories/segments from the end to fit safely without trailing slashes or dots.
  const clipped = sliceUtf8Bytes(inner.replace(/\/+$/, ""), stemBudget)
    .split("/")
    .filter((s) => s.length > 0 && s !== "." && s !== ".." && !isIgnoredEntryName(s))
    .join("/");
  const safeStem = clipped.length > 0 ? clipped.replace(/\/+$/, "") : "file";
  const bounded = `${prefix}${sliceUtf8Bytes(safeStem, stemBudget).replace(/\/+$/, "") || "file"}${tail}`;
  return isSafeSyncPath(bounded) ? bounded : `${prefix}conflict-${hash}${ext}`;
}

/** True when two file digests have identical content hash and executable bit. */
export function sameDigest(a: FileDigest | undefined, b: FileDigest | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return a.sha256 === b.sha256 && a.executable === b.executable;
}

/** True when two manifests have identical paths, hashes, and executable bits. */
export function sameManifest(a: SyncManifest, b: SyncManifest): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(b, key)) return false;
    if (!sameDigest(a[key], b[key])) return false;
  }
  return true;
}
