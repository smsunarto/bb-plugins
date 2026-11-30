import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { Checkbox } from "../src/checkbox";
import { Switch } from "../src/switch";
import { Toggle } from "../src/toggle";
import { TooltipProvider, Tooltip, TooltipTrigger } from "../src/tooltip";
import { styles } from "../src/styles";

const css = readFileSync(new URL("../src/controls.css", import.meta.url), "utf8");

describe("touch targets and focus", () => {
  test("phones give buttons and compact controls a 44px hit area", () => {
    const start = css.indexOf("@media (width < 48rem) and (pointer: coarse) {");
    expect(start).toBeGreaterThanOrEqual(0);
    const coarse = css.slice(start, css.indexOf("\n  }\n", start));
    // Every branch ends in a class, so no rule lands in Blink's universal bucket.
    expect(coarse).toContain(
      `.${styles["button"]}:where(:not(.${styles["link"]})),\n    .${styles["hit"]} {\n      position: relative;`,
    );
    expect(coarse).toContain(
      `.${styles["button"]}:where(:not(.${styles["link"]}))::after,\n    .${styles["hit"]}::after {`,
    );
    expect(coarse).not.toMatch(/^\s*:where\(/m);
    expect(coarse).toContain("inset: min(0px, calc((100% - 2.75rem) / 2));");
    for (const html of [
      renderToStaticMarkup(<Switch checked={false} aria-label="On" />),
      renderToStaticMarkup(<Checkbox aria-label="On" />),
      renderToStaticMarkup(<Toggle aria-label="Cloud" />),
    ]) {
      expect(html).toContain(styles["hit"]);
    }
  });

  test("focus draws the full --ring, not Vega's 50% halo", () => {
    expect(css).not.toContain("var(--ring) 50%");
    expect(css).toContain("var(--tw-ring-color, var(--ring))");
  });

  test("a Toggle inside TooltipTrigger asChild still shows its pressed style", () => {
    // Radix Tooltip overwrites data-state, so the pressed style must key on aria-pressed.
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <Toggle pressed aria-label="Cloud" />
          </TooltipTrigger>
        </Tooltip>
      </TooltipProvider>,
    );
    expect(html).toContain('aria-pressed="true"');
    expect(html).not.toContain('data-state="on"');
    expect(html).toContain("aria-pressed:bg-state-active");
  });
});
