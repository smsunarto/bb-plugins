/**
 * Safe, bounded reads of untracked working-tree files for line counts and
 * unified-add patch synthesis. Uses `lstat` before opening (skipping vanished
 * files, symlinks, FIFOs, sockets, and directories), probes the first 8,000
 * bytes for NUL before reading further, handles short reads, and isolates
 * per-file failures so one bad file never breaks the entire read.
 */
import { lstat, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { FilePatch } from "../core/change.ts";
import { patchBody, quotePath } from "./parse.ts";

/** Bytes git checks for a NUL to call a file binary. */
export const BINARY_PROBE = 8_000;
const CHUNK_BYTES = 64 * 1024;

/** Reads up to `length` bytes starting at `position`, handling short reads until EOF. */
async function readFully(
  handle: FileHandle,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
): Promise<number> {
  let total = 0;
  while (total < length) {
    const { bytesRead } = await handle.read(
      buffer,
      offset + total,
      length - total,
      position + total,
    );
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return total;
}

function countNewlines(buffer: Buffer, length: number): number {
  let count = 0;
  for (let i = 0; i < length; i++) {
    if (buffer[i] === 10) count += 1;
  }
  return count;
}

async function countRemainingLines(
  handle: FileHandle,
  startPos: number,
  fileSize: number,
): Promise<{ lines: number; bytes: number; lastByte: number }> {
  const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, fileSize - startPos));
  let position = startPos;
  let lines = 0;
  let bytes = 0;
  let lastByte = 10;
  while (position < fileSize) {
    const wanted = Math.min(chunk.length, fileSize - position);
    const read = await readFully(handle, chunk, 0, wanted, position);
    if (read === 0) break;
    lines += countNewlines(chunk, read);
    lastByte = chunk[read - 1]!;
    bytes += read;
    position += read;
  }
  return { lines, bytes, lastByte };
}

/**
 * Counts lines in an untracked file without allocating its full size: probes
 * the first `BINARY_PROBE` bytes for NUL, then streams in 64 KB chunks.
 */
export async function countUntrackedFile(
  cwd: string,
  path: string,
  maxBytes: number,
): Promise<{ additions: number; binary: boolean }> {
  const fullPath = join(cwd, path);
  const info = await lstat(fullPath).catch(() => null);
  if (!info || !info.isFile() || info.size === 0 || info.size > maxBytes) {
    return { additions: 0, binary: false };
  }
  const handle = await open(fullPath, "r").catch(() => null);
  if (!handle) return { additions: 0, binary: false };
  try {
    const probeLen = Math.min(info.size, BINARY_PROBE);
    const probe = Buffer.allocUnsafe(probeLen);
    const probeRead = await readFully(handle, probe, 0, probeLen, 0);
    if (probe.subarray(0, probeRead).includes(0)) {
      return { additions: 0, binary: true };
    }
    let lines = countNewlines(probe, probeRead);
    let totalRead = probeRead;
    let lastByte = probeRead > 0 ? probe[probeRead - 1]! : 10;
    if (probeRead === probeLen && info.size > probeRead) {
      const rest = await countRemainingLines(handle, probeRead, info.size);
      lines += rest.lines;
      totalRead += rest.bytes;
      if (rest.bytes > 0) lastByte = rest.lastByte;
    }
    // A last line without a newline still counts.
    if (totalRead > 0 && lastByte !== 10) lines += 1;
    return { additions: lines, binary: false };
  } catch {
    return { additions: 0, binary: false };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Synthesizes a valid unified-add `FilePatch` for an untracked regular file
 * without spawning `git diff --no-index`. Returns `null` if the file vanished,
 * is not a regular file, or cannot be opened.
 */
export async function untrackedFilePatch(
  cwd: string,
  path: string,
  remainingChars: number,
  maxPatchChars: number,
): Promise<FilePatch | null> {
  const fullPath = join(cwd, path);
  const info = await lstat(fullPath).catch(() => null);
  if (!info || !info.isFile()) return null;
  if (info.size === 0) {
    return { path, kind: "added", previousPath: null, patch: "", truncated: false };
  }
  const handle = await open(fullPath, "r").catch(() => null);
  if (!handle) return null;
  try {
    const probeLen = Math.min(info.size, BINARY_PROBE);
    const probe = Buffer.allocUnsafe(probeLen);
    const probeRead = await readFully(handle, probe, 0, probeLen, 0);
    if (probe.subarray(0, probeRead).includes(0)) {
      return { path, kind: "added", previousPath: null, patch: "", truncated: false };
    }
    if (info.size > maxPatchChars || remainingChars <= 0) {
      return { path, kind: "added", previousPath: null, patch: "", truncated: true };
    }
    const bytes = Buffer.allocUnsafe(info.size);
    probe.copy(bytes, 0, 0, probeRead);
    const restRead =
      info.size > probeRead
        ? await readFully(handle, bytes, probeRead, info.size - probeRead, probeRead)
        : 0;
    const text = bytes.subarray(0, probeRead + restRead).toString("utf8");
    const trailingNewline = text.endsWith("\n");
    const rawLines = trailingNewline ? text.slice(0, -1).split("\n") : text.split("\n");
    const mode = (info.mode & 0o111) !== 0 ? "100755" : "100644";
    const before = quotePath(`a/${path}`);
    const after = quotePath(`b/${path}`);
    const header = [
      `diff --git ${before} ${after}`,
      `new file mode ${mode}`,
      "--- /dev/null",
      `+++ ${after}`,
      "",
    ].join("\n");
    const hunk =
      `@@ -0,0 +1,${rawLines.length} @@\n` +
      `${rawLines.map((line) => `+${line}`).join("\n")}\n` +
      (trailingNewline ? "" : "\\ No newline at end of file\n");
    const body = patchBody([hunk], Math.min(remainingChars, maxPatchChars));
    return {
      path,
      kind: "added",
      previousPath: null,
      patch: body.body === "" ? "" : header + body.body,
      truncated: body.truncated,
    };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}
