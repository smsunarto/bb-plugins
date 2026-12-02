// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/titleLinks.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
// Raw links in a task title, folded into short chips for display: "Try https://x.com/maraquinn/status/1?s=46" reads
// "Try" and an x.com/maraquinn chip. The stored title never changes; editing it still shows the whole URL.

const URL_RE = /https?:\/\/[^\s<>]+[^\s<>.,;:!?'")\]]/gi;
const SEGMENT_MAX = 24;

export type TitlePart = { text: string } | { url: string; label: string };

/** A link as its host (no www.) plus its first path segment, without the scheme, query string or fragment. */
export function shortUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  const host = u.hostname.replace(/^www\./i, "");
  const seg = u.pathname.split("/").find(Boolean);
  if (!seg) return host;
  let s = seg;
  try {
    s = decodeURIComponent(seg);
  } catch {}
  return `${host}/${s.length > SEGMENT_MAX ? `${s.slice(0, SEGMENT_MAX - 1)}…` : s}`;
}

/** A title split into its plain text and its links, in order; a title with no link is one text part. */
export function titleParts(title: string): TitlePart[] {
  const out: TitlePart[] = [];
  let at = 0;
  for (const m of title.matchAll(URL_RE)) {
    if (m.index > at) out.push({ text: title.slice(at, m.index) });
    out.push({ url: m[0], label: shortUrl(m[0]) });
    at = m.index + m[0].length;
  }
  if (at < title.length || !out.length) out.push({ text: title.slice(at) });
  return out;
}
