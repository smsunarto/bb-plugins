// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ImageSearch } from "./webMedia";
import { useImageSearch } from "../webLookups";
import { useImageUrl } from "./media";

vi.mock("../webLookups", () => ({ useImageSearch: vi.fn() }));
vi.mock("./media", async (original) => ({
  ...(await original<typeof import("./media")>()),
  useImageUrl: vi.fn(),
}));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  UrlLink: "a",
  experimental_Icon: "span",
  experimental_usePluginId: () => "genui",
  useSettings: () => ({ values: { animations: false } }),
}));

afterEach(cleanup);

it("holds the photo and credit slots through search, a miss, success and a decode failure", () => {
  const props = { query: "Lisbon tram", aspect: "tall" };
  vi.mocked(useImageSearch).mockReturnValue(null);
  vi.mocked(useImageUrl).mockReturnValue({ status: "loading" });
  const view = render(<ImageSearch props={props} />);
  const frame = view.getByRole("status").parentElement!;
  const slots = () => Array.from(view.getByRole("figure").children);
  expect(slots()).toHaveLength(2);

  vi.mocked(useImageSearch).mockReturnValue({ ok: false, error: "No results" });
  view.rerender(<ImageSearch props={props} />);
  expect(frame.contains(view.getByText(/No photo found/))).toBe(true);
  expect(view.queryByRole("status")).toBeNull();
  expect(slots()).toHaveLength(2);

  const url = "https://example.test/tram.jpg";
  vi.mocked(useImageSearch).mockReturnValue({
    ok: true,
    image: {
      url,
      height: 480,
      width: 360,
      title: "Tram",
      creator: "Alice",
      sourceUrl: "https://example.test",
      license: "CC0",
      licenseUrl: null,
    },
  });
  vi.mocked(useImageUrl).mockReturnValue({ status: "ready", url });
  view.rerender(<ImageSearch props={props} />);
  expect(frame.contains(view.getByRole("button"))).toBe(true);
  expect(view.getByText("Alice")).toBeTruthy();

  fireEvent.error(view.getByRole("img"));
  expect(frame.contains(view.getByText(/Couldn't load/))).toBe(true);
  expect(view.queryByRole("button")).toBeNull();
  expect(slots()).toHaveLength(2);
});
