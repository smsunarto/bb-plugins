import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * BB 0.51+ can split the app. Use its manifest so stale chunks and server code
 * never count. Treat all chunks as eager if the builder omits the entry list.
 */
export function appBundle(dist: string) {
  const path = join(dist, "app.meta.json");
  const meta = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const chunks = chunkNames(meta.chunks);
  const entry = chunkNames(meta.entryChunks ?? chunks);
  if (entry.some((file) => !chunks.includes(file))) {
    throw new Error(`${path} lists an entry chunk outside the app bundle`);
  }
  return {
    all: ["app.js", ...chunks],
    initial: ["app.js", ...entry],
    split: meta.artifactFormatVersion === 2 || chunks.length > 0,
  };
}

function chunkNames(value: unknown = []): string[] {
  if (!Array.isArray(value) || !value.every((file) => typeof file === "string")) {
    throw new Error("Expected a list of JavaScript chunk paths");
  }
  return [...new Set<string>(value)];
}
