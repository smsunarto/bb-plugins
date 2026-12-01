// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

/** The shared observer's subscribers, which tests drive with border-box heights. */
const observed = new Map<Element, (height: number) => void>();

vi.mock("@bb-plugins/ui/lib/shared-resize-observer", () => ({
  observedBorderBoxBlockSize: (entry: { height: number }) => entry.height,
  observeSharedResize: (
    target: Element,
    phases: { read(entry: unknown): unknown; write(value: unknown): void },
  ) => {
    observed.set(target, (height) => phases.write(phases.read({ height })));
    return () => observed.delete(target);
  },
}));

const { heldMinHeight, useGrowOnlyHeight } = await import("./useGrowOnlyHeight");

function Menu({ session }: { session: string | null }) {
  const ref = useRef<HTMLDivElement>(null);
  useGrowOnlyHeight(ref, session);
  return <div ref={ref} data-testid="menu" />;
}

function resize(element: Element, height: number) {
  act(() => observed.get(element)!(height));
}

afterEach(() => {
  cleanup();
  observed.clear();
});

describe("useGrowOnlyHeight", () => {
  it("holds the menu at its tallest height while results shrink", () => {
    const { getByTestId } = render(<Menu session="mention:@:14" />);
    const menu = getByTestId("menu");

    resize(menu, 34);
    resize(menu, 146);
    resize(menu, 118);
    resize(menu, 34);

    expect(menu.style.minHeight).toBe(heldMinHeight(146));
  });

  it("starts over for a new menu session", () => {
    const view = render(<Menu session="mention:@:14" />);
    const menu = view.getByTestId("menu");
    resize(menu, 146);

    view.rerender(<Menu session="mention:@:40" />);
    expect(menu.style.minHeight).toBe("");
    resize(menu, 34);
    expect(menu.style.minHeight).toBe(heldMinHeight(34));
  });

  it("caps the held height by the space the composer leaves the menu", () => {
    expect(heldMinHeight(146)).toBe("min(146px, var(--promptbox-typeahead-max-height, 146px))");
  });
});
