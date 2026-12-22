import { z } from "zod";

export const PREVIEW_LIMIT = 2 * 1024 * 1024;

/** The banner's one message for any image that did not load. Builds before BBP-157 also saved it. */
export const PREVIEW_FAILED = "Could not load image. Retry the attachment preview.";

const FAILURES = [
  "connection failed",
  "timeout",
  "redirected",
  "unexpected address",
  "wrong size",
  "not an image",
  "decode failed",
] as const;
export type PreviewFailureReason = (typeof FAILURES)[number] | `HTTP ${number}`;
/**
 * Why a client could not show an image. Saved and logged, so only these exact texts pass.
 * A template literal would not do: zod ignores a number's range and length inside one.
 */
export const previewFailure = z.union([
  z.enum(FAILURES),
  z.string().regex(/^HTTP [1-5][0-9]{2}$/u),
]);

/** The supported image type these bytes start as, whatever a name or header claims. */
export function imageType(bytes: Uint8Array) {
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  if (head.startsWith("\u0089PNG\r\n\u001a\n")) return "image/png";
  if (head.startsWith("\u00ff\u00d8\u00ff")) return "image/jpeg";
  if (/^GIF8[79]a/u.test(head)) return "image/gif";
  if (/^RIFF.{4}WEBP/su.test(head)) return "image/webp";
  return null;
}
