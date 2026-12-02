// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/icons.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// Icons ported from the mockup's `I`, sIcon() and pIcon().
import { memo, useState, type ReactElement } from "react";
import { avatarSources } from "../../shared/avatarSize";
import type { Status } from "../../shared/types";

const W14 = { width: 14, height: 14, viewBox: "0 0 14 14" };

export function StatusIcon({ s }: { s: Status | "waiting" }): ReactElement {
  if (s === "backlog")
    return (
      <svg {...W14}>
        <circle
          cx="7"
          cy="7"
          r="5.6"
          fill="none"
          style={{ stroke: "var(--icon)" }}
          strokeWidth="1.4"
          strokeDasharray="1.4 1.95"
        />
      </svg>
    );
  if (s === "todo")
    return (
      <svg {...W14}>
        <circle
          cx="7"
          cy="7"
          r="5.6"
          fill="none"
          style={{ stroke: "var(--text-2)" }}
          strokeWidth="1.4"
        />
      </svg>
    );
  if (s === "progress")
    return (
      <svg {...W14}>
        <circle
          cx="7"
          cy="7"
          r="5.6"
          fill="none"
          style={{ stroke: "var(--yellow)" }}
          strokeWidth="1.4"
        />
        <path d="M7 3.4A3.6 3.6 0 0 1 7 10.6Z" style={{ fill: "var(--yellow)" }} />
      </svg>
    );
  if (s === "waiting")
    return (
      <svg {...W14}>
        <circle
          cx="7"
          cy="7"
          r="5.6"
          fill="none"
          style={{ stroke: "var(--yellow)" }}
          strokeWidth="1.4"
        />
        <path
          d="M7 4.3V7h2.3"
          fill="none"
          style={{ stroke: "var(--yellow)" }}
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  if (s === "review")
    return (
      <svg {...W14}>
        <circle
          cx="7"
          cy="7"
          r="5.6"
          fill="none"
          style={{ stroke: "var(--blue)" }}
          strokeWidth="1.4"
        />
        <path d="M7 7V3.4A3.6 3.6 0 1 1 3.4 7Z" style={{ fill: "var(--blue)" }} />
      </svg>
    );
  if (s === "blocked")
    return (
      <svg {...W14}>
        <circle
          cx="7"
          cy="7"
          r="5.6"
          fill="none"
          style={{ stroke: "var(--red)" }}
          strokeWidth="1.4"
        />
        <path
          d="M4.6 7h4.8"
          style={{ stroke: "var(--red)" }}
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </svg>
    );
  if (s === "done")
    return (
      <svg {...W14}>
        <circle cx="7" cy="7" r="6.3" style={{ fill: "var(--green)" }} />
        <path
          d="M4.4 7.1l1.8 1.8 3.5-3.6"
          fill="none"
          style={{ stroke: "var(--on-acc)" }}
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  return (
    <svg {...W14}>
      <circle cx="7" cy="7" r="6.3" style={{ fill: "var(--muted)" }} />
      <path
        d="M5 5l4 4M9 5l-4 4"
        style={{ stroke: "var(--text-2)" }}
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Claude's starburst in the current text colour (src/shared/brands). */
export function PrioIcon({ p }: { p: number }): ReactElement {
  if (p === 1)
    return (
      <svg {...W14}>
        <rect x="1.5" y="1.5" width="11" height="11" rx="3" style={{ fill: "var(--orange)" }} />
        <path
          d="M7 4.2v3.4"
          style={{ stroke: "var(--on-warn)" }}
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <circle cx="7" cy="9.7" r=".95" style={{ fill: "var(--on-warn)" }} />
      </svg>
    );
  if (!p)
    return (
      <svg {...W14}>
        <g style={{ fill: "var(--text-3)" }}>
          <rect x="1.5" y="6.3" width="2.6" height="1.4" rx=".5" />
          <rect x="5.7" y="6.3" width="2.6" height="1.4" rx=".5" />
          <rect x="9.9" y="6.3" width="2.6" height="1.4" rx=".5" />
        </g>
      </svg>
    );
  const on = p === 2 ? 3 : p === 3 ? 2 : 1;
  const bars: [number, number, number][] = [
    [1.5, 8, 4],
    [5.5, 5, 7],
    [9.5, 2, 10],
  ];
  return (
    <svg {...W14}>
      {bars.map(([x, y, h], i) => (
        <rect
          key={i}
          x={x}
          y={y}
          width="3"
          height={h}
          rx="1"
          style={{ fill: i < on ? "var(--text-2)" : "var(--muted)" }}
        />
      ))}
    </svg>
  );
}

function pieArc(f: number): ReactElement | null {
  f = Math.max(0, Math.min(0.999, f));
  if (f <= 0.001) return null;
  const a = f * 2 * Math.PI,
    x = 7 + 3.6 * Math.sin(a),
    y = 7 - 3.6 * Math.cos(a);
  return (
    <path
      d={`M7 7V3.4A3.6 3.6 0 ${f > 0.5 ? 1 : 0} 1 ${x.toFixed(2)} ${y.toFixed(2)}Z`}
      fill="currentColor"
    />
  );
}

export const Pie = ({ f }: { f: number }): ReactElement => (
  <svg width="13" height="13" viewBox="0 0 14 14">
    <circle cx="7" cy="7" r="5.6" fill="none" stroke="currentColor" strokeWidth="1.4" />
    {pieArc(f)}
  </svg>
);

/** Subtask progress: a ring that fills clockwise, green once every subtask is done. */
export function ProgressRing({ ratio }: { ratio: number }): ReactElement {
  const c = 2 * Math.PI * 5;
  return (
    <svg className={`sring ${ratio >= 1 ? "full" : ""}`} {...W14} aria-hidden="true">
      <circle cx="7" cy="7" r="5" fill="none" className="sring-track" strokeWidth="1.6" />
      {ratio > 0 ? (
        <circle
          cx="7"
          cy="7"
          r="5"
          fill="none"
          className="sring-arc"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeDasharray={`${(c * Math.min(1, ratio)).toFixed(2)} ${c.toFixed(2)}`}
          transform="rotate(-90 7 7)"
        />
      ) : null}
    </svg>
  );
}

/** A project's icon in its color: a rounded box (yoji's Lucide glyph choice isn't carried over). */
export const ProjectIcon = memo(function ProjectIcon({
  c,
  icon,
  size = 14,
}: {
  c?: string;
  icon?: string;
  size?: number;
}): ReactElement {
  void icon;
  return (
    <svg
      className="pjicon"
      width={size}
      height={size}
      viewBox="0 0 14 14"
      style={{ color: c ?? "var(--icon)" }}
    >
      {c ? (
        <>
          <rect
            x="1.75"
            y="1.75"
            width="10.5"
            height="10.5"
            rx="3"
            fill="currentColor"
            opacity=".18"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <path
            d="M4.75 7h4.5M4.75 4.75h4.5M4.75 9.25h2.5"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </>
      ) : (
        <rect
          x="1.75"
          y="1.75"
          width="10.5"
          height="10.5"
          rx="3"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeDasharray="2.4 2"
        />
      )}
    </svg>
  );
});

export const Dot = ({ c }: { c: string }): ReactElement => (
  <i className="dot" style={{ backgroundColor: c }} />
);

/**
 * The picture a remote face draws, asked for at its size on this screen (sizedAvatar), and what to call when it fails to
 * load: the face moves on to the stored URL, then to undefined, which draws its initials.
 */
export function useFaceSource(
  url: string | undefined,
  size: number,
): [string | undefined, () => void] {
  const sources = avatarSources(url, size * (globalThis.devicePixelRatio || 1));
  const [failed, setFailed] = useState<string[]>([]);
  const src = sources.find((s) => !failed.includes(s));
  return [src, () => src && setFailed((f) => [...f, src])];
}

/** A task owner's Slack avatar, or their initial when Slack has no picture or it won't load. */
export function OwnerFace({
  o,
  size = 16,
}: {
  o: { name: string; avatar?: string };
  size?: number;
}): ReactElement {
  const style = { width: size, height: size, fontSize: size * 0.5 };
  const [src, fail] = useFaceSource(o.avatar, size);
  return src ? (
    <img className="owner-face" src={src} alt="" style={style} onError={fail} />
  ) : (
    <i className="owner-face ini" style={style}>
      {o.name.slice(0, 1).toUpperCase()}
    </i>
  );
}

export const I = {
  dots: (
    <svg width="14" height="14" viewBox="0 0 14 14">
      <circle cx="3" cy="7" r="1.2" fill="currentColor" />
      <circle cx="7" cy="7" r="1.2" fill="currentColor" />
      <circle cx="11" cy="7" r="1.2" fill="currentColor" />
    </svg>
  ),
  filter: (
    <svg width="14" height="14" viewBox="0 0 14 14">
      <path
        d="M2 3.5h10M4 7h6M6 10.5h2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  ),
  pin: (
    <svg
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8.6 1.9 12.1 5.4 10.5 6l-2.1 2.1.4 2.6-1 1-5.5-5.5 1-1 2.6.4L8 3.5z" />
      <path d="M4.6 9.4 2 12" />
    </svg>
  ),
  chev: (
    <svg width="10" height="10" viewBox="0 0 10 10">
      <path
        d="M2.5 3.8L5 6.3l2.5-2.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  plus: (
    <svg {...W14}>
      <path d="M7 2.5v9M2.5 7h9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  ),
  compose: (
    <svg width="15" height="15" viewBox="0 0 15 15">
      <path
        d="M7 2.5H4a1.8 1.8 0 0 0-1.8 1.8v6.7A1.8 1.8 0 0 0 4 12.8h6.7a1.8 1.8 0 0 0 1.8-1.8V8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
      <path
        d="M10.8 2l2.2 2.2-5.4 5.4-2.7.5.5-2.7z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  ),
  search: (
    <svg {...W14}>
      <circle cx="6.2" cy="6.2" r="4.2" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M9.4 9.4l3 3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  ),
  list: (
    <svg width="15" height="15" viewBox="0 0 15 15">
      <circle cx="3.3" cy="4" r="1" fill="currentColor" />
      <circle cx="3.3" cy="7.5" r="1" fill="currentColor" />
      <circle cx="3.3" cy="11" r="1" fill="currentColor" />
      <path
        d="M6 4h6.5M6 7.5h6.5M6 11h6.5"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  ),
  cal: (
    <svg {...W14}>
      <rect
        x="1.8"
        y="2.8"
        width="10.4"
        height="9.4"
        rx="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path
        d="M1.8 5.8h10.4M4.6 1.6v2.4M9.4 1.6v2.4"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  ),
  calX: (
    <svg {...W14}>
      <rect
        x="1.8"
        y="2.8"
        width="10.4"
        height="9.4"
        rx="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path
        d="M1.8 5.8h10.4M4.6 1.6v2.4M9.4 1.6v2.4"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
      <path
        d="M5.8 7.8l2.4 2.4M8.2 7.8l-2.4 2.4"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  ),
  clock: (
    <svg {...W14}>
      <circle cx="7" cy="7" r="5.4" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path
        d="M7 4.2V7l1.9 1.3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  ),
  flag: (
    <svg {...W14}>
      <path
        d="M3.2 12.2V2.2M3.2 2.6h7.2l-1.6 2.6 1.6 2.6H3.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  ),
  user: (
    <svg {...W14}>
      <circle cx="7" cy="4.8" r="2.3" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path
        d="M2.6 12c.5-2.2 2.3-3.5 4.4-3.5s3.9 1.3 4.4 3.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  ),
  link: (
    <svg {...W14}>
      <path
        d="M6 8a2.6 2.6 0 0 0 3.7 0l2-2A2.6 2.6 0 0 0 8 2.3l-.8.8M8 6a2.6 2.6 0 0 0-3.7 0l-2 2A2.6 2.6 0 0 0 6 11.7l.8-.8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  ),
  hash: (
    <svg {...W14}>
      <path
        d="M5.2 2l-1 10M9.8 2l-1 10M2.4 5h9.6M2 9h9.6"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  ),
  lock: (
    <svg {...W14}>
      <rect
        x="3"
        y="6.2"
        width="8"
        height="6"
        rx="1.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path
        d="M4.9 6.2V4.6a2.1 2.1 0 0 1 4.2 0v1.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  ),
  len: (
    <svg {...W14}>
      <path d="M5 1.8h4M7 5.4V8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <circle cx="7" cy="8.2" r="4.3" fill="none" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  ),
  eyeOff: (
    <svg width="14" height="14" viewBox="0 0 14 14">
      <path
        d="M2.2 7S4 3.8 7 3.8c.9 0 1.7.3 2.4.7M11.8 7S10 10.2 7 10.2c-.9 0-1.7-.3-2.4-.7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
      <path
        d="M5.6 8.4a2 2 0 0 1 2.8-2.8M2.5 11.5l9-9"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  ),
  cloudOff: (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="m2 2 20 20M5.8 5.8A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.3-.2M21.5 16.5A4.5 4.5 0 0 0 17.5 10h-1.8A7 7 0 0 0 10 5.1" />
    </svg>
  ),
  x: (
    <svg width="12" height="12" viewBox="0 0 12 12">
      <path d="M3 3l6 6M9 3L3 9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  ),
  sliders: (
    <svg {...W14}>
      <path
        d="M2 4h6M11 4h1M2 10h1M6 10h6"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
      <circle cx="9.5" cy="4" r="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="4.5" cy="10" r="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  ),
  left: (
    <svg {...W14}>
      <path
        d="M8.5 3.5L5 7l3.5 3.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  right: (
    <svg {...W14}>
      <path
        d="M5.5 3.5L9 7l-3.5 3.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  sidebar: (
    <svg {...W14}>
      <rect
        x="1.8"
        y="2.4"
        width="10.4"
        height="9.2"
        rx="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path d="M5.4 2.6v8.8" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  ),
  flight: (
    <svg {...W14}>
      <path
        d="M1.2 7.4h2.6l1.6-3.9 2.8 7.2 1.7-3.3h2.9"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  check: (
    <svg {...W14}>
      <path
        d="M3.2 7.3l2.4 2.4 5.2-5.4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  enter: (
    <svg {...W14}>
      <path
        d="M11.5 3v4.2a1.6 1.6 0 0 1-1.6 1.6H3M5.6 6.2L3 8.8l2.6 2.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  dotc: (
    <svg {...W14}>
      <circle cx="7" cy="7" r="3" fill="currentColor" />
    </svg>
  ),
  keyb: (
    <svg {...W14}>
      <rect
        x="1.5"
        y="3.5"
        width="11"
        height="7"
        rx="1.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <path
        d="M4 8.2h6M3.8 5.8h.01M6 5.8h.01M8 5.8h.01M10.2 5.8h.01"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  ),
  copy: (
    <svg {...W14}>
      <path
        d="M5 4.5V3a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H9.5M3 5h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  ),
  external: (
    <svg {...W14}>
      <path
        d="M5.2 3H3v8h8V8.8M7.8 3H11v3.2M10.7 3.3 6.3 7.7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  download: (
    <svg {...W14}>
      <path
        d="M7 2v7.2M4.2 6.6 7 9.4l2.8-2.8M2.5 11.8h9"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  undo: (
    <svg {...W14}>
      <path
        d="M4.5 4.2H9a3 3 0 0 1 0 6H5.5M6.6 2.2L4.5 4.2l2.1 2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  pencil: (
    <svg {...W14}>
      <path
        d="M9.6 2.6l1.8 1.8-6.9 6.9-2.3.5.5-2.3z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  ),
  trash: (
    <svg {...W14}>
      <path
        d="M2 3.5h10M5.5 3.5V2.2h3v1.3M3.3 3.5l.6 8.3h6.2l.6-8.3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
};

export function DocumentIcon(): ReactElement {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      aria-hidden="true"
    >
      <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z" />
      <path d="M14 3v6h6M8 13h8M8 17h5" />
    </svg>
  );
}
