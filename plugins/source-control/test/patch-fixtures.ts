import { readFileSync } from "node:fs";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";

const FIXTURES_DIR = join(import.meta.dirname, "fixtures/patch-file");
const ARCHIVE_PATH = join(FIXTURES_DIR, "fixtures.json.br");

let cached: Record<string, string> | null = null;

function loadArchive(): Record<string, string> {
  if (cached !== null) return cached;
  const raw = readFileSync(ARCHIVE_PATH);
  cached = JSON.parse(brotliDecompressSync(raw).toString("utf8")) as Record<string, string>;
  return cached;
}

/** All packed fixture relative paths (POSIX slashes, sorted). */
export function listPatchFixtures(): string[] {
  return Object.keys(loadArchive()).sort();
}

/** Raw bytes of a packed patch fixture. */
export function readPatchFixtureBytes(name: string): Uint8Array<ArrayBuffer> {
  const encoded = loadArchive()[name];
  if (encoded === undefined) throw new Error(`Unknown patch fixture: ${name}`);
  const raw = Buffer.from(encoded, "base64");
  const out = new Uint8Array(raw.byteLength);
  out.set(raw);
  return out;
}

/** UTF-8 text of a packed patch fixture. */
export function readPatchFixture(name: string): string {
  const encoded = loadArchive()[name];
  if (encoded === undefined) throw new Error(`Unknown patch fixture: ${name}`);
  return Buffer.from(encoded, "base64").toString("utf8");
}

/** Absolute path to the patch-file fixtures directory (for auxiliary archives such as review-corpus.json.br). */
export const PATCH_FIXTURES_DIR = FIXTURES_DIR;

/**
 * Rewrite `a/` and `b/` git diff prefixes (e.g. `""`/`""` for `--no-prefix`,
 * or `"old/"`/`"new/"` for `--src-prefix`/`--dst-prefix`) in file headers only.
 */
export function rewriteGitPrefixes(text: string, src: string, dst: string): string {
  let inHeader = false;
  return text
    .split("\n")
    .map((line) => {
      if (line.startsWith("diff --git ")) {
        inHeader = true;
        const rest = line.slice("diff --git ".length);
        if (rest.startsWith('"a/')) {
          const mid = rest.indexOf('" "b/');
          return `diff --git "${src}${rest.slice(3, mid)}" "${dst}${rest.slice(mid + 5)}`;
        }
        const half = (rest.length - 1) / 2;
        if (
          Number.isInteger(half) &&
          rest[half] === " " &&
          rest.startsWith("a/") &&
          rest.slice(half + 1, half + 3) === "b/" &&
          rest.slice(2, half) === rest.slice(half + 3)
        ) {
          const path = rest.slice(2, half);
          return `diff --git ${src}${path} ${dst}${path}`;
        }
        const mid = rest.indexOf(" b/");
        return `diff --git ${src}${rest.slice(2, mid)} ${dst}${rest.slice(mid + 3)}`;
      }
      if (line.startsWith("@@ ")) {
        inHeader = false;
        return line;
      }
      if (!inHeader) return line;
      if (line.startsWith('--- "a/')) return `--- "${src}${line.slice(7)}`;
      if (line.startsWith("--- a/")) return `--- ${src}${line.slice(6)}`;
      if (line.startsWith('+++ "b/')) return `+++ "${dst}${line.slice(7)}`;
      if (line.startsWith("+++ b/")) return `+++ ${dst}${line.slice(6)}`;
      if (line.startsWith("Binary files a/") && line.includes(" and b/")) {
        return line
          .replace(/^Binary files a\//, `Binary files ${src}`)
          .replace(/ and b\//, ` and ${dst}`);
      }
      return line;
    })
    .join("\n");
}
