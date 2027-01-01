// @vitest-environment jsdom
// What the pill shows while the machine's answer, or a settle to a mode it allows, is on its way.
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { Profiler, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  bb,
  pick,
  publish,
  resetFakeComposer,
  setCeiling,
  trigger,
} from "../../../test/permission-test-composer";
import { CompactViewportOverrideProvider } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { permissionModeOption } from "../../core/permission-modes";
// workaround:t3-composer/thread-permission-reset begin
import { forgetAllPermissionModes } from "../../thread-permission-picks";
// workaround:t3-composer/thread-permission-reset end

vi.mock(
  "./composer-handle",
  async () => (await import("../../../test/permission-test-composer")).composerHandleMock,
);
vi.mock(
  "../model-picker/catalog",
  async () => (await import("../../../test/permission-test-composer")).catalogMock,
);
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const { fakeSdk } = await import("../../../test/permission-test-composer");
  const sdk = fakeSdk();
  return {
    ...(await importOriginal<typeof import("@get-bb/plugin-sdk/app")>()),
    useSdk: () => sdk,
  };
});
const { ComposerPermissionControl } = await import("./ComposerPermissionControl");

const REFUSED = "BB kept the current permission mode.";
/** Each different thing the pill showed once a commit was done, and so could be painted. */
let frames: string[] = [];
/** Modes shown that were not on; every test expects none. */
let wrong: string[] = [];
function record() {
  const button = document.querySelector("button[aria-label^='Permission mode: ']");
  const name = button?.getAttribute("aria-label")?.replace("Permission mode: ", "");
  const shimmer = document.querySelector("[data-t3-permission] .animate-pulse") && "shimmer";
  const on = permissionModeOption(bb.composer!.selection!.permissionMode!)!.label;
  if (name && name !== on) wrong.push(`${name} while on ${on}`);
  const frame = name ?? shimmer ?? "nothing";
  if (frame !== frames.at(-1)) frames.push(frame);
}
/** Opens a composer on Full Access, in a tray BB has made inert or not. */
function open(threadId: string | null, inert = false) {
  bb.threadId = threadId;
  bb.mode = "full";
  publish();
  render(
    <CompactViewportOverrideProvider isCompactViewport>
      <div inert={inert}>
        <Profiler id="pill" onRender={() => queueMicrotask(record)}>
          <ComposerPermissionControl />
        </Profiler>
      </div>
    </CompactViewportOverrideProvider>,
  );
}
/** The same mode in another composer, as when a thread starts somewhere else. */
function openNext(which: "a" | "b" = "b") {
  act(() => {
    if (bb.threadId) bb.threadId = which;
    else bb.newThreadKey = which;
    bb.mode = "full";
    publish();
  });
}
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 10)));

beforeEach(() => {
  resetFakeComposer();
  frames = [];
  wrong = [];
});
afterEach(() => {
  cleanup();
  expect(wrong).toEqual([]);
  // workaround:t3-composer/thread-permission-reset begin
  forgetAllPermissionModes();
  // workaround:t3-composer/thread-permission-reset end
});

const noAnswer = () => void (bb.machineKnown = false);
const failedRead = () => void (bb.readFailed = true);
const allows = () => {};
const limited = (more: () => void) => () => {
  bb.ceiling = "auto";
  more();
};
const running = limited(() => (bb.hold = { release() {} }));
/** BB takes a tick, so the frames before it applies are seen. */
const applied = limited(() => {
  bb.hold = { release() {} };
  setTimeout(() => bb.hold?.release());
});
const refused = limited(() => bb.refuses.add("auto"));
const failed = limited(() => (bb.fails = "BB is offline"));
const FULL = "Full Access";
const AUTO = "Approve for me";

it.each([
  // composer, machine and settle, what the pill shows in turn, message
  ["new", "no answer", noAnswer, ["shimmer"], null],
  ["new", "failed read", failedRead, ["nothing"], null],
  ["new", "allows it", allows, [FULL], null],
  ["new", "settle running", running, ["shimmer"], null],
  ["new", "settle applied", applied, ["shimmer", AUTO], null],
  ["new", "settle refused", refused, ["shimmer", FULL], REFUSED],
  ["new", "settle failed", failed, ["shimmer", FULL], "BB is offline"],
  ["new", "settle not run", applied, ["shimmer", FULL], "Answer the agent's question first."],
  ["existing", "no answer", noAnswer, [FULL], null],
  ["existing", "failed read", failedRead, [FULL], null],
  ["existing", "allows it", allows, [FULL], null],
  ["existing", "settle running", running, [FULL], null],
  ["existing", "settle applied", applied, [FULL, AUTO], null],
  ["existing", "settle refused", refused, [FULL], REFUSED],
  ["existing", "settle failed", failed, [FULL], "BB is offline"],
  ["existing", "settle not run", applied, [FULL], "Answer the agent's question first."],
])("shows only what is on: %s thread, %s", async (thread, state, arrange, shown, message) => {
  arrange();
  open(thread === "new" ? null : "a", state === "settle not run");
  await settle();
  expect(frames).toEqual(shown);
  expect(screen.queryByRole("alert", { hidden: true })?.textContent ?? null).toBe(message);
});

it.each(["new", "existing"])(
  "settles the next %s thread's mode too, when the first settle is still running",
  async (thread) => {
    bb.ceiling = "auto";
    bb.hold = { release() {} };
    open(thread === "new" ? null : "a");
    await waitFor(() => expect(bb.calls).toHaveLength(1));
    const first = bb.hold;
    bb.hold = null;
    openNext();
    await settle();
    expect(bb.calls).toHaveLength(2);
    expect(trigger().textContent).toContain(AUTO);
    await act(async () => first.release());
    expect(trigger().textContent).toContain(AUTO);
  },
);

it("shows the first composer's mode on return, whatever became of the next one's settle", async () => {
  bb.ceiling = "auto";
  bb.refuses.add("auto");
  bb.newThreadKey = "a";
  open(null);
  await screen.findByText(REFUSED);
  bb.refuses.clear();
  bb.hold = { release() {} };
  openNext("b");
  await waitFor(() => expect(bb.calls).toHaveLength(2));
  await settle();
  expect(frames.at(-1)).toBe("shimmer");
  const next = bb.hold;
  frames = [];
  openNext("a");
  await settle();
  await act(async () => next.release());
  await settle();
  expect(frames).toEqual([FULL]);
  expect(bb.calls).toHaveLength(2);
});

it("settles again once the mode and the limit have moved away from the refused ones", async () => {
  bb.ceiling = "auto";
  bb.refuses.add("auto");
  open(null);
  await screen.findByText(REFUSED);
  bb.refuses.clear();
  await pick(/Accept Edits/);
  await settle();
  setCeiling("full");
  await pick(/Full Access/);
  await settle();
  setCeiling("auto");
  await waitFor(() => expect(trigger().textContent).toContain(AUTO));
  expect(bb.calls.map((call) => call.permissionMode)).toEqual([
    "auto",
    "accept-edits",
    "full",
    "auto",
  ]);
});

it("settles again once the limit alone went up and came back", async () => {
  bb.ceiling = "auto";
  bb.refuses.add("auto");
  open(null);
  await screen.findByText(REFUSED);
  bb.refuses.clear();
  setCeiling("full");
  await settle();
  setCeiling("auto");
  await waitFor(() => expect(trigger().textContent).toContain(AUTO));
});

it("keeps a composer's refusal when another composer's late settle is refused too", async () => {
  bb.ceiling = "auto";
  bb.refuses.add("auto");
  bb.newThreadKey = "a";
  open(null);
  await screen.findByText(REFUSED);
  bb.hold = { release() {} };
  openNext("b");
  await waitFor(() => expect(bb.calls).toHaveLength(2));
  await settle();
  const next = bb.hold;
  openNext("a");
  await act(async () => next.release());
  await settle();
  // The machine is read again and answers the same.
  for (const known of [false, true]) {
    act(() => {
      bb.machineKnown = known;
      publish();
    });
    await settle();
  }
  expect(trigger().textContent).toContain(FULL);
  expect(bb.calls).toHaveLength(2);
});

it("shimmers until the later of two overlapping settles ends, not the first", async () => {
  bb.ceiling = "auto";
  bb.newThreadKey = "a";
  bb.hold = { release() {} };
  open(null);
  await waitFor(() => expect(bb.calls).toHaveLength(1));
  await settle();
  const first = bb.hold;
  openNext("b");
  await waitFor(() => expect(bb.calls).toHaveLength(2));
  await settle();
  const second = bb.hold;
  expect(second).not.toBe(first);
  await act(async () => first.release());
  await settle();
  expect(frames).toEqual(["shimmer"]);
  await act(async () => second.release());
  await settle();
  expect(frames).toEqual(["shimmer", AUTO]);
});

it("never paints the mode about to change", async () => {
  bb.threadId = null;
  bb.mode = "full";
  // One mode draws no menu, whose own layout effects would run every waiting effect.
  bb.modes = ["auto"];
  bb.hold = { release() {} };
  publish();
  const host = document.body.appendChild(document.createElement("div"));
  // The observer runs once React's task is over, which is when a browser could paint. A slow
  // commit ends that task before ordinary effects run; `act` would run them all first.
  const SlowCommit = () => {
    useLayoutEffect(() => {
      const end = performance.now() + 30;
      while (performance.now() < end);
    }, []);
    return null;
  };
  const painted: string[] = [];
  const observer = new MutationObserver(() => {
    const isShimmer = host.querySelector(".animate-pulse") !== null;
    painted.push(isShimmer ? "shimmer" : host.querySelector("button") ? "mode" : "empty");
  });
  observer.observe(host, { childList: true, subtree: true });
  const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  environment.IS_REACT_ACT_ENVIRONMENT = false;
  const root = createRoot(host);
  try {
    root.render(
      <>
        <ComposerPermissionControl />
        <SlowCommit />
      </>,
    );
    await waitFor(() => expect(bb.calls).toHaveLength(1));
    expect(new Set(painted)).toEqual(new Set(["shimmer"]));
  } finally {
    observer.disconnect();
    root.unmount();
    host.remove();
    environment.IS_REACT_ACT_ENVIRONMENT = true;
  }
});

it("does not settle again after a pick by hand that BB refuses, and keeps its message", async () => {
  bb.ceiling = "auto";
  bb.refuses = new Set(["auto", "accept-edits"]);
  open(null);
  await screen.findByText(REFUSED);
  await pick(/Accept Edits/);
  await settle();
  expect(bb.calls.map((call) => call.permissionMode)).toEqual(["auto", "accept-edits"]);
  expect(screen.getByText(REFUSED)).toBeTruthy();
  expect(trigger().textContent).toContain(FULL);
});

it("still settles once the limit drops to a mode BB refused as a pick by hand", async () => {
  bb.refuses.add("auto");
  open(null);
  await pick(/Approve for me/);
  await screen.findByText(REFUSED);
  bb.refuses.clear();
  setCeiling("auto");
  await waitFor(() => expect(trigger().textContent).toContain(AUTO));
  expect(bb.calls).toHaveLength(2);
});
