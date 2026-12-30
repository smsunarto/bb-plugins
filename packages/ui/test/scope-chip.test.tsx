import { afterEach, describe, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { cleanup, render } = await import("@testing-library/react");
const { ScopeChip, splitTitleScope } = await import("../src/scope-chip");

afterEach(cleanup);

describe("splitTitleScope", () => {
  test.each([
    ["[Source Control] Fix stale count", "Source Control", "Fix stale count"],
    ["[Combat + UI] Tune hits", "Combat + UI", "Tune hits"],
    ["[Scope]Title", "Scope", "Title"],
    ["  [ Scope ]   Title ", "Scope", "Title"],
    ["[One] [Two] Title", "One", "[Two] Title"],
    ["[One][Two] Title", "One", "[Two] Title"],
    ["[日本] 修正 🚀", "日本", "修正 🚀"],
    ["[Scope] Fix array[0]", "Scope", "Fix array[0]"],
  ])("%p has a scope", (title, scope, rest) => {
    expect(splitTitleScope(title)).toEqual({ scope, rest });
  });

  test.each([
    "Fix array[0]",
    "Fix [Scope] later",
    "🚀 [Scope] Title",
    "[] Title",
    "[ ] Title",
    "[Scope Title",
    "Scope] Title",
    "[Scope]",
    "[Scope]  ",
    "[[Scope]] Title",
    "",
  ])("%p is plain text", (title) => {
    expect(splitTitleScope(title)).toBeNull();
  });
});

test("the chip shows the scope on one line, and its text keeps the brackets", () => {
  const { container } = render(<ScopeChip scope="Source Control" />);
  const chip = container.querySelector('[data-slot="scope-chip"]')!;
  expect(chip.textContent).toBe("[Source Control] ");
  const label = chip.querySelector('[data-slot="single-line"]')!;
  expect(label.textContent).toBe("Source Control");
  expect(label.className.split(" ")).toEqual(
    expect.arrayContaining(["overflow-x-clip", "text-ellipsis", "whitespace-nowrap"]),
  );
});
