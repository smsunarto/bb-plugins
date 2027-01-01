// @vitest-environment jsdom
import { act, render, fireEvent, cleanup } from "@testing-library/react";
import { it, expect, vi, afterEach } from "vite-plus/test";
import { Stage } from "./Compare";
import { FIT_VIEW } from "../media/zoomMath";
const calls: string[] = [];
vi.mock("../media/viewer", () => ({
  NO_BB_SWIPE: {},
  useViewer: () => ({ open: (at: number) => calls.push(`open ${at}`) }),
}));
vi.mock("../data/chartKit", () => ({ useWidth: () => [null, 800] }));
vi.mock("../kit/kit", () => ({ Segmented: () => null }));
vi.mock("@get-bb/plugin-sdk/app", () => ({ experimental_Icon: "span" }));
vi.mock("../kit/iconButton", () => ({
  IconButton: ({ label, onClick }: { label: string; onClick: () => void }) => (
    <button type="button" onClick={onClick}>
      {label}
    </button>
  ),
}));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const photo = (src: string, label: string) => ({ src, label, named: true, meta: [], note: null });
const decoded = (url: string) => ({
  status: "ready" as const,
  url,
  image: new Image(),
  size: { width: 400, height: 300 },
});
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);
type Props = React.ComponentProps<typeof Stage>;
function stage(mode: Props["mode"], diff: Props["diff"] = { status: "waiting" }) {
  vi.useFakeTimers();
  calls.length = 0;
  const props: React.ComponentProps<typeof Stage> = {
    mode,
    reference: photo("a", "Before"),
    candidate: photo("b", "After"),
    referenceSize: null,
    candidateSize: null,
    view: FIT_VIEW,
    referenceImage: decoded("blob:a"),
    candidateImage: decoded("blob:b"),
    diff,
    wipe: 0.5,
    opacity: 0.5,
    blinking: false,
    tolerance: 8,
    selected: null,
    setView: vi.fn(),
    onMode: vi.fn(),
    setWipe: vi.fn(),
    setOpacity: vi.fn(),
    setBlinking: vi.fn(),
    setTolerance: vi.fn(),
    setSelected: vi.fn(),
  };
  const page = render(<Stage {...props} />);
  return {
    ...page,
    update: (next: Partial<Props>) => page.rerender(<Stage {...props} {...next} />),
  };
}
const wait = () => act(() => void vi.advanceTimersByTime(400));

it("only paints changed pixels in Difference mode and reuses the canvas across zooms", () => {
  const putImageData = vi.fn();
  const createImageData = vi.fn((width: number, height: number) => ({
    data: new Uint8ClampedArray(width * height * 4),
  }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => ({ putImageData, createImageData }) as never,
  );
  const encode = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL");
  const diff = {
    status: "ready",
    deltas: Uint8Array.of(8, 9),
    changed: 1,
    total: 2,
    regions: [],
    more: 0,
    tolerance: 8,
    grid: { width: 2, height: 1, scale: 1 },
  } as const;
  const page = stage("side", diff);
  page.update({ mode: "wipe" });
  page.update({ mode: "overlay" });
  expect(createImageData).not.toHaveBeenCalled();
  page.update({ mode: "difference" });
  expect(createImageData).toHaveBeenCalledWith(2, 1);
  expect(putImageData).toHaveBeenCalledWith(
    { data: Uint8ClampedArray.of(0, 0, 0, 0, 255, 0, 80, 255) },
    0,
    0,
  );
  page.update({ mode: "difference", view: { ...FIT_VIEW, zoom: 2 } });
  expect(putImageData).toHaveBeenCalledTimes(1);
  page.update({ mode: "difference", diff: { ...diff, tolerance: 9, changed: 0 } });
  expect(page.container.querySelector("canvas")).toBeNull();
  expect(encode).not.toHaveBeenCalled();
});

it("side by side, a press on a picture is the one way to open it", () => {
  const page = stage("side");
  expect(page.queryByText("Open full screen")).toBeNull();
  fireEvent.click(page.getByLabelText("View After full size"), { detail: 1 });
  expect(calls).toEqual([]);
  wait();
  expect(calls).toEqual(["open 1"]);
});

it("drops a pending open when the block goes away", () => {
  const page = stage("side");
  fireEvent.click(page.getByLabelText("View After full size"), { detail: 1 });
  page.unmount();
  wait();
  expect(calls).toEqual([]);
});

it.each(["wipe", "overlay", "difference"] as const)(
  "%s, where a press does something else, keeps one button that opens the same viewer",
  (mode) => {
    const page = stage(mode);
    expect(page.queryByLabelText(/full size/)).toBeNull();
    fireEvent.click(page.getByText("Open full screen"));
    expect(calls).toEqual(["open 0"]);
  },
);
