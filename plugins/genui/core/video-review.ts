export type ReviewMode = "before" | "after" | "wipe";

export type ReviewScene = {
  name: string;
  before: string | null;
  after: string;
  fps: number;
  markers: { frame: number; label: string }[];
};

type Review = { ok: true; scenes: ReviewScene[]; mode: ReviewMode } | { ok: false; error: string };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function label(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isMode(value: unknown): value is ReviewMode {
  return value === "before" || value === "after" || value === "wipe";
}

function readMarkers(value: unknown): ReviewScene["markers"] | null {
  if (value == null) return [];
  if (!Array.isArray(value)) return null;
  const markers: ReviewScene["markers"] = [];
  for (const item of value) {
    if (
      !record(item) ||
      !label(item.label) ||
      typeof item.frame !== "number" ||
      !Number.isSafeInteger(item.frame) ||
      item.frame < 0
    )
      return null;
    markers.push({ frame: item.frame, label: label(item.label) });
  }
  return markers.sort((a, b) => a.frame - b.frame);
}

/** The same shape drives playback, file validation and the text fallback. */
export function readVideoReview(value: unknown, mode: unknown): Review {
  if (!Array.isArray(value) || !value.length)
    return { ok: false, error: "VideoReview needs at least one scene with name, after and fps." };
  if (mode != null && !isMode(mode))
    return { ok: false, error: "VideoReview mode must be before, after or wipe." };
  const scenes: ReviewScene[] = [];
  for (const item of value) {
    const at = `VideoReview scene ${scenes.length + 1}`;
    if (!record(item) || !label(item.name) || !label(item.after))
      return { ok: false, error: `${at} needs a name and an after video path.` };
    if (item.before != null && !label(item.before))
      return { ok: false, error: `${at} needs a nonempty before video path or no before field.` };
    if (typeof item.fps !== "number" || !Number.isFinite(item.fps) || item.fps <= 0)
      return { ok: false, error: `${at} needs a positive fps matching the clip.` };
    const markers = readMarkers(item.markers);
    if (!markers)
      return { ok: false, error: `${at} markers need a label and a nonnegative integer frame.` };
    scenes.push({
      name: label(item.name),
      before: label(item.before) || null,
      after: label(item.after),
      fps: item.fps,
      markers,
    });
  }
  return { ok: true, scenes, mode: mode ?? "after" };
}
