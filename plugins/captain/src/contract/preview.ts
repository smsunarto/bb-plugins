import { z } from "zod";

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
