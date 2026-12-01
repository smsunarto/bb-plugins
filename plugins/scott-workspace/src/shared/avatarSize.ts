// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/avatarSize.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
// Remote faces at the size they're drawn. Slack and Asana hand out a person's photo (and an app's icon) in a fixed set
// of sizes, and yoji stores whichever one the API named, so a 48 px Slack photo ends up stretched over a 28 pt face on a
// 2x Mac or a 36 pt one on a 3x phone. sizedAvatar asks the same host for the smallest size that covers the face in
// device pixels. A URL it doesn't know comes back unchanged, and a face falls back to the stored URL when the sized one
// doesn't load.

const SLACK = [24, 32, 48, 72, 192, 512];
const ASANA = [21, 27, 36, 60, 128, 1024];

/** The smallest of `sizes` that covers `px`, else the largest. */
const cover = (sizes: number[], px: number): number =>
  sizes.find((s) => s >= px) ?? sizes[sizes.length - 1]!;

/** `url` asking for a picture at least `px` device pixels square, when its host serves several sizes. */
export function sizedAvatar(url: string, px: number): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  const need = Math.ceil(px);
  if (u.protocol !== "https:" || !(need > 0)) return url;
  if (u.hostname === "avatars.slack-edge.com") {
    const m = /_(\d+)(\.(?:jpe?g|png|gif|webp))$/i.exec(u.pathname);
    if (!m || !SLACK.includes(Number(m[1]))) return url;
    u.pathname = u.pathname.slice(0, m.index) + `_${cover(SLACK, need)}${m[2]}`;
    return u.toString();
  }
  if (
    u.hostname === "secure.gravatar.com" ||
    u.hostname === "www.gravatar.com" ||
    u.hostname === "gravatar.com"
  ) {
    if (!u.searchParams.has("s")) return url;
    u.searchParams.set("s", String(Math.min(need, 2048)));
    return u.toString();
  }
  if (u.hostname === "s3.amazonaws.com" && u.pathname.startsWith("/profile_photos/")) {
    const m = /_(\d+)x(\d+)(\.(?:jpe?g|png|gif|webp))$/i.exec(u.pathname);
    if (!m || m[1] !== m[2] || !ASANA.includes(Number(m[1]))) return url;
    const s = cover(ASANA, need);
    u.pathname = u.pathname.slice(0, m.index) + `_${s}x${s}${m[3]}`;
    return u.toString();
  }
  return url;
}

/** What a face tries in turn: the picture sized for it, then the stored URL when that differs; after the last, its initials. */
export function avatarSources(url: string | undefined, px: number): string[] {
  if (!url) return [];
  const sized = sizedAvatar(url, px);
  return sized === url ? [url] : [sized, url];
}
