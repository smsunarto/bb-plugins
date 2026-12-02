// What a gallery example's measured size depends on: its spec, and every file
// in gallery/ the spec names (what it Loads, its Snippets, images and videos).
// measure-gallery.mjs stores it with each size; gallery.test.ts compares it, so
// a changed spec or fixture needs a new measurement.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

/** Files in `galleryDir` named by a string literal in `source`, relative and sorted. */
export function galleryInputs(galleryDir, source) {
  const root = path.resolve(galleryDir);
  const found = new Set();
  for (const [, literal] of source.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)) {
    if (literal === "" || literal.includes("://") || path.isAbsolute(literal)) continue;
    const target = path.resolve(root, literal);
    if (!target.startsWith(root + path.sep)) continue;
    try {
      if (statSync(target).isFile())
        found.add(path.relative(root, target).split(path.sep).join("/"));
    } catch {
      // Not a file in gallery/: text, or a file read from elsewhere.
    }
  }
  return [...found].sort();
}

/** The fingerprint of `name` (a gallery/*.ui spec) and the files it names, 10 hex digits. */
export function galleryFingerprint(galleryDir, name) {
  const source = readFileSync(path.join(galleryDir, name));
  const hash = createHash("sha1").update(source);
  for (const input of galleryInputs(galleryDir, source.toString("utf8"))) {
    hash.update(`\0${input}\0`).update(readFileSync(path.join(galleryDir, input)));
  }
  return hash.digest("hex").slice(0, 10);
}
