import { afterAll, afterEach, beforeAll, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { installTestPluginRuntime } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { act, cleanup, render } = await import("@testing-library/react");
const { Skeleton } = await import("../src/skeleton");
const { Spinner } = await import("../src/spinner");
const { StatusDot } = await import("../src/status-dot");

let entries: ((entries: { target: Element; isIntersecting: boolean }[]) => void) | undefined;
const observed = new Set<Element>();

const original = globalThis.IntersectionObserver;
beforeAll(() => {
  Object.assign(globalThis, {
    IntersectionObserver: class {
      constructor(callback: NonNullable<typeof entries>) {
        entries = callback;
      }
      observe(element: Element) {
        observed.add(element);
      }
      unobserve(element: Element) {
        observed.delete(element);
      }
      disconnect() {
        observed.clear();
      }
    },
  });
});
// Later files in this process get back what they would have had.
afterAll(() => {
  if (original) globalThis.IntersectionObserver = original;
  else Reflect.deleteProperty(globalThis, "IntersectionObserver");
});
afterEach(cleanup);

const see = (target: Element, isIntersecting: boolean) =>
  act(async () => entries!([{ target, isIntersecting }]));

test("pauses each loading cue off screen, resumes it, and lets go on unmount", async () => {
  const { container, unmount } = render(
    <>
      <Skeleton className="h-4" />
      <Spinner className="size-3" />
      <StatusDot pulse />
    </>,
  );
  const cues = [...container.children];
  expect([...observed]).toEqual(cues);
  for (const cue of cues) {
    expect(cue.className).toMatch(/\banimate-(pulse|spin)\b/);
    expect(cue.className).toContain(
      "[&:is([data-motion-offscreen],[inert]_*)]:[animation-play-state:paused]",
    );
    await see(cue, false);
    expect(cue.hasAttribute("data-motion-offscreen")).toBe(true);
    await see(cue, true);
    expect(cue.hasAttribute("data-motion-offscreen")).toBe(false);
  }
  unmount();
  expect(observed.size).toBe(0);
});

test("turns an HTML element, not the svg, and gives the caller's classes to the icon", async () => {
  const { container } = render(<Spinner className="size-3 text-primary" />);
  const root = container.firstElementChild!;
  expect(root.tagName).toBe("SPAN");
  expect(root.getAttribute("aria-hidden")).toBe("true");
  const icon = root.firstElementChild!;
  expect(icon.classList.contains("size-3")).toBe(true);
  expect(icon.classList.contains("size-3.5")).toBe(false);
  expect(icon.className).toContain("text-primary");
  expect(icon.className).not.toContain("animate-");
});

test("leaves a still status dot alone", async () => {
  const { container } = render(<StatusDot />);
  expect(container.firstElementChild!.className).not.toContain("animate-");
  expect(observed.size).toBe(0);
});
