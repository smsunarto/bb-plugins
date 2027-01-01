// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { ExperimentalComposerMentionSuggestion } from "@get-bb/plugin-sdk/app";
import { MentionMenu } from "./MentionMenu";
import type { MentionMenuState } from "./typeahead-suggestions";

afterEach(cleanup);

const project: ExperimentalComposerMentionSuggestion = {
  kind: "project",
  key: "project:webapp",
  text: "webapp",
  mention: { kind: "project", id: "proj_webapp", label: "webapp" } as never,
};

const STATES: Record<string, MentionMenuState> = {
  hint: { kind: "hint" },
  loading: { kind: "loading" },
  results: {
    kind: "results",
    refreshing: false,
    groups: [{ key: "projects", label: "Projects", suggestions: [project] }],
  },
  empty: { kind: "results", refreshing: false, groups: [] },
  error: { kind: "error" },
};

function renderMenu(state: MentionMenuState) {
  return render(
    <MentionMenu
      state={{ trigger: "mention", state }}
      selectedIndex={0}
      listboxId="menu"
      onApply={() => {}}
      onRetry={() => {}}
    />,
  );
}

function listClasses(container: HTMLElement) {
  return container.querySelector("[data-t3-typeahead-list]")?.className.split(/\s+/) ?? [];
}

describe("the typeahead menu's footprint", () => {
  it("is the same fixed height in every state, from the first one shown", () => {
    const sizes = Object.entries(STATES).map(([name, state]) => {
      const { container, unmount } = renderMenu(state);
      const size = listClasses(container).filter((name) =>
        /^(pointer-coarse:)?(max-)?h-/.test(name),
      );
      unmount();
      return [name, size.sort().join(" ")];
    });

    for (const [, size] of sizes) expect(size).toBe("h-48 pointer-coarse:h-80");
  });

  it("shimmers in the rows' place, not an older query's rows or answer, while a query loads", () => {
    const { container } = renderMenu(STATES.loading!);

    expect(container.querySelectorAll(".animate-pulse")).toHaveLength(11);
    expect(screen.queryByRole("option")).toBeNull();
    expect(screen.queryByText("No matching mentions")).toBeNull();
  });
});
