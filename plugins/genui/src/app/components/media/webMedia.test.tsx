// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { Gallery, ImageSearch } from "./webMedia";
import { useImageSearch } from "../../block/webLookups";
import { useImageUrl } from "../content/media";

const loadImage = Object.assign(vi.fn(), { peek: () => null });
vi.mock("../kit/motion", async (original) => ({
  ...(await original<typeof import("../kit/motion")>()),
  useEntrance: () => null,
}));
vi.mock("../../block/runtime", async (original) => ({
  ...(await original<typeof import("../../block/runtime")>()),
  useUiRuntime: () => ({ loadImage: Object.assign(loadImage, { size: () => null }) }),
}));
vi.mock("../../block/webLookups", () => ({ useImageSearch: vi.fn() }));
vi.mock("../content/media", async (original) => ({
  ...(await original<typeof import("../content/media")>()),
  useImageUrl: vi.fn(),
}));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  UrlLink: "a",
  experimental_ImageLightbox: ({
    imageAlt,
    imageSrc,
    navigationStatus,
  }: {
    imageAlt: string;
    imageSrc: string | null;
    navigationStatus?: string;
  }) => (
    <output data-url={imageSrc} data-at={navigationStatus}>
      {imageAlt}
    </output>
  ),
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
      originalUrl: url,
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
it.each([true, false])("Gallery late caption %s", (late) => {
  vi.mocked(useImageSearch).mockReturnValue(null);
  vi.mocked(useImageUrl).mockReturnValue({ status: "ready", url: "blob:image" });
  const gallery = (caption: string) => <Gallery props={{ images: [{ src: "a.png", caption }] }} />;
  const page = render(gallery(late ? "" : "After"));
  page.rerender(gallery("After"));
  fireEvent.click(page.getByRole("button", { name: "After. View full size" }));
  expect(page.getByRole("status").textContent).toBe("After");
});

it("Gallery counts pictures still loading in the viewer, and leaves out one that failed", () => {
  const answers: Record<string, ReturnType<typeof useImageUrl>> = {
    "a.png": { status: "ready", url: "blob:a" },
    "b.png": { status: "loading" },
    "c.png": { status: "loading" },
  };
  vi.mocked(useImageSearch).mockReturnValue(null);
  vi.mocked(useImageUrl).mockImplementation((src) => answers[src ?? ""] ?? { status: "loading" });
  const props = () => ({
    images: ["a", "b", "c"].map((name) => ({ src: `${name}.png`, caption: name })),
  });
  const page = render(<Gallery props={props()} />);
  fireEvent.click(page.getByRole("button", { name: "a. View full size" }));
  const at = () => page.container.ownerDocument.querySelector("[data-at]")?.getAttribute("data-at");
  expect(at()).toBe("1 / 3");
  answers["c.png"] = { status: "failed", error: "gone", off: false };
  page.rerender(<Gallery props={props()} />);
  expect(at()).toBe("1 / 2");
});

it.each([
  ["search", false],
  ["gallery", false],
  ["search", true],
  ["gallery", true],
] as const)(
  "loads only the inline thumbnail until opening a Commons %s photo (legacy=%s)",
  async (kind, legacy) => {
    const url = "https://upload.wikimedia.org/t/3.jpg";
    const originalUrl = legacy ? undefined : "https://upload.wikimedia.org/o/3.jpg";
    const sourceUrl = "https://commons.wikimedia.org/wiki/File:Photo_3.jpg";
    vi.mocked(useImageSearch).mockReturnValue({
      ok: true,
      image: {
        url,
        originalUrl,
        width: 1280,
        height: 960,
        title: "Photo 3",
        creator: "Ann & Bo",
        license: "CC BY-SA 4.0",
        licenseUrl: null,
        sourceUrl,
      },
    });
    vi.mocked(useImageUrl).mockReturnValue({ status: "ready", url: "blob:thumbnail" });
    loadImage.mockReset().mockResolvedValue({ ok: true, url: "blob:original" });
    const page = render(
      kind === "search" ? (
        <ImageSearch props={{ query: "Lisbon" }} />
      ) : (
        <Gallery props={{ images: [{ query: "Lisbon" }] }} />
      ),
    );
    expect(page.getByRole("img").getAttribute("src")).toBe("blob:thumbnail");
    expect(loadImage).not.toHaveBeenCalled();
    fireEvent.click(page.getByRole("button", { name: "Lisbon. View full size" }));
    expect(loadImage).toHaveBeenCalledWith(originalUrl ?? sourceUrl, "viewer-original");
    expect(page.getByRole("status").getAttribute("data-url")).toBeNull();
    await vi.waitFor(() =>
      expect(page.getByRole("status").getAttribute("data-url")).toBe("blob:original"),
    );
  },
);
