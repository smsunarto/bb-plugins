/**
 * A press on a button that has just come under the pointer, in Chromium: whatever moved it, the
 * press was aimed at what stood there before, so nothing is answered.
 */
import { afterEach, expect, test } from "vite-plus/test";
import {
  click,
  drawBanner,
  pass,
  PHONE,
  resize,
  tap,
  until,
  type Point,
  type Scene,
} from "../../test/browser-page.ts";
import { SETTLE_MS } from "./loading.tsx";

const find = <T extends Element = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector);
const saying = (text: string) =>
  [...document.querySelectorAll("button")].find((each) => each.textContent.includes(text));
const SHIP_ONE = 'button[aria-label="Ship BBP-1"]';
/** Ship N ready: the one button that answers outside the rows. */
const SHIP_READY = "[data-captain-answer]:not([data-captain-item] *)";

const at = (target: Element, across = 0.5): Point => {
  const box = target.getBoundingClientRect();
  return { x: box.x + box.width * across, y: box.y + box.height / 2 };
};
/** What answers at a point: the name of the button there. */
const under = ({ x, y }: Point) => {
  const there = document.elementFromPoint(x, y)?.closest("button");
  return there?.ariaLabel ?? there?.textContent ?? "nothing";
};

const shows = (selector: string, wanted = true) =>
  until(
    () => (find(selector)?.getBoundingClientRect().width ?? 0) > 0 === wanted,
    `${selector} ${wanted ? "shown" : "gone"}`,
  );
/** Draws the banner, and leaves it long enough for every press to count. */
async function draw(scene?: Scene) {
  const drawn = await drawBanner(scene);
  await shows(SHIP_ONE);
  await pass(1000);
  return drawn;
}

test("Ship 2 ready, gone and back in its place", async () => {
  const { sent, fail } = await draw();
  const place = at(find(SHIP_READY)!);
  fail();
  await shows(SHIP_READY, false);
  fail();
  await shows(SHIP_READY);
  expect(at(find(SHIP_READY)!)).toEqual(place);

  // At once it does nothing, and the same press half a second later answers.
  expect(under(place)).toMatch(/^Ship/u);
  await click(place);
  await pass(SETTLE_MS);
  expect(sent()).toEqual([]);
  expect(under(place)).toMatch(/^Ship/u);
  await click(place);
  await pass(20);
  expect(sent()).toHaveLength(1);
});

const width = innerWidth;
afterEach(() => resize(width));

/** A finger taps Cancel of an open question's box twice, at each of some places and paces. */
test.runIf(PHONE).each([
  ["", 320, {}],
  [" before its review is in", 390, { unreviewed: true }],
])(
  "a double tap on Cancel of a change's box, where Ship comes back, ships nothing%s, at %i px",
  async (_, wide, scene) => {
    await resize(wide);
    const came: string[] = [];
    for (const across of [0.1, 0.9])
      for (const gap of [150, 480]) {
        const what = `at ${across}, ${gap} ms`;
        const { sent } = await draw(scene);
        // A key's click, which leaves the pointer where it is.
        find('[data-captain-item="ask:a1"] [data-captain-toggle]')!.click();
        await pass(1000);
        await tap(at(saying("Request changes")!));
        await pass(1000);
        saying("Cancel")!.scrollIntoView({ block: "nearest" });
        const place = at(saying("Cancel")!, across);
        expect(under(place), what).toBe("Cancel");
        await tap(place);
        await pass(gap);
        const there = under(place);
        came.push(there);
        await tap(place);
        await pass(SETTLE_MS);
        expect(sent(), `${what}, on ${there}`).toEqual([]);
        expect(saying("Cancel"), what).toBeUndefined();
        // The answer there still takes the next tap.
        if (gap < 480 || !/^(?:Ship|Approve|Hold|Dismiss)/u.test(there)) continue;
        await tap(place);
        await pass(20);
        expect(sent(), `${what}, later`).toHaveLength(1);
      }
    expect(came).toContainEqual(expect.stringMatching(/^Ship/u));
  },
);
