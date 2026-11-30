/**
 * What a press on the image means: the tools, the gesture a pointer makes, and
 * the intent a finished gesture hands the editor. Pure, so the editor can use
 * it without loading the canvas renderer.
 */

import { rectBetween, type ColorId, type Point, type Shape, type Size } from "./model.ts";

export type Tool = "select" | "rect" | "text" | "pin";

/** What a finished gesture asks the editor to do; the stage keeps no document state. */
export type StageIntent =
  | { readonly type: "select"; readonly id: string | null }
  /** A tap on a mark already selected: edit its text or comment. */
  | { readonly type: "open"; readonly id: string }
  | {
      readonly type: "move";
      readonly id: string;
      readonly by: Point;
      /** Moves in a row with one key make one undo step (a held arrow key). */
      readonly merge?: string;
    }
  | {
      readonly type: "resize";
      readonly id: string;
      readonly box: Point & Size;
      readonly merge?: string;
    }
  | { readonly type: "rect"; readonly from: Point; readonly to: Point }
  | { readonly type: "place"; readonly kind: "text" | "pin"; readonly at: Point };

/** The shape a drawing intent creates, in `color`, or null for an intent that creates none. */
export function shapeFor(
  intent: StageIntent,
  color: ColorId,
  image: Size,
  id: string,
): Shape | null {
  if (intent.type === "rect")
    return { id, kind: "rect", color, ...rectBetween(intent.from, intent.to, image) };
  if (intent.type !== "place") return null;
  const { x, y } = intent.at;
  return intent.kind === "text"
    ? { id, kind: "text", color, x, y, text: "Text" }
    : { id, kind: "pin", color, x, y, comment: "" };
}

export type Gesture =
  | { readonly kind: "draw"; readonly start: Point; readonly current: Point }
  | {
      readonly kind: "move";
      readonly id: string;
      readonly start: Point;
      readonly by: Point;
      /** The mark was selected before this press, so a tap opens it. */
      readonly reopen?: boolean;
    }
  | { readonly kind: "tap"; readonly start: Point; readonly current: Point };

/** The user's gesture as the editor applies it: drag past the threshold to draw or move. */
export function finishGesture(gesture: Gesture, tool: Tool, minDrag: number): StageIntent | null {
  const dx = gesture.kind === "move" ? gesture.by.x : gesture.current.x - gesture.start.x;
  const dy = gesture.kind === "move" ? gesture.by.y : gesture.current.y - gesture.start.y;
  const dragged = Math.hypot(dx, dy) >= minDrag;
  switch (gesture.kind) {
    case "move":
      if (dragged) return { type: "move", id: gesture.id, by: gesture.by };
      return gesture.reopen ? { type: "open", id: gesture.id } : null;
    case "draw":
      return dragged ? { type: "rect", from: gesture.start, to: gesture.current } : null;
    case "tap":
      if (dragged || (tool !== "text" && tool !== "pin")) return null;
      return { type: "place", kind: tool, at: gesture.start };
  }
}
