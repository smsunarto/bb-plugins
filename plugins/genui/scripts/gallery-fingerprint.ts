// What a gallery example's measured size depends on: its spec, and every file
// in gallery/ it reads or shows (its Loads and Snippets, images and videos), as
// the DSL's own parser finds them. measure-gallery.mjs stores the fingerprint
// with each size (it runs this file with bun, which prints them all);
// gallery.test.ts compares it, so a changed spec or fixture needs a new
// measurement.
//
//   bun scripts/gallery-fingerprint.ts   prints {"<spec>.ui": "<fingerprint>", …}
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { collectLoads, compile } from "../src/core/language";

/** Every string literal in a parsed program: the paths its Images and Videos show among them. */
function stringLiterals(value: unknown, found: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) stringLiterals(item, found);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  const node = value as { type?: unknown; value?: unknown };
  if (node.type === "literal" && typeof node.value === "string") found.add(node.value);
  for (const child of Object.values(value)) stringLiterals(child, found);
}

/** Files in `galleryDir` that `source` reads or names, relative with `/` and sorted. */
export function galleryInputs(galleryDir: string, source: string): string[] {
  const { program } = compile(source);
  if (program === null) return [];
  const named = new Set(collectLoads(program).map((request) => request.path));
  stringLiterals(program, named);
  const root = path.resolve(galleryDir);
  const files = new Set<string>();
  for (const candidate of named) {
    if (candidate === "" || candidate.includes("://") || path.isAbsolute(candidate)) continue;
    const target = path.resolve(root, candidate);
    if (!target.startsWith(root + path.sep)) continue;
    try {
      if (statSync(target).isFile())
        files.add(path.relative(root, target).split(path.sep).join("/"));
    } catch {
      // Not a file in gallery/: text, or a file read from elsewhere.
    }
  }
  return [...files].sort();
}

/** The fingerprint of `name` (a gallery/*.ui spec) and the files it reads, 10 hex digits. */
export function galleryFingerprint(galleryDir: string, name: string): string {
  const source = readFileSync(path.join(galleryDir, name));
  const hash = createHash("sha1").update(source);
  for (const input of galleryInputs(galleryDir, source.toString("utf8"))) {
    hash.update(`\0${input}\0`).update(readFileSync(path.join(galleryDir, input)));
  }
  return hash.digest("hex").slice(0, 10);
}

if (import.meta.main) {
  const galleryDir = path.join(import.meta.dirname, "..", "gallery");
  const specs = readdirSync(galleryDir).filter((name) => name.endsWith(".ui"));
  console.log(
    JSON.stringify(
      Object.fromEntries(specs.map((name) => [name, galleryFingerprint(galleryDir, name)])),
    ),
  );
}
