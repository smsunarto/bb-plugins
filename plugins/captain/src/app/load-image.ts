import { imageType, PREVIEW_LIMIT, type PreviewFailureReason } from "../contract/preview.ts";

/**
 * A try that did not end in an image. A transient one is worth another try. The reason
 * is null when the server never said what the file is, which is no fault of the image's.
 */
export class ImageFailure extends Error {
  readonly reason: PreviewFailureReason | null;
  readonly transient: boolean;
  constructor(reason: PreviewFailureReason | null, transient = false) {
    super(reason ?? "no answer");
    this.reason = reason;
    this.transient = transient;
  }
}

/**
 * Reads exactly `size` bytes. Headers decide nothing: bb Connect streams responses
 * without a Content-Length, and a proxy that compresses one changes it.
 */
async function download(url: string, size: number, signal: AbortSignal, onData: () => void) {
  const response = await fetch(url, { signal, redirect: "manual" });
  if (response.type === "opaqueredirect") throw new ImageFailure("redirected");
  const { ok, status } = response;
  if (!ok)
    throw new ImageFailure(`HTTP ${status}`, status >= 500 || status === 408 || status === 429);
  const reader = response.body?.getReader();
  if (!reader) throw new ImageFailure("wrong size", true);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    onData();
    if (offset + value.length > size) throw new ImageFailure("wrong size");
    bytes.set(value, offset);
    offset += value.length;
  }
  if (offset !== size) throw new ImageFailure("wrong size", true);
  return bytes;
}

/**
 * Downloads an image of a known size as a data URL, or rejects with ImageFailure.
 * The caller aborts `signal` afterwards to drop whatever a rejected response still sends.
 */
export async function loadImage(
  url: string,
  size: number,
  signal: AbortSignal,
  onData: () => void,
) {
  if (!Number.isSafeInteger(size) || size <= 0 || size > PREVIEW_LIMIT)
    throw new ImageFailure("wrong size");
  const bytes = await download(url, size, signal, onData).catch((error: unknown) => {
    throw error instanceof ImageFailure ? error : new ImageFailure("connection failed", true);
  });
  const type = imageType(bytes);
  if (type === null) throw new ImageFailure("not an image");
  return new Promise<string>((resolve, reject) => {
    const file = new FileReader();
    file.addEventListener("load", () => resolve(String(file.result)));
    file.addEventListener("error", () => reject(new ImageFailure("decode failed")));
    file.readAsDataURL(new Blob([bytes], { type }));
  });
}
