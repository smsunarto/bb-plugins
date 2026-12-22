import { z } from "zod";

export const PREVIEW_LIMIT = 2 * 1024 * 1024;

/** The banner's one message for any image that did not load. Builds before BBP-157 also saved it. */
export const PREVIEW_FAILED = "Could not load image. Retry the attachment preview.";

/**
 * The status says nothing about the file. It comes from the sign-in (401), from bb while
 * the plugin reloads (500 or 503), or from a proxy in front of bb (502 and up).
 */
export const notAboutFile = (status: number) => status === 401 || status >= 500;

/** Why a client could not show an image. Saved and logged, so only these exact texts pass. */
export const previewFailure = z.union([
  z.enum(["decode failed", "not allowed"]),
  z
    .string()
    .regex(/^HTTP [1-5][0-9]{2}$/u)
    .refine((reason) => !notAboutFile(Number(reason.slice(5)))),
]);
export type PreviewFailure = z.infer<typeof previewFailure>;
