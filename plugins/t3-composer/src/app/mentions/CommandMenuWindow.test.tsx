// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ExperimentalComposerCommandSuggestion } from "@get-bb/plugin-sdk/app";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { MentionMenu } from "./MentionMenu";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function skills(count: number): ExperimentalComposerCommandSuggestion[] {
  return Array.from({ length: count }, (_, index) => ({
    kind: "command",
    name: `local-skill-${index + 1}`,
    source: "skill",
    origin: "project",
    description: `Skill description ${index + 1}`,
    argumentHint: null,
    submitOnSelect: false,
  }));
}

function skillMenu(
  suggestions: readonly ExperimentalComposerCommandSuggestion[],
  selectedIndex: number,
  onApply = vi.fn(),
) {
  return (
    <MentionMenu
      listboxId="commands"
      state={{
        trigger: "command",
        char: "/",
        state: {
          kind: "results",
          refreshing: false,
          groups: [{ key: "skills", label: "Skills", suggestions }],
        },
      }}
      selectedIndex={selectedIndex}
      onApply={onApply}
      onRetry={vi.fn()}
    />
  );
}

describe("large command menus", () => {
  it("bounds mounted rows independently of the number of skills", () => {
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(192);
    const { rerender } = render(skillMenu(skills(40), 0));
    const small = screen.getAllByRole("option").length;
    rerender(skillMenu(skills(277), 0));
    const large = screen.getAllByRole("option").length;

    expect(
      Math.max(small, large),
      `mounted command rows: 40 skills → ${small}; 277 skills → ${large}`,
    ).toBeLessThanOrEqual(20);
  });

  it("exposes a distant keyboard selection and applies the original command", () => {
    const suggestions = skills(277);
    const onApply = vi.fn();
    const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView");
    const { rerender } = render(skillMenu(suggestions, 0, onApply));

    expect(screen.queryByText("local-skill-277")).toBeNull();
    rerender(skillMenu(suggestions, 276, onApply));

    const selected = screen.getByRole("option", {
      name: /Skill description 277$/,
    });
    expect(selected.className).toContain("bg-state-active");
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(selected);
    fireEvent.mouseDown(selected);
    expect(onApply).toHaveBeenCalledWith(suggestions[276]);
  });

  it("places rows at their measured height when the theme enlarges them", () => {
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(192);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(32);
    render(skillMenu(skills(277), 0));

    const row = screen.getByText("local-skill-3").closest("button")?.parentElement;
    const list = row?.parentElement;
    if (!row || !list) throw new Error("Missing command row or list");
    expect(row.style.top).toBe(`${2 * 32}px`);
    expect(row.style.height).toBe("");
    expect(list.style.height).toBe(`${277 * 32}px`);
  });

  it("keeps touch row spacing while an unselected group is empty and remeasures on return", () => {
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(320);
    const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(44);
    render(skillMenu(skills(30), -1));
    const viewport = screen.getByText("Skills").closest(".overflow-y-auto");
    const list = screen.getByText("local-skill-1").closest("button")?.parentElement?.parentElement;
    if (!(viewport instanceof HTMLElement) || !list)
      throw new Error("Missing command viewport or list");
    vi.spyOn(list, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, 26 - viewport.scrollTop, 300, 1320),
    );
    const scroll = (top: number) => {
      viewport.scrollTop = top;
      fireEvent.scroll(viewport);
    };
    scroll(1600);
    expect(list.childElementCount).toBe(0);
    scroll(1700);
    expect(list.style.height).toBe("1320px");
    scroll(0);
    expect(list.children[1]?.getAttribute("style")).toContain("top: 44px");
    scroll(1700);
    height.mockReturnValue(48);
    scroll(0);
    expect(list.children[1]?.getAttribute("style")).toContain("top: 48px");
  });

  it("replaces offscreen rows when the menu scrolls without changing selection", () => {
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(192);
    render(skillMenu(skills(277), 0));

    const viewport = screen.getByText("Skills").closest(".overflow-y-auto");
    const list = screen.getByText("local-skill-1").closest("button")?.parentElement?.parentElement;
    if (!(viewport instanceof HTMLElement) || !list)
      throw new Error("Missing command viewport or list");
    vi.spyOn(list, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, 26 - viewport.scrollTop, 300, 8032),
    );
    viewport.scrollTop = 5626;
    fireEvent.scroll(viewport);

    expect(screen.getByText("local-skill-201")).toBeTruthy();
    expect(screen.queryByText("local-skill-2")).toBeNull();
    expect(screen.getByText("local-skill-1").closest("button")?.className).toContain(
      "bg-state-active",
    );
    expect(screen.getAllByRole("option").length).toBeLessThanOrEqual(20);
  });
});
