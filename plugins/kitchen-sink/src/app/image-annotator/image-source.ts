/**
 * Read the bytes behind an image the page shows, so the annotator can draw it
 * onto a canvas without tainting it. The annotator never writes them back:
 * the original stays as it is.
 */

/** The project-attachment read the browser SDK offers; works over remote and mobile transports. */
export interface AttachmentReader {
  read(args: {
    projectId: string;
    path: string;
    signal?: AbortSignal;
  }): Promise<{ bytes: Uint8Array; mimeType: string }>;
}

/** The image could not be read or can't be annotated; `message` is safe to show. */
export class ImageSourceError extends Error {}

const ATTACHMENT_PATH = /\/projects\/([^/]+)\/attachments\/content$/;

/** A bb project-attachment URL (`…/projects/<id>/attachments/content?path=…`), or null. */
export function projectAttachmentOf(
  url: URL,
  origin: string,
): { projectId: string; path: string } | null {
  if (url.origin !== origin) return null;
  const match = ATTACHMENT_PATH.exec(url.pathname);
  const path = url.searchParams.get("path");
  if (!match?.[1] || !path) return null;
  return { projectId: decodeURIComponent(match[1]), path };
}

/** The raster formats the annotator draws, by their leading bytes. */
const SIGNATURES: readonly { type: string; test: (bytes: Uint8Array) => boolean }[] = [
  { type: "image/png", test: (b) => starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  { type: "image/jpeg", test: (b) => starts(b, [0xff, 0xd8, 0xff]) },
  { type: "image/gif", test: (b) => ascii(b, 0, "GIF87a") || ascii(b, 0, "GIF89a") },
  { type: "image/webp", test: (b) => ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP") },
  { type: "image/bmp", test: (b) => ascii(b, 0, "BM") },
  { type: "image/avif", test: (b) => ascii(b, 4, "ftypavif") || ascii(b, 4, "ftypavis") },
];

function starts(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return prefix.every((value, index) => bytes[index] === value);
}

function ascii(bytes: Uint8Array, offset: number, text: string): boolean {
  return [...text].every((char, index) => bytes[offset + index] === char.charCodeAt(0));
}

/**
 * The image as an inert raster blob, typed from its bytes rather than the
 * server's word or the file name. SVG (which can carry script and would run
 * on bb's origin from a `blob:` URL) and anything else unrecognised are refused.
 */
export function rasterBlob(bytes: Uint8Array): Blob {
  const format = SIGNATURES.find(({ test }) => test(bytes));
  if (format) return new Blob([bytes as Uint8Array<ArrayBuffer>], { type: format.type });
  const head = new TextDecoder().decode(bytes.subarray(0, 1024)).trimStart().toLowerCase();
  if (head.startsWith("<") && head.includes("<svg")) {
    throw new ImageSourceError("Can't annotate SVG images");
  }
  throw new ImageSourceError("Can't annotate this kind of image");
}

/**
 * The image's bytes. Project attachments go through the SDK; same-origin and
 * `data:`/`blob:` URLs are fetched; a web image is fetched only when its host
 * allows cross-origin reads, and otherwise fails with "Can't edit images from <host>".
 */
export async function loadImageBlob(
  src: string,
  {
    attachments,
    origin,
    signal,
    fetch: get = fetch,
  }: { attachments: AttachmentReader; origin: string; signal?: AbortSignal; fetch?: typeof fetch },
): Promise<Blob> {
  const url = new URL(src, origin);
  const attachment = projectAttachmentOf(url, origin);
  if (attachment) {
    const { bytes } = await attachments.read({ ...attachment, signal });
    return rasterBlob(bytes);
  }
  if (url.protocol === "data:" && /^data:image\/svg/i.test(url.href)) {
    throw new ImageSourceError("Can't annotate SVG images");
  }
  const local = url.origin === origin || url.protocol === "data:" || url.protocol === "blob:";
  let response: Response;
  try {
    response = await get(
      url.href,
      local ? { credentials: "include", signal } : { mode: "cors", credentials: "omit", signal },
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ImageSourceError(
      local ? "Couldn't load this image" : `Can't edit images from ${url.host}`,
    );
  }
  if (!response.ok) throw new ImageSourceError(`Couldn't load this image (${response.status})`);
  return rasterBlob(new Uint8Array(await response.arrayBuffer()));
}
