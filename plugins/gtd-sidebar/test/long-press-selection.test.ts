import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "vite-plus/test";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const css = read("../app.css");

/** Every rule in app.css as its selector list and its declarations. */
function rules(): { selectors: string[]; body: string }[] {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectors, body]) => ({
    selectors: selectors!.split(",").map((selector) => selector.trim()),
    body: body!,
  }));
}

/** The declarations every rule naming `selector` on its own sets, joined. */
function declarationsFor(selector: string): string {
  return rules()
    .filter((rule) => rule.selectors.includes(selector))
    .map((rule) => rule.body)
    .join("\n");
}

describe("long-press text selection", () => {
  // A hold opens the sheet or a header's drawer at 200 ms under a finger that
  // is still down. iOS's own selection hold lands about 300 ms later on
  // whatever is under the finger then; on a selectable surface it selects the
  // whole page (BBP-226). Every surface a hold puts under the finger opts out.
  for (const selector of [
    ".gtd-touch-row",
    ".gtd-project-group-header-touch",
    ".gtd-sheet-layer",
  ]) {
    it(`mutes selection and the callout on ${selector}`, () => {
      const body = declarationsFor(selector);
      for (const declaration of [
        /-webkit-touch-callout:\s*none/,
        /-webkit-user-select:\s*none/,
        /(^|[\s;])user-select:\s*none/,
      ]) {
        assert.match(body, declaration, `${selector} is missing ${declaration}`);
      }
    });
  }

  it("leaves nothing that turns selection back on inside the sheet", () => {
    for (const rule of rules()) {
      if (rule.selectors.some((selector) => selector.includes(".gtd-sheet"))) {
        assert.doesNotMatch(
          rule.body,
          /user-select:\s*(text|auto|all|contain)/,
          rule.selectors.join(", "),
        );
      }
    }
    // The sheet's own markup, where a Tailwind class could re-enable it.
    for (const file of [
      "../components/inbox/thread-action-menu.tsx",
      "../components/inbox/thread-menu-actions.tsx",
    ]) {
      assert.doesNotMatch(
        read(file),
        /\bselect-(text|auto|all)\b|userSelect:\s*"(text|auto|all)"/,
        file,
      );
    }
  });
});
