// What a web lookup (server/web/) answers with: photos with the credit their
// licence asks for, positions, and images as data URLs.
import * as z from "zod";

/** The deepest zoom OpenStreetMap serves tiles for. */
export const MAX_TILE_ZOOM = 19;

/** A photo found for a description, with what its licence asks to be credited. */
export const foundImageSchema = z.strictObject({
  /** https URL of a scaled rendition, sharp at chat width on a 2× screen. */
  url: z.string(),
  /** Full resolution, fetched only when this photo is opened. */
  originalUrl: z.string().optional(),
  width: z.number(),
  height: z.number(),
  title: z.string(),
  creator: z.string(),
  /** Short licence name ("CC BY-SA 4.0", "Public domain"). */
  license: z.string(),
  licenseUrl: z.string().nullable(),
  /** The file's page on Commons, which holds the full attribution. */
  sourceUrl: z.string(),
});
export type FoundImage = z.infer<typeof foundImageSchema>;

/** A Wikipedia article's lead photo, credited like a search result, with the article it came from. */
export const wikiPhotoSchema = foundImageSchema.extend({ articleUrl: z.string() });
export type WikiPhoto = z.infer<typeof wikiPhotoSchema>;

export const locatedSchema = z.strictObject({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});
export type Located = z.infer<typeof locatedSchema>;

/** A lookup that didn't happen; `off` when the webLookups setting is off. */
const webFailureSchema = z.strictObject({
  ok: z.literal(false),
  error: z.string(),
  off: z.boolean().optional(),
});
export type WebFailure = z.infer<typeof webFailureSchema>;

export const webImageSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), dataUrl: z.string() }),
  webFailureSchema,
]);
export type WebImage = z.infer<typeof webImageSchema>;

export const webSearchSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), image: foundImageSchema }),
  webFailureSchema,
]);
export type WebSearch = z.infer<typeof webSearchSchema>;

export const webPhotoSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), photo: wikiPhotoSchema }),
  webFailureSchema,
]);
export type WebPhoto = z.infer<typeof webPhotoSchema>;

export const webPlaceSchema = z.discriminatedUnion("ok", [
  locatedSchema.extend({ ok: z.literal(true) }),
  webFailureSchema,
]);
export type WebPlace = z.infer<typeof webPlaceSchema>;
