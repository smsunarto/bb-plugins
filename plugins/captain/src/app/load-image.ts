import { imageType, PREVIEW_LIMIT, type PreviewFailureReason } from "../contract/preview.ts";

/** A download that failed for a nameable reason. A transient one is worth another try. */
export class ImageFailure extends Error {
  readonly reason: PreviewFailureReason;
  readonly transient: boolean;
  constructor(reason: PreviewFailureReason, transient = false) {
    super(reason);
    this.reason = reason;
    this.transient = transient;
  }
}

const STALL_MS = 15_000;
// The last wait has no try after it. A closing page fails its own requests first, and
// this lets it close before that failure is reported as the image's.
const WAITS_MS = [1000, 4000, 1000];

/** Resolves after `ms`, or once the browser is back online if that is later. */
function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const done = () => {
      if (navigator.onLine) resolve();
      else window.addEventListener("online", () => resolve(), { once: true, signal });
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

/** Runs `run` up to three times while it fails transiently. Rejects at once when aborted. */
export async function withRetry<T>(
  run: () => Promise<T>,
  transient: (error: unknown) => boolean,
  signal: AbortSignal,
  onRetry?: () => void,
): Promise<T> {
  let tries = 0;
  for (;;) {
    try {
      return await run();
    } catch (error) {
      signal.throwIfAborted();
      if (!transient(error)) throw error;
      // Failing while offline says nothing about the image, so it costs no try.
      const offline = !navigator.onLine;
      onRetry?.();
      await pause(WAITS_MS[tries]!, signal);
      if (!offline && ++tries === WAITS_MS.length) throw error;
    }
  }
}

/**
 * Reads exactly `size` bytes. Headers decide nothing: bb Connect streams responses
 * without a Content-Length, and a proxy that compresses one changes it.
 */
async function download(url: string, size: number, signal: AbortSignal) {
  const attempt = new AbortController();
  let stalled = false;
  const stall = () => {
    stalled = true;
    attempt.abort();
  };
  let timer = setTimeout(stall, STALL_MS);
  try {
    const response = await fetch(url, {
      signal: AbortSignal.any([signal, attempt.signal]),
      redirect: "manual",
    });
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
      clearTimeout(timer);
      timer = setTimeout(stall, STALL_MS);
      if (offset + value.length > size) throw new ImageFailure("wrong size");
      bytes.set(value, offset);
      offset += value.length;
    }
    if (offset !== size) throw new ImageFailure("wrong size", true);
    return bytes;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ImageFailure) throw error;
    throw new ImageFailure(stalled ? "timeout" : "connection failed", true);
  } finally {
    clearTimeout(timer);
    // Drops whatever a rejected response still has to send.
    attempt.abort();
  }
}

/** Downloads an image of a known size as a data URL. Rejects with ImageFailure. */
export async function loadImage(
  url: string,
  size: number,
  signal: AbortSignal,
  onRetry?: () => void,
) {
  if (!Number.isSafeInteger(size) || size <= 0 || size > PREVIEW_LIMIT)
    throw new ImageFailure("wrong size");
  const bytes = await withRetry(
    () => download(url, size, signal),
    (error) => error instanceof ImageFailure && error.transient,
    signal,
    onRetry,
  );
  const type = imageType(bytes);
  if (type === null) throw new ImageFailure("not an image");
  const src = await new Promise<string>((resolve, reject) => {
    const file = new FileReader();
    file.addEventListener("load", () => resolve(String(file.result)));
    file.addEventListener("error", () => reject(new ImageFailure("decode failed")));
    file.readAsDataURL(new Blob([bytes], { type }));
  });
  signal.throwIfAborted();
  return src;
}
