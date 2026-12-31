// What Video and VideoReview share: which paths they take, and the copy they play when the
// browser can't stream a recording.
import { fileName } from "../../../core/components/evidence/compare";
import type { UiRuntime, VideoUrl } from "../../block/runtime";

/** A copy is held in memory. */
const MAX_COPY_MB = 100;

export const UNPLAYABLE =
  "the file could not be loaded. It may be damaged or in a format this browser can't play. H.264 MP4 works in most browsers.";

/** A file path, not a URL or a network share. `C:\…` is a Windows path, not a scheme. */
export function isFilePath(src: string): boolean {
  if (src === "" || /^\s|\p{Cc}/u.test(src) || /^[\\/]{2}/.test(src)) return false;
  return !/^[a-z][a-z0-9+.-]*:/i.test(src) || /^[a-z]:[\\/]/i.test(src);
}

export function cannotPlay(src: string, why: string): string {
  return `Couldn't play ${fileName(src) || "the video"}: ${why}`;
}

/**
 * Downloads the whole recording. The caller revokes the URL. It keeps the link the browser
 * failed to stream: over bb connect, Chrome can often stream a link once it has failed on it,
 * so Retry and coming back to the thread may need no download until the page is reloaded.
 */
export async function copyVideo(
  src: string,
  load: NonNullable<UiRuntime["loadVideo"]>,
  signal: AbortSignal,
  onProgress?: () => void,
): Promise<VideoUrl> {
  const link = await load(src);
  if (!link.ok || link.owned) return link;
  try {
    const response = await fetch(link.url, { cache: "no-store", signal });
    if (!response.ok || !response.body) throw new Error(`bb answered ${response.status}`);
    const reader = response.body.getReader();
    const chunks: BlobPart[] = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // The reply may not say how long it is.
      bytes += value.byteLength;
      if (bytes > MAX_COPY_MB * 1024 * 1024) {
        void reader.cancel();
        return {
          ok: false,
          error: `it could not be streamed, and it is over ${MAX_COPY_MB} MB, too large to download here.`,
        };
      }
      chunks.push(value);
      onProgress?.();
    }
    const type = response.headers.get("content-type") ?? "";
    const url = URL.createObjectURL(new Blob(chunks, { type }));
    return { ok: true, url, expiresAtMs: null, owned: true };
  } catch (cause) {
    const why = cause instanceof Error ? cause.message : String(cause);
    return {
      ok: false,
      error: `it could not be streamed or downloaded (${why}). The file may be missing, or its machine offline.`,
    };
  }
}
