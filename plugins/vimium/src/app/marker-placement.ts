// Where each hint marker goes. A marker starts at its target's top-left corner,
// kept inside the visible area (the viewport less the safe-area insets). Markers
// that would land on an earlier one move right past it, or below it when the row
// runs out, so no label hides another. Pinned single-character labels are placed
// first and so keep their spot over the control they name.

export interface MarkerBox {
  /** The target's top-left corner, in viewport pixels. */
  readonly left: number;
  readonly top: number;
  /** The rendered marker's size. */
  readonly width: number;
  readonly height: number;
  /** Placed before the others, so it never moves to make room. */
  readonly pinned: boolean;
}

export interface Bounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface Placement {
  readonly left: number;
  readonly top: number;
}

/** Space kept between neighbouring markers. */
const GAP = 2;
/** A marker gives up and overlaps after this many moves, which only a packed screen reaches. */
const MAX_MOVES = 24;

function clampInto(value: number, size: number, start: number, end: number): number {
  return Math.min(Math.max(value, start), Math.max(end - size, start));
}

function overlaps(a: Placement & MarkerBox, b: Placement & MarkerBox): boolean {
  return (
    a.left < b.left + b.width + GAP &&
    b.left < a.left + a.width + GAP &&
    a.top < b.top + b.height + GAP &&
    b.top < a.top + a.height + GAP
  );
}

/** One placement per box, in the boxes' order. */
export function placeMarkers(boxes: readonly MarkerBox[], bounds: Bounds): Placement[] {
  const order = boxes
    .map((box, index) => ({ box, index }))
    .sort(
      (a, b) =>
        Number(b.box.pinned) - Number(a.box.pinned) ||
        a.box.top - b.box.top ||
        a.box.left - b.box.left,
    );
  const placed: (Placement & MarkerBox)[] = [];
  const result: Placement[] = Array.from({ length: boxes.length });
  for (const { box, index } of order) {
    const home = clampInto(box.left, box.width, bounds.left, bounds.right);
    const current = {
      ...box,
      left: home,
      top: clampInto(box.top, box.height, bounds.top, bounds.bottom),
    };
    for (let move = 0; move < MAX_MOVES; move += 1) {
      const blocker = placed.find((other) => overlaps(current, other));
      if (blocker === undefined) break;
      const right = blocker.left + blocker.width + GAP;
      const below = blocker.top + blocker.height + GAP;
      if (right + current.width <= bounds.right) current.left = right;
      else if (below + current.height <= bounds.bottom) {
        current.left = home;
        current.top = below;
      } else break;
    }
    placed.push(current);
    result[index] = { left: current.left, top: current.top };
  }
  return result;
}
