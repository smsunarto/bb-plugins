// What reading a file for a spec answers with: Load's parsed data, Snippet's
// text, and images and videos as data URLs or preview leases.
import * as z from "zod";
import { isLoadedValue, type LoadedData, type LoadFailure } from "../core/language/data";
import type { Value } from "../core/language/types";
import { schemaFor } from "./schema";

const loadFailureSchema = z.strictObject({
  ok: z.literal(false),
  error: z.string(),
  pending: z.literal(true).optional(),
});
schemaFor<LoadFailure>()(loadFailureSchema);

export const loadedDataSchema: z.ZodType<LoadedData, LoadedData> = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    value: z.custom<Value>(isLoadedValue, "not data a spec can hold"),
  }),
  loadFailureSchema,
]);

export const loadedImageSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), dataUrl: z.string() }),
  loadFailureSchema,
]);
export type LoadedImage = z.infer<typeof loadedImageSchema>;

/** A same-origin SDK preview lease, which streams a thread's video with range requests. */
export const loadedVideoSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    url: z.string(),
    expiresAtMs: z.number(),
    owned: z.literal(false),
  }),
  loadFailureSchema,
]);
export type LoadedVideo = z.infer<typeof loadedVideoSchema>;
