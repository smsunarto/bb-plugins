import type { ProjectScript } from "./thread-details.ts";

// Field rules the app shares with the server. No schemas: they would put zod in the app bundle.

export function isValidPreviewUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** `runOnWorktreeCreate` scripts default to async execution unless `async: false` is explicit. */
export function isAsyncWorktreeCreate(script: Pick<ProjectScript, "async">): boolean {
  return script.async ?? true;
}
