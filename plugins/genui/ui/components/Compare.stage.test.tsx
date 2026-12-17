// @vitest-environment jsdom
import { act, render, fireEvent, cleanup } from "@testing-library/react";
import { it, expect, vi, afterEach } from "vitest";
import { Stage } from "./Compare";
import { FIT_VIEW } from "./zoomMath";
const calls: string[] = [];
vi.mock("./viewer", () => ({
  NO_BB_SWIPE: {},
  useViewer: () => ({ open: () => calls.push("expand"), preview: () => calls.push("preview") }),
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
it.each([false, true, "unmount"])("pending preview then expand %s", (expand) => {
  vi.useFakeTimers();
  calls.length = 0;
  const photo = (src: string, label: string) => ({ src, label, named: true, meta: [], note: null });
  const decoded = (url: string) => ({
    status: "ready" as const,
    url,
    image: new Image(),
    size: { width: 400, height: 300 },
  });
  const props: React.ComponentProps<typeof Stage> = {
    mode: "side",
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
  const page = render(<Stage {...props} />);
  fireEvent.click(page.getByLabelText("View After full size"), { detail: 1 });
  if (expand === "unmount") page.unmount();
  else if (expand) fireEvent.click(page.getByText("Open full screen"));
  act(() => {
    vi.advanceTimersByTime(400);
  });
  expect(calls).toEqual(expand === "unmount" ? [] : expand ? ["expand"] : ["preview"]);
});
