// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  const thumbLayer = () =>
    slider.querySelector<HTMLElement>("[data-t3-effort-thumb]")!.parentElement!;
  const fill = () => slider.querySelector<HTMLElement>("[data-t3-effort-fill]")!;
  return { slider, onChange, thumbLayer, fill };
}

/** Where a layer sits along the stops' span, read back from its transform. */
function along(layer: HTMLElement) {
  const match = /^translateX\(calc\(\(100% - 32px\) \* (-?[\d.e-]+)\)\)$/.exec(
    layer.style.transform,
  );
  if (!match) throw new Error(`unexpected transform ${layer.style.transform}`);
  return Number(match[1]);
}
const pointer = (clientX: number) => ({ button: 0, pointerId: 1, clientX });

beforeEach(() => haptic.mockClear());
afterEach(cleanup);

describe("EffortSlider drag", () => {
  it("follows the finger between stops, keeping where it took hold of the thumb", () => {
    const { slider, thumbLayer, fill, onChange } = mount("low");
    // The thumb's centre is at 16; the finger takes hold 4px right of it.
    fireEvent.pointerDown(slider, pointer(20));
    expect(along(thumbLayer())).toBeCloseTo(0);
    expect(slider.hasAttribute("data-dragging")).toBe(true);

    fireEvent.pointerMove(slider, pointer(52));
    // (52 - 4 - 16) / 200 = 0.16: between Low and Medium, nearer Medium.
    expect(along(thumbLayer())).toBeCloseTo(0.16);
    expect(along(fill())).toBeCloseTo(0.16 - 1);
    expect(thumbLayer().className).toContain("transition-none");
    expect(slider.getAttribute("aria-valuenow")).toBe("1");
    expect(slider.getAttribute("aria-valuetext")).toBe("medium");
    expect(haptic).toHaveBeenCalledTimes(1);

    fireEvent.pointerMove(slider, pointer(60));
    // Still nearest Medium: no second tick.
    expect(haptic).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("settles to the nearest stop on release, with the transition back on", () => {
    const { slider, thumbLayer, onChange } = mount("low");
    fireEvent.pointerDown(slider, pointer(16));
    fireEvent.pointerMove(slider, pointer(100));
    fireEvent.pointerUp(slider, pointer(100));
    expect(onChange).toHaveBeenCalledWith("high");
    // (100 - 16) / 200 = 0.42 rounds to High at 0.5.
    expect(along(thumbLayer())).toBeCloseTo(0.5);
    expect(thumbLayer().className).toContain("transition-transform");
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
    const { slider, thumbLayer } = mount("low");
    fireEvent.pointerDown(slider, pointer(16));
    fireEvent.pointerMove(slider, pointer(17));
    expect(thumbLayer().className).toContain("transition-none");
    expect(along(thumbLayer())).toBeCloseTo(1 / 200);
  });

  it("glides to a tapped stop rather than jumping", () => {
    const { slider, thumbLayer, onChange } = mount("low");
    fireEvent.pointerDown(slider, pointer(166));
    expect(along(thumbLayer())).toBeCloseTo(0.75);
    expect(thumbLayer().className).toContain("transition-transform");
    // A press's jitter keeps the glide.
    fireEvent.pointerMove(slider, pointer(167));
    expect(thumbLayer().className).toContain("transition-transform");
    fireEvent.pointerUp(slider, pointer(167));
    expect(onChange).toHaveBeenCalledWith("xhigh");
  });

  it("stops at the track's ends", () => {
    const { slider, thumbLayer, onChange } = mount("medium");
    fireEvent.pointerDown(slider, pointer(66));
    fireEvent.pointerMove(slider, pointer(900));
    expect(along(thumbLayer())).toBeCloseTo(1);
    fireEvent.pointerMove(slider, pointer(-300));
    expect(along(thumbLayer())).toBeCloseTo(0);
    fireEvent.pointerUp(slider, pointer(-300));
    expect(onChange).toHaveBeenCalledWith("low");
  });

  it("returns to the applied stop when the drag is cancelled", () => {
    const { slider, thumbLayer, onChange } = mount("medium");
    fireEvent.pointerDown(slider, pointer(66));
    fireEvent.pointerMove(slider, pointer(200));
    fireEvent.pointerCancel(slider, pointer(200));
    expect(onChange).not.toHaveBeenCalled();
    expect(along(thumbLayer())).toBeCloseTo(0.25);
    expect(thumbLayer().className).toContain("transition-transform");
  });
});
