// Photos from the web, video and maps.
import type { CatalogComponentSpec } from "../spec";

export const MEDIA = {
  ImageSearch: {
    group: "Media",
    params: [
      { name: "query", kind: "string" },
      { name: "alt", kind: "string", optional: true },
      { name: "aspect", kind: "enum", optional: true, values: ["wide", "square", "tall"] },
    ],
    summary: "a credited web photo of a description, for things no file shows; wide by default",
  },
  Video: {
    group: "Media",
    evidence: true,
    params: [
      { name: "src", kind: "string" },
      { name: "poster", kind: "string", optional: true },
      { name: "caption", kind: "string", optional: true },
    ],
    summary:
      "play a workspace or $BB_THREAD_STORAGE video; prefer H.264 mp4; poster is an image path or https URL; controls, no autoplay. Download remote clips into $BB_THREAD_STORAGE first",
  },
  VideoReview: {
    group: "Media",
    params: [
      { name: "scenes", kind: "list" },
      { name: "mode", kind: "enum", values: ["before", "after", "wipe"], optional: true },
    ],
    summary:
      "inspect motion, step frames or compare aligned clips: [{name, after, before?, fps, markers?: [{frame, label}]}]. Local video paths, same start and constant fps per pair, zero-based frames. Use Video for playback alone",
  },
  Gallery: {
    group: "Media",
    evidence: true,
    params: [
      { name: "images", kind: "list" },
      { name: "columns", kind: "number", optional: true },
    ],
    summary: "paths, https URLs or {src|query, caption?}",
  },
  Map: {
    group: "Media",
    params: [
      { name: "places", kind: "list" },
      { name: "route", kind: "boolean", optional: true },
      { name: "tour", kind: "boolean", optional: true },
    ],
    summary:
      "{name, lat?, lng?, note?, day?, wiki?: Wikipedia title (credited photo)}; names without lat/lng are looked up; route joins them day by day; tour drops pins in turn",
  },
  Hotspots: {
    group: "Media",
    params: [
      { name: "image", kind: "string" },
      { name: "points", kind: "list" },
    ],
    summary: "numbered pins on an image: {x, y (% across, down), title, text?}",
  },
} as const satisfies Record<string, CatalogComponentSpec>;
