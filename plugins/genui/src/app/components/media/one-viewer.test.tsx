// @vitest-environment jsdom
// Every GenUI picture opens in bb's own lightbox, by pressing the picture.
// Nothing sits on the picture to open a second viewer.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createPortal } from "react-dom";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { UiRuntimeContext, type UiRuntime } from "../../block/runtime";
import { OptionCards } from "../inputs/choose";
import { Image } from "../content/media";
import { Video } from "./Video";
import { Gallery } from "./webMedia";

interface LightboxProps {
  readonly imageSrc: string | null;
  readonly imageAlt: string;
  readonly navigationStatus?: string;
  readonly onNext: () => void;
  readonly onClose: () => void;
}

vi.mock("../kit/motion", async (original) => ({
  ...(await original<typeof import("../kit/motion")>()),
  useEntrance: () => null,
}));
vi.mock("../../block/webLookups", () => ({ useImageSearch: () => null }));
vi.mock("@get-bb/plugin-sdk/app", async (original) => ({
  ...(await original<typeof import("@get-bb/plugin-sdk/app")>()),
  experimental_usePluginId: () => "genui",
  experimental_Icon: () => <svg aria-hidden="true" />,
  useSettings: () => ({ values: { animations: false }, isLoading: false }),
  // The parts of bb's image-lightbox.tsx that GenUI and the annotator rely on.
  experimental_ImageLightbox: (props: LightboxProps) =>
    createPortal(
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- bb's lightbox is a div
      <div role="dialog" aria-modal="true" aria-label="bb lightbox">
        {props.imageSrc === null ? null : <img src={props.imageSrc} alt={props.imageAlt} />}
        <p data-testid="status">{props.navigationStatus}</p>
        <button type="button" aria-label="Next image" onClick={props.onNext} />
        <button type="button" aria-label="Close image preview" onClick={props.onClose} />
      </div>,
      document.body,
    ),
}));

const setValue = vi.fn();
/** Each file is read whole: its URL names it. */
const loadImage = Object.assign(
  async (src: string) => ({ ok: true as const, url: `blob:${src}` }),
  {
    peek: (src: string) => ({ ok: true as const, url: `blob:${src}` }),
    size: () => ({ width: 1600, height: 900 }),
    rememberSize: () => {},
    forget: () => {},
  },
);

function show(node: ReactNode) {
  const runtime = {
    setValue,
    run: async () => {},
    openFile: async () => true,
    loadImage,
    holdHeight: () => () => {},
    readText: null,
    loadVideo: async () => ({ ok: true, url: "blob:clip", expiresAtMs: null, owned: true }),
    superseded: false,
    threadId: "thread",
    blockKey: null,
  } as unknown as UiRuntime;
  return render(<UiRuntimeContext value={runtime}>{node}</UiRuntimeContext>);
}

const lightbox = () => screen.queryAllByRole("dialog");
const picture = () => lightbox()[0]?.querySelector("img")?.getAttribute("src");
const inline = (page: ReturnType<typeof show>) =>
  [...page.container.querySelectorAll("button")].map(
    (button) => button.getAttribute("aria-label") ?? button.getAttribute("role"),
  );

beforeEach(() => {
  vi.stubGlobal("CSS", { supports: () => true });
  URL.revokeObjectURL = vi.fn();
  setValue.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("Image: the picture is the only control, and gives focus back when the lightbox closes", () => {
  const page = show(<Image props={{ src: "shot.png", alt: "Shot" }} />);
  expect(inline(page)).toEqual(["Shot. View full size"]);
  const button = page.getByRole("button", { name: "Shot. View full size" });
  fireEvent.click(button);
  expect(lightbox()).toHaveLength(1);
  expect(picture()).toBe("blob:shot.png");
  // One picture has no place in a row to state, as for a single chat attachment.
  expect(screen.getByTestId("status").textContent).toBe("");
  fireEvent.click(screen.getByRole("button", { name: "Close image preview" }));
  expect(lightbox()).toHaveLength(0);
  expect(document.activeElement).toBe(button);
});

it("Image: GenUI adds no button to bb's lightbox", () => {
  const page = show(<Image props={{ src: "shot.png", alt: "Shot" }} />);
  fireEvent.click(page.getByRole("button"));
  const labels = [...lightbox()[0]!.querySelectorAll("button")].map((button) =>
    button.getAttribute("aria-label"),
  );
  expect(labels).toEqual(["Next image", "Close image preview"]);
});

it("Gallery: each tile's picture is its only control, and the lightbox steps through them", () => {
  const page = show(<Gallery props={{ images: ["a.png", { src: "b.png", caption: "Second" }] }} />);
  expect(inline(page)).toEqual(["View full size", "Second. View full size"]);
  fireEvent.click(page.getByRole("button", { name: "View full size" }));
  expect(picture()).toBe("blob:a.png");
  expect(screen.getByTestId("status").textContent).toBe("1 / 2");
  fireEvent.click(screen.getByRole("button", { name: "Next image" }));
  expect(picture()).toBe("blob:b.png");
});

it("OptionCards: pressing the picture opens it, pressing the card picks it", () => {
  const options = [
    { value: "sky", title: "Sky", detail: "Calm", image: "sky.png" },
    { value: "hill", title: "Hill", detail: "Green", image: "hill.png" },
  ];
  const page = show(
    <OptionCards
      props={{ value: { name: "mood", value: "sky" }, options, label: null } as never}
    />,
  );
  expect(inline(page)).toEqual(["radio", "View Sky full size", "radio", "View Hill full size"]);
  // The picture's button covers the picture itself: there is no icon over its corner.
  expect(page.container.querySelectorAll("button svg")).toHaveLength(0);
  fireEvent.click(page.getByRole("button", { name: "View Hill full size" }));
  expect(picture()).toBe("blob:hill.png");
  expect(setValue).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Close image preview" }));
  fireEvent.click(page.getByText("Hill"));
  expect(setValue).toHaveBeenCalledWith("mood", "hill");
  expect(lightbox()).toHaveLength(0);
});

it("OptionCards: a picture that can't be drawn opens nothing, so a press there picks the option", () => {
  const options = [
    { value: "sky", title: "Sky", detail: null, image: "sky.png" },
    { value: "hill", title: "Hill", detail: null, image: "hill.png" },
  ];
  const page = show(
    <OptionCards
      props={{ value: { name: "mood", value: "sky" }, options, label: null } as never}
    />,
  );
  fireEvent.error(page.container.querySelectorAll("img")[1]!);
  expect(inline(page)).toEqual(["radio", "View Sky full size", "radio"]);
  fireEvent.click(page.getByText("Image unavailable"));
  expect(setValue).toHaveBeenCalledWith("mood", "hill");
  // Nor does the viewer step to it from another option's.
  fireEvent.click(page.getByRole("button", { name: "View Sky full size" }));
  expect(screen.getByTestId("status").textContent).toBe("");
});

it.each(["A clip", null])(
  "Video: the poster's one button is under the player (caption %s)",
  async (caption) => {
    const page = show(<Video props={{ src: "clip.webm", poster: "poster.png", caption }} />);
    const button = await page.findByRole("button", { name: "View video poster" });
    expect(button.closest("figcaption")).not.toBeNull();
    await vi.waitFor(() => expect(page.container.querySelector("video")).not.toBeNull());
    expect(inline(page)).toEqual(["View video poster"]);
    fireEvent.click(button);
    expect(picture()).toBe("blob:poster.png");
  },
);
