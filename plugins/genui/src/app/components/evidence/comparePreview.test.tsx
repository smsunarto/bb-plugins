// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { compareActivation } from "./comparePreview";
import { useViewer, type Viewable } from "../media/viewer";

vi.mock("@get-bb/plugin-sdk/app", () => ({
  experimental_Icon: "span",
  experimental_ImageLightbox: ({ imageSrc, imageAlt }: { imageSrc: string; imageAlt: string }) => (
    <img src={imageSrc} alt={imageAlt} />
  ),
}));

afterEach(cleanup);

it("defers only a plain click and rejects drags, pinch, wheel and double clicks", () => {
  const click = new MouseEvent("click", { detail: 1 });
  expect(compareActivation(click, 4)).toBe("defer");
  expect(compareActivation(click, 5)).toBe("ignore");
  expect(compareActivation(click, Infinity)).toBe("ignore");
  expect(compareActivation(new MouseEvent("click", { detail: 2 }), 0)).toBe("ignore");
  expect(compareActivation(new MouseEvent("click", { detail: 1, metaKey: true }), 0)).toBe(
    "ignore",
  );
  expect(compareActivation(new MouseEvent("click"), Infinity)).toBe("open");
  expect(compareActivation(click, 0)).toBe("defer");
});

function Pictures({ items }: { items: Viewable[] }) {
  const { open, viewer } = useViewer(items);
  return (
    <>
      <button type="button" onClick={(event) => open(items.length - 1, event.currentTarget)}>
        Show
      </button>
      {viewer}
    </>
  );
}

it("passes the full source and selected label to bb even when the other side loads late or shares its URL", () => {
  const after = { id: "candidate", url: "blob:full-after", alt: "After", caption: null };
  const before = { id: "reference", url: "blob:full-before", alt: "Before", caption: null };
  const page = render(<Pictures items={[after]} />);
  fireEvent.click(page.getByRole("button"));
  page.rerender(<Pictures items={[before, after]} />);
  expect(page.getByRole("img", { name: "After" }).getAttribute("src")).toBe(after.url);
  page.rerender(<Pictures items={[{ ...before, url: after.url }, after]} />);
  expect(page.getByRole("img", { name: "After" }).getAttribute("src")).toBe(after.url);
  page.rerender(<Pictures items={[before]} />);
  expect(page.queryByRole("img")).toBeNull();
});
