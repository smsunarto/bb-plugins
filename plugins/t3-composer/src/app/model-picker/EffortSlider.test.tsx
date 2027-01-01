// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useInputModalityTracking } from "@bb-plugins/ui/overlay-trigger";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { EffortSlider } from "./EffortSlider";

const haptic = vi.hoisted(() => vi.fn());
vi.mock("@bb-plugins/ui/lib/native-shell", () => ({ haptic }));

const OPTIONS = ["low", "medium", "high", "xhigh", "max"].map((id) => ({
  id,
  label: id,
  isDefault: id === "high",
}));

// The menu slider's thumb is 32px, so with a 232px track the stops' span is 200px and
// the stops sit at x = 16, 66, 116, 166 and 216.
const TRACK = { left: 0, width: 232 };

function mount(current = "low") {
  const onChange = vi.fn();
  render(<EffortSlider options={OPTIONS} current={current} large={false} onChange={onChange} />);
  const slider = screen.getByRole("slider", { name: "Effort" });
  slider.getBoundingClientRect = () => new DOMRect(TRACK.left, 0, TRACK.width, 32);
  slider.setPointerCapture = () => {};
  const thumb = () => slider.querySelector<HTMLElement>("[data-t3-effort-thumb]")!;
  // With no transition running, the thumb shows where its transform puts it.
  const settled = () => 16 + 200 * along(thumb());
  let visibleCentre: () => number = settled;
  thumb().getBoundingClientRect = () => new DOMRect(visibleCentre() - 16, 0, 32, 32);
  /** Report the thumb mid-transition, at `x`, until the next call. */
  const showThumbAt = (x: number | null) => {
    visibleCentre = x === null ? settled : () => x;
  };
  const fill = () => slider.querySelector<HTMLElement>("[data-t3-effort-fill]")!;
  return { slider, onChange, thumb, fill, showThumbAt };
}

/** Where the thumb (by its translate) or fill (by its transform) sits along the stops' span. */
function along(element: HTMLElement) {
  // CSSOM expands the multiplication into a track fraction and a pixel
  // correction for the 32px thumb. Check both parts of the displacement.
  const thumb = element.hasAttribute("data-t3-effort-thumb");
  const value = thumb ? element.style.translate : element.style.transform;
  const match = thumb
    ? /^calc\(-50% \+ ([\d.]+)cqw ([+-]) ([\d.]+)px\) -50%$/.exec(value)
    : /^translateX\(calc\((-?[\d.]+)% ([+-]) ([\d.]+)px\)\)$/.exec(value);
  if (!match) throw new Error(`unexpected position ${value}`);
  const fraction = Number(match[1]) / 100;
  const correction = (match[2] === "-" ? -1 : 1) * Number(match[3]);
  expect(correction).toBeCloseTo(-32 * fraction);
  return fraction;
}

/** Whether the element carries `token` as a class of its own, not as part of another. */
const hasClass = (element: HTMLElement, token: string) => element.classList.contains(token);
/** Whether the thumb eases to its place; while the finger holds it, only its scale eases. */
function glides(thumb: HTMLElement) {
  const eases = hasClass(thumb, "transition-[translate,scale]");
  expect(eases || hasClass(thumb, "transition-[scale]")).toBe(true);
  return eases;
}
const pointer = (clientX: number) => ({ button: 0, pointerId: 1, clientX });

beforeEach(() => haptic.mockClear());
afterEach(cleanup);

describe("EffortSlider drag", () => {
  it("follows the finger between stops, keeping where it took hold of the thumb", () => {
    const { slider, thumb, fill, onChange } = mount("low");
    // The thumb's centre is at 16; the finger takes hold 4px right of it.
    fireEvent.pointerDown(slider, pointer(20));
    expect(along(thumb())).toBeCloseTo(0);
    expect(slider.hasAttribute("data-dragging")).toBe(true);

    fireEvent.pointerMove(slider, pointer(52));
    // (52 - 4 - 16) / 200 = 0.16: between Low and Medium, nearer Medium.
    expect(along(thumb())).toBeCloseTo(0.16);
    expect(along(fill())).toBeCloseTo(0.16 - 1);
    expect(hasClass(fill(), "transition-none")).toBe(true);
    expect(glides(thumb())).toBe(false);
    expect(slider.getAttribute("aria-valuenow")).toBe("1");
    expect(slider.getAttribute("aria-valuetext")).toBe("medium");
    expect(haptic).toHaveBeenCalledTimes(1);

    fireEvent.pointerMove(slider, pointer(60));
    // Still nearest Medium: no second tick.
    expect(haptic).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("settles to the nearest stop on release, with the transition back on", () => {
    const { slider, thumb, onChange } = mount("low");
    fireEvent.pointerDown(slider, pointer(16));
    fireEvent.pointerMove(slider, pointer(100));
    fireEvent.pointerUp(slider, pointer(100));
    expect(onChange).toHaveBeenCalledWith("high");
    // (100 - 16) / 200 = 0.42 rounds to High at 0.5.
    expect(along(thumb())).toBeCloseTo(0.5);
    expect(glides(thumb())).toBe(true);
    expect(slider.hasAttribute("data-dragging")).toBe(false);
  });

  it("settles where a flick ends even when no render ran between the move and the release", () => {
    const { slider, onChange } = mount("low");
    fireEvent.pointerDown(slider, pointer(16));
    act(() => {
      fireEvent.pointerMove(slider, pointer(100));
      fireEvent.pointerUp(slider, pointer(100));
    });
    expect(onChange).toHaveBeenCalledWith("high");
  });

  it("follows a press on the thumb from the first pixel", () => {
    const { slider, thumb } = mount("low");
    fireEvent.pointerDown(slider, pointer(16));
    fireEvent.pointerMove(slider, pointer(17));
    expect(glides(thumb())).toBe(false);
    expect(along(thumb())).toBeCloseTo(1 / 200);
  });

  it("settles a fast flick from the track where it is released, though no move passed the slop", () => {
    const { slider, onChange } = mount("low");
    // Pressed on the track over Medium, nudged 1px, released over Max.
    fireEvent.pointerDown(slider, pointer(66));
    fireEvent.pointerMove(slider, pointer(67));
    fireEvent.pointerUp(slider, pointer(216));
    expect(onChange).toHaveBeenCalledWith("max");
  });

  it("takes hold of a settling thumb where it is on screen and holds it there", () => {
    const { slider, thumb, showThumbAt } = mount("low");
    // Released past the midpoint, the thumb settles to Medium (66); it is still at 50.
    fireEvent.pointerDown(slider, pointer(16));
    fireEvent.pointerMove(slider, pointer(42));
    fireEvent.pointerUp(slider, pointer(42));
    expect(along(thumb())).toBeCloseTo(0.25);
    showThumbAt(50);

    // Grabbed 5px left of its visible centre: it freezes where it is, with no transition.
    fireEvent.pointerDown(slider, pointer(45));
    showThumbAt(null);
    expect(along(thumb())).toBeCloseTo((50 - 16) / 200);
    expect(glides(thumb())).toBe(false);

    // Reversing keeps the finger 5px left of the centre.
    fireEvent.pointerMove(slider, pointer(43));
    expect(16 + 200 * along(thumb())).toBeCloseTo(48);
  });

  it("moves the thumb by itself in track units, with no wider layer that could overflow", () => {
    const { slider, thumb } = mount("max");
    expect(hasClass(slider, "@container")).toBe(true);
    expect(thumb().parentElement).toBe(slider);
    expect(along(thumb())).toBeCloseTo(1);
    // Its offset is a translate, so the press scale cannot multiply it.
    expect(thumb().style.transform).toBe("");
  });

  it("glides to a tapped stop rather than jumping", () => {
    const { slider, thumb, onChange } = mount("low");
    fireEvent.pointerDown(slider, pointer(166));
    expect(along(thumb())).toBeCloseTo(0.75);
    expect(glides(thumb())).toBe(true);
    // A press's jitter keeps the glide.
    fireEvent.pointerMove(slider, pointer(167));
    expect(glides(thumb())).toBe(true);
    fireEvent.pointerUp(slider, pointer(167));
    expect(onChange).toHaveBeenCalledWith("xhigh");
  });

  it("stops at the track's ends", () => {
    const { slider, thumb, onChange } = mount("medium");
    fireEvent.pointerDown(slider, pointer(66));
    fireEvent.pointerMove(slider, pointer(900));
    expect(along(thumb())).toBeCloseTo(1);
    fireEvent.pointerMove(slider, pointer(-300));
    expect(along(thumb())).toBeCloseTo(0);
    fireEvent.pointerUp(slider, pointer(-300));
    expect(onChange).toHaveBeenCalledWith("low");
  });

  it("returns to the applied stop when the drag is cancelled", () => {
    const { slider, thumb, onChange } = mount("medium");
    fireEvent.pointerDown(slider, pointer(66));
    fireEvent.pointerMove(slider, pointer(200));
    fireEvent.pointerCancel(slider, pointer(200));
    expect(onChange).not.toHaveBeenCalled();
    expect(along(thumb())).toBeCloseTo(0.25);
    expect(glides(thumb())).toBe(true);
  });
});

function TrackedMenu(props: { showSlider: boolean }) {
  useInputModalityTracking();
  return (
    <div role="menu" tabIndex={-1}>
      <button type="button" role="menuitem">
        Reset
      </button>
      {props.showSlider ? (
        <EffortSlider
          options={OPTIONS}
          current="max"
          large={false}
          focusFromKeyboard
          onChange={() => {}}
        />
      ) : null}
    </div>
  );
}

const nextFrame = () =>
  act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });

describe("EffortSlider keyboard autofocus", () => {
  it("does not steal focus when a pointer open is followed by keyboard navigation before the frame", async () => {
    const view = render(<TrackedMenu showSlider={false} />);
    fireEvent.pointerDown(document.body);
    view.rerender(<TrackedMenu showSlider />);
    const reset = screen.getByRole("menuitem", { name: "Reset" });
    fireEvent.keyDown(document.body, { key: "ArrowUp" });
    reset.focus();
    await nextFrame();
    expect(document.activeElement).toBe(reset);
  });

  it("focuses the slider on a keyboard open, unless focus already moved to another menu item", async () => {
    const view = render(<TrackedMenu showSlider={false} />);
    fireEvent.keyDown(document.body, { key: "Enter" });
    const menu = screen.getByRole("menu");
    menu.focus();
    view.rerender(<TrackedMenu showSlider />);
    const slider = screen.getByRole("slider", { name: "Effort" });
    await nextFrame();
    expect(document.activeElement).toBe(slider);

    view.rerender(<TrackedMenu showSlider={false} />);
    menu.focus();
    view.rerender(<TrackedMenu showSlider />);
    const reset = screen.getByRole("menuitem", { name: "Reset" });
    reset.focus();
    await nextFrame();
    expect(document.activeElement).toBe(reset);
  });
});
