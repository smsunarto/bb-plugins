import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "bun:test";

const css = readFileSync(new URL("../app.css", import.meta.url), "utf8");

/** The declarations of the one rule whose selector list is exactly `selectors`. */
function ruleBody(selectors: string[]): string {
  const start = css.indexOf(`${selectors.join(",\n")} {`);
  assert.ok(start >= 0, `no rule for ${selectors.join(", ")}`);
  return css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
}

describe("long-press text selection", () => {
  // A hold opens the sheet or a header's drawer at 200 ms under a finger that
  // is still down. iOS's own selection hold lands about 300 ms later on
  // whatever is under the finger then; on a selectable surface it selects the
  // whole page (BBP-226). Every surface a hold puts under the finger opts out.
  it("mutes selection and the callout on the held row, the header, and the sheet layer", () => {
    const body = ruleBody([
      ".gtd-touch-row",
      ".gtd-project-group-header-touch",
      ".gtd-sheet-layer",
    ]);
    for (const declaration of [
      "-webkit-touch-callout: none;",
      "-webkit-user-select: none;",
      "user-select: none;",
    ]) {
      assert.ok(body.includes(declaration), `missing ${declaration}`);
    }
  });

  it("leaves no rule that turns selection back on inside the sheet layer", () => {
    assert.doesNotMatch(css, /\.gtd-sheet[\w-]*[^{]*\{[^}]*user-select:\s*(text|auto|all)/);
  });
});
