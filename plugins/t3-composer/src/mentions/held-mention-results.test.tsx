// @vitest-environment jsdom
import { cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ExperimentalComposerMentionSearch,
  ExperimentalComposerMentionSuggestion,
} from "@get-bb/plugin-sdk/app";
import { handlePromptEditorKeyDown, type PromptKeyDownContext } from "../prompt-keydown";
import { deriveTypeaheadDisplay } from "../prompt-trigger-sync";
import type { ActiveTrigger } from "./find-active-trigger";
import { typeaheadSessionKey, useHeldMentionGroups } from "./held-mention-results";
import { MentionMenu, typeaheadAnnouncement } from "./MentionMenu";
import type { TypeaheadMenuState } from "./typeahead-suggestions";

afterEach(cleanup);

const project: ExperimentalComposerMentionSuggestion = {
  kind: "project",
  key: "project:webapp",
  text: "webapp",
  mention: { kind: "project", id: "proj_webapp", label: "webapp" } as never,
};
const GROUPS = [{ key: "projects", label: "Projects", suggestions: [project] }];

type Search = Pick<ExperimentalComposerMentionSearch, "status" | "groups">;

function trigger(query: string, from = 14): ActiveTrigger {
  return { kind: "mention", char: "@", query, from, to: from + 1 + query.length } as ActiveTrigger;
}

function holdHook(initial: { key: string | null; search: Search }) {
  return renderHook(({ key, search }) => useHeldMentionGroups(key, search), {
    initialProps: initial,
  });
}

describe("useHeldMentionGroups", () => {
  it("holds the session's last results while the next query loads", () => {
    const key = typeaheadSessionKey(trigger("re"));
    const hook = holdHook({ key, search: { status: "ready", groups: GROUPS } });
    expect(hook.result.current).toBeNull();

    // Typing extends the query; the trigger's start, and so the session, stays.
    hook.rerender({
      key: typeaheadSessionKey(trigger("rep")),
      search: { status: "loading", groups: [] },
    });
    expect(hook.result.current).toEqual(GROUPS);
  });

  it("holds nothing for a menu that has not shown results yet", () => {
    const hook = holdHook({
      key: typeaheadSessionKey(trigger("r")),
      search: { status: "loading", groups: [] },
    });
    expect(hook.result.current).toBeNull();
  });

  it("does not carry one menu's results into a menu opened elsewhere", () => {
    const hook = holdHook({
      key: typeaheadSessionKey(trigger("re", 14)),
      search: { status: "ready", groups: GROUPS },
    });
    hook.rerender({
      key: typeaheadSessionKey(trigger("r", 40)),
      search: { status: "loading", groups: [] },
    });
    expect(hook.result.current).toBeNull();
  });

  it("forgets the rows once the menu closes, even if it reopens at the same place", () => {
    const key = typeaheadSessionKey(trigger("re"));
    const hook = holdHook({ key, search: { status: "ready", groups: GROUPS } });
    hook.rerender({ key: null, search: { status: "idle", groups: [] } });
    hook.rerender({ key, search: { status: "loading", groups: [] } });
    expect(hook.result.current).toBeNull();
  });

  it("holds an empty answer, so no older rows come back over it", () => {
    const key = typeaheadSessionKey(trigger("re"));
    const hook = holdHook({ key, search: { status: "ready", groups: GROUPS } });
    hook.rerender({ key, search: { status: "ready", groups: [] } });
    hook.rerender({ key, search: { status: "loading", groups: [] } });
    expect(hook.result.current).toEqual([]);
  });
});

function display(held: typeof GROUPS | null) {
  const active = trigger("rep");
  return deriveTypeaheadDisplay({
    composerMenu: { kind: "suggestions", trigger: active, revealOnMatch: false },
    activeTrigger: active,
    activeMentionQuery: "rep",
    activeSuggestions: [],
    orderedCommandSuggestions: [],
    attachmentGroup: null,
    composerMentionGroups: [],
    mentionGroups: [],
    heldMentionGroups: held,
    mentionStatus: "loading",
    mentionRefreshing: false,
    commandGroups: [],
    commandStatus: "idle",
    commandRefreshing: false,
    showVoiceActionGroup: false,
  });
}

describe("the mention menu while a query loads", () => {
  it("keeps the held rows on show, marked as refreshing", () => {
    const { showTypeaheadMenu, typeaheadMenuState } = display(GROUPS);
    expect(showTypeaheadMenu).toBe(true);
    expect(typeaheadMenuState.state).toEqual({
      kind: "results",
      groups: GROUPS,
      refreshing: true,
      held: true,
    });
  });

  it("says it is searching when nothing is held", () => {
    expect(display(null).typeaheadMenuState.state).toEqual({ kind: "loading" });
  });

  it("highlights no held row and announces the search, not the old count", () => {
    const state = display(GROUPS).typeaheadMenuState as TypeaheadMenuState;
    render(<MentionMenu state={state} selectedIndex={0} listboxId="menu" onApply={() => {}} />);

    expect(screen.getByRole("option", { name: /webapp/ }).getAttribute("aria-selected")).toBe(
      "false",
    );
    expect(screen.queryByText("Searching mentions…")).toBeNull();
    expect(typeaheadAnnouncement(state)).toBe("Searching mentions");
  });
});

describe("Enter while held rows show", () => {
  it("sends the message: the rows are an older query's, so the keyboard cannot pick them", () => {
    const { showTypeaheadMenu } = display(GROUPS);
    const chooseSuggestion = vi.fn();
    const submitPrompt = vi.fn();
    const ctx = {
      editor: null,
      valueLength: 24,
      isPointerCoarse: false,
      postCompositionKeyDownEvents: new WeakSet<KeyboardEvent>(),
      dispatchAppCommandKey: () => false,
      handleComposerMenuKeyDown: () => false,
      showTypeaheadMenu,
      // The composer's keyboard list comes from BB's live groups, empty while the query loads.
      activeSuggestions: [],
      selectedIndex: 0,
      setSelectedSuggestionKey: () => {},
      chooseSuggestion,
      applyTrigger: () => {},
      offeredPromptSuggestion: null,
      dismissPromptSuggestion: () => {},
      acceptPromptSuggestion: () => false,
      historySession: null,
      setHistorySession: () => {},
      applyHistoryDraft: () => {},
      hasModifierSubmit: false,
      submitModifierPrompt: () => {},
      submitPrompt,
    } satisfies PromptKeyDownContext;

    handlePromptEditorKeyDown(ctx, new KeyboardEvent("keydown", { key: "Enter" }));

    expect(showTypeaheadMenu).toBe(true);
    expect(chooseSuggestion).not.toHaveBeenCalled();
    expect(submitPrompt).toHaveBeenCalledOnce();
  });
});
