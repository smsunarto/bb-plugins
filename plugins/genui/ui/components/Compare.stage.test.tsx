// @vitest-environment jsdom
import { act, render, fireEvent, cleanup } from "@testing-library/react";
import { it, expect, vi, afterEach } from "vitest";
import { Stage } from "./Compare";
import { FIT_VIEW } from "./zoomMath";
const calls: string[] = [];
vi.mock("./viewer", () => ({
  NO_BB_SWIPE: {},
  useViewer: () => ({ open: (at: number) => calls.push(`open ${at}`) }),
}));
vi.mock("./chartKit", () => ({ useWidth: () => [null, 800] }));
vi.mock("./kit", () => ({ Segmented: () => null }));
vi.mock("@get-bb/plugin-sdk/app", () => ({ experimental_Icon: "span" }));
vi.mock("./iconButton", () => ({
  IconButton: ({ label, onClick }: { label: string; onClick: () => void }) => (
    <button type="button" onClick={onClick}>
      {label}
    </button>
  ),
}));
afterEach(() => {
  cleanup();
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
function stage(mode: React.ComponentProps<typeof Stage>["mode"]) {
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
    diff: { status: "waiting" },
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
  return render(<Stage {...props} />);
}
const wait = () => act(() => void vi.advanceTimersByTime(400));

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
