import { z } from "zod";

export const PREVIEW_LIMIT = 2 * 1024 * 1024;

/** The banner's one message for any image that did not load. Builds before BBP-157 also saved it. */
export const PREVIEW_FAILED = "Could not load image. Retry the attachment preview.";

/** Why a client could not show an image. Saved and logged, so it never carries a URL or token. */
export const previewFailure = z.union([
  z.enum([
    "connection failed",
    "timeout",
    "redirected",
    "unexpected address",
    "wrong size",
    "not an image",
    "decode failed",
  ]),
  z.templateLiteral(["HTTP ", z.number().int().min(100).max(599)]),
]);
export type PreviewFailureReason = z.infer<typeof previewFailure>;

/** The supported image type these bytes start as, whatever a name or header claims. */
export function imageType(bytes: Uint8Array) {
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  if (head.startsWith("\u0089PNG\r\n\u001a\n")) return "image/png";
  if (head.startsWith("\u00ff\u00d8\u00ff")) return "image/jpeg";
  if (/^GIF8[79]a/u.test(head)) return "image/gif";
  if (/^RIFF.{4}WEBP/su.test(head)) return "image/webp";
  return null;
}
