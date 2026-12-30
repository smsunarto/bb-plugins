import { HISTORY_STEP_MS, HISTORY_STEPS } from "../shared/limits.ts";
import { duration } from "../shared/format.ts";

const HEIGHT = 32;

/** One path per unbroken run, so a time without readings stays a gap. */
function paths(line: readonly (number | null)[]): { stroke: string; area: string } {
  let stroke = "";
  let area = "";
  let start = -1;
  const y = (share: number) => (HEIGHT - share * HEIGHT).toFixed(2);
  for (let x = 0; x <= line.length; x++) {
    const share = line[x] ?? null;
    if (share !== null) {
      stroke += start < 0 ? `M${x} ${y(share)}` : `L${x} ${y(share)}`;
      area += start < 0 ? `M${x} ${HEIGHT}L${x} ${y(share)}` : `L${x} ${y(share)}`;
      if (start < 0) start = x;
    } else if (start >= 0) {
      // A lone reading has no length, so give it one step.
      if (start === x - 1) stroke += "h0.01";
      area += `L${x - 1} ${HEIGHT}Z`;
      start = -1;
    }
  }
  return { stroke, area };
}

/**
 * A share of the whole over the last hour, always drawn against the full
 * height, so a calm machine looks calm. Pointing at it reads one step out.
 */
export function Graph(props: {
  label: string;
  line: readonly (number | null)[];
  onPoint: (step: number | null) => void;
  pointed: number | null;
}) {
  const { line, pointed } = props;
  const { stroke, area } = paths(line);
  const last = HISTORY_STEPS - 1;
  return (
    <svg
      viewBox={`0 0 ${last} ${HEIGHT}`}
      preserveAspectRatio="none"
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- it is drawn here, not a file.
      role="img"
      aria-label={props.label}
      className="block h-8 w-full overflow-visible border-b border-border"
      onPointerMove={(event) => {
        if (event.pointerType !== "mouse") return;
        const box = event.currentTarget.getBoundingClientRect();
        const step = Math.round(((event.clientX - box.left) / box.width) * last);
        const known = Math.min(last, Math.max(0, step));
        props.onPoint(line[known] == null ? null : known);
      }}
      onPointerLeave={() => props.onPoint(null)}
    >
      <rect width={last} height={HEIGHT} fill="transparent" />
      <path d={area} fill="currentColor" opacity="0.1" />
      <path
        d={stroke}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      {pointed !== null && (
        <path
          d={`M${pointed} 0V${HEIGHT}`}
          stroke="currentColor"
          strokeWidth="1"
          opacity="0.5"
          vectorEffect="non-scaling-stroke"
        />
      )}
    </svg>
  );
}

/** "12m ago" for a step of the hour. */
export const stepAge = (step: number): string =>
  `${duration(Math.max(1, HISTORY_STEPS - 1 - step) * HISTORY_STEP_MS)} ago`;
