import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { mountPanelTabGlide } = await import("../app/panel-tab-glide.ts");

const GLIDE = "[data-monokai-tab-glide]";
const TARGET = "data-monokai-tab-glide-target";
const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(null)));

interface FakeAnimation {
  element: Element;
  keyframes: Keyframe[];
  cancelled: boolean;
  finish: () => void;
}
let animations: FakeAnimation[];
const realAnimate = HTMLElement.prototype.animate;

beforeEach(() => {
  animations = [];
  HTMLElement.prototype.animate = function (keyframes) {
    let resolve!: () => void;
    const finished = new Promise<void>((r) => (resolve = r));
    const record: FakeAnimation = {
      element: this,
      keyframes: keyframes as Keyframe[],
      cancelled: false,
      finish: () => resolve(),
    };
    animations.push(record);
    return {
      finished,
      cancel: () => {
        record.cancelled = true;
      },
    } as unknown as Animation;
  };
});

/** Every mount, so a failing test cannot leave its observer running into the next. */
const mounted: AbortController[] = [];

afterEach(() => {
  for (const controller of mounted.splice(0)) controller.abort();
  HTMLElement.prototype.animate = realAnimate;
  document.body.replaceChildren();
});

/** Gives an element a fixed layout box; the test DOM lays nothing out. */
function place(element: Element, left: number, top: number, width: number, height: number) {
  const box = {
    left,
    top,
    width,
    height,
    x: left,
    y: top,
    right: left + width,
    bottom: top + height,
  };
  element.getBoundingClientRect = () => ({ ...box, toJSON: () => box }) as DOMRect;
}

/** The width a highlight keyframe's `inset(top right bottom left …)` leaves visible. */
function insetWidth(keyframe: Keyframe | undefined, hostWidth: number) {
  const [, right = 0, , left = 0] = /inset\(([^)]*?)\s+round/
    .exec(String(keyframe?.clipPath))![1]!
    .split(/\s+/)
    .map(Number.parseFloat);
  return hostWidth - right - left;
}

function pill(parent: Element, pressed: boolean) {
  const element = document.createElement("div");
  element.setAttribute("data-tab-pill", "");
  const button = document.createElement("button");
  button.setAttribute("aria-pressed", String(pressed));
  element.append(button);
  parent.append(element);
  return button;
}

/** Moves the selection the way bb does: both buttons flip in one commit. */
function select(from: HTMLButtonElement, to: HTMLButtonElement, pointer = true) {
  if (pointer) to.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
  from.setAttribute("aria-pressed", "false");
  to.setAttribute("aria-pressed", "true");
}

function mount(options: { reduced?: boolean } = {}) {
  const controller = new AbortController();
  mounted.push(controller);
  const dispose = mountPanelTabGlide({
    signal: controller.signal,
    reducedMotion: () => options.reduced ?? false,
  });
  return { controller, dispose };
}

const PAGER_WIDTH = 700;
const VIEWPORT_LEFT = 120;
const GAP = 4;

/**
 * bb's tab pager, shown at 767px and narrower: 44px pinned circles, then a
 * viewport as wide as the chips that fit (`visible`, from the page's first
 * chip), whose row bb steps with an inline translateX, hiding the chips
 * outside it. The active chip rests at its own slot. `active` indexes the
 * chips; -1 is the first pin. `page(first)` is bb's step: the row's offset,
 * the viewport's width, the chips' visibility, and where each chip is drawn.
 */
function pager(chipWidths: number[], active: number, visible = 1, pinCount = 2) {
  const root = document.createElement("div");
  root.setAttribute("data-testid", "mobile-panel-tab-pager");
  place(root, 0, 0, PAGER_WIDTH, 52);
  const pinned = document.createElement("div");
  const navigation = document.createElement("div");
  const viewport = document.createElement("div");
  viewport.setAttribute("data-testid", "mobile-panel-tab-viewport");
  const row = document.createElement("div");
  viewport.append(row);
  navigation.append(viewport);
  root.append(pinned, navigation);
  const pins = Array.from({ length: pinCount }, (_, index) => {
    const button = pill(pinned, active === -1 - index);
    place(button.parentElement!, 4 + index * 48, 4, 44, 44);
    return button;
  });
  const slots = chipWidths.map((_, index) =>
    chipWidths.slice(0, index).reduce((sum, width) => sum + width + GAP, 0),
  );
  const chips = chipWidths.map((_, index) => {
    const wrapper = document.createElement("div");
    wrapper.setAttribute("data-panel-tab-measure", "true");
    row.append(wrapper);
    return pill(wrapper, index === active);
  });
  const page = (first: number) => {
    const last = Math.min(first + visible, chipWidths.length) - 1;
    const offset = -slots[first]!;
    const width = slots[last]! + chipWidths[last]! - slots[first]!;
    row.setAttribute("style", `transform: translateX(${offset}px);`);
    viewport.setAttribute("style", `width: ${width}px;`);
    place(viewport, VIEWPORT_LEFT, 0, width, 52);
    for (const [index, chip] of chips.entries()) {
      const shown = index >= first && index <= last;
      chip.parentElement!.parentElement!.style.visibility = shown ? "" : "hidden";
      place(
        chip.parentElement!,
        VIEWPORT_LEFT + slots[index]! + offset,
        12,
        chipWidths[index]!,
        28,
      );
    }
  };
  page(visible === 1 ? Math.max(active, 0) : 0);
  document.body.append(root);
  return { root, viewport, row, pins, chips, page };
}

/** The [left, right] a highlight keyframe leaves visible, in page coordinates. */
function spanOf(keyframe: Keyframe | undefined) {
  const width = insetWidth(keyframe, PAGER_WIDTH);
  const left = Number.parseFloat(
    /inset\(([^)]*?)\s+round/.exec(String(keyframe?.clipPath))![1]!.split(/\s+/)[3]!,
  );
  return [left, left + width];
}

test("a switch mid-flight to a tab of another size lands at once", async () => {
  const { root, pins, chips } = pager([112], -1);
  const { dispose } = mount();
  select(pins[0]!, pins[1]!);
  await frame();
  select(pins[1]!, chips[0]!);
  await frame();
  expect(root.querySelector(GLIDE)).toBeNull();
  expect(animations).toHaveLength(1);
  expect(animations[0]!.cancelled).toBe(true);
  expect(pins[1]!.parentElement!.hasAttribute(TARGET)).toBe(false);
  expect(chips[0]!.parentElement!.hasAttribute(TARGET)).toBe(false);
  dispose();
});

test("a pager step a frame after the switch joins the flight", async () => {
  const { root, row, chips, page } = pager([144, 144, 144], 0, 2);
  const { dispose } = mount();
  select(chips[0]!, chips[1]!);
  await frame();
  page(1);
  await frame();
  expect(root.querySelectorAll(GLIDE)).toHaveLength(1);
  expect(animations[0]!.cancelled).toBe(true);
  expect(
    animations.find((animation) => animation.element === row)?.keyframes.map((k) => k.transform),
  ).toEqual(["translateX(0px)", "translateX(-148px)"]);
  expect(
    spanOf(
      animations.find((animation) => animation.element !== row && !animation.cancelled)
        ?.keyframes[1],
    ),
  ).toEqual([120, 264]);
  expect(chips[1]!.parentElement!.hasAttribute(TARGET)).toBe(true);
  dispose();
});
