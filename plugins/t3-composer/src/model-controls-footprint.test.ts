import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../app.css", import.meta.url), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);
const SLOT = "[data-t3-composer][data-promptbox] [data-t3-composer-controls]";

/** Declarations of every rule whose selector is exactly `selector`, in source order. */
function declarations(selector: string, source = css) {
  const found: Record<string, string> = {};
  const pattern = /([^{}]+)\{([^{}]*)\}/g;
  for (const [, rawSelector, body] of source.matchAll(pattern)) {
    if (rawSelector!.trim() !== selector) continue;
    for (const line of body!.split(";")) {
      const [property, ...value] = line.split(":");
      if (property?.trim() && value.length) found[property.trim()] = value.join(":").trim();
    }
  }
  return found;
}

function containerBlock(query: string) {
  const start = css.indexOf(`@container t3-composer (${query})`);
  const blocks: string[] = [];
  for (let at = start; at !== -1; at = css.indexOf(`@container t3-composer (${query})`, at + 1)) {
    let depth = 0;
    const open = css.indexOf("{", at);
    for (let i = open; i < css.length; i += 1) {
      if (css[i] === "{") depth += 1;
      if (css[i] === "}") depth -= 1;
      if (depth === 0) {
        blocks.push(css.slice(open + 1, i));
        break;
      }
    }
  }
  return blocks.join("\n");
}

describe("the model controls' footprint", () => {
  it("is a fixed width that its pills cannot change", () => {
    const slot = declarations(SLOT, css.slice(0, css.indexOf("@container")));
    expect(slot["flex"]).toBe("0 1 13rem");
    expect(slot["width"]).toBe("13rem");
    expect(slot["flex-wrap"]).toBe("nowrap");
  });

  it("has its own fixed width in a narrow composer", () => {
    const narrow = declarations(SLOT, containerBlock("max-width: 520px"));
    expect(narrow["flex-basis"]).toBe("12rem");
    expect(narrow["width"]).toBe("12rem");
    expect(narrow["flex-wrap"]).toBeUndefined();
  });

  it("takes no room while it holds nothing", () => {
    expect(declarations(`${SLOT}:empty`)["display"]).toBe("none");
  });
});
