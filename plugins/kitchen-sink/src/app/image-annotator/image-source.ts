/**
 * Read the bytes behind an image the page shows, so the annotator can draw it
 * onto a canvas without tainting it. The annotator never writes them back:
 * the original stays as it is.
 */

/** The project-attachment read the browser SDK offers; works over remote and mobile transports. */
export interface AttachmentReader {
  read(args: { projectId: string; path: string }): Promise<{ bytes: Uint8Array; mimeType: string }>;
}

/** The image could not be read; `message` is safe to show. */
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

/** The file name to give the annotated copy, from the alt text or the URL. */
export function imageName(src: string, alt: string, base: string): string {
  const fromAlt = alt.trim();
  if (fromAlt && fromAlt.length <= 80) return fromAlt;
  try {
    const url = new URL(src, base);
    const segments = (url.searchParams.get("path") ?? url.pathname).split("/");
    const last = segments.reverse().find(Boolean);
    if (last && !url.protocol.startsWith("data") && !url.protocol.startsWith("blob"))
      return decodeURIComponent(last);
  } catch {
    // Not a URL: fall through to the generic name.
  }
  return "image";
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
    fetch: get = fetch,
  }: { attachments: AttachmentReader; origin: string; fetch?: typeof fetch },
): Promise<Blob> {
  const url = new URL(src, origin);
  const attachment = projectAttachmentOf(url, origin);
  if (attachment) {
    const { bytes, mimeType } = await attachments.read(attachment);
    return new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mimeType });
  }
  const local = url.origin === origin || url.protocol === "data:" || url.protocol === "blob:";
  let response: Response;
  try {
    response = await get(
      url.href,
      local ? { credentials: "include" } : { mode: "cors", credentials: "omit" },
    );
  } catch {
    throw new ImageSourceError(
      local ? "Couldn't load this image" : `Can't edit images from ${url.host}`,
    );
  }
  if (!response.ok) throw new ImageSourceError(`Couldn't load this image (${response.status})`);
  const blob = await response.blob();
  if (blob.type && !blob.type.startsWith("image/"))
    throw new ImageSourceError("This file isn't an image");
  return blob;
}
