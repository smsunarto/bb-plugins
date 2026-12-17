import { useImperativeHandle, useContext, useLayoutEffect } from "react";
import {
  PopupSelection,
  PopupComposer,
  NewThreadOverlay,
  openNewThread,
} from "./src/new-thread/overlay";
import {
  definePluginApp,
  experimental_useComposerRenderer as useComposerRenderer,
} from "@get-bb/plugin-sdk/app";
import { mountBranchPickerStyle } from "./src/branch-picker-style";
import { mountProjectPickerHide } from "./src/captain-projects/project-picker-hide";
import { useCaptainProjectGuard } from "./src/captain-projects/useCaptainProjectGuard";
// workaround:t3-composer/prompt-stack-banner-chrome begin
import { mountPromptStackBannerStyle } from "./src/prompt-stack-banner-style";
// workaround:t3-composer/prompt-stack-banner-chrome end
import { ComposerHandleProvider, useComposerHandle } from "./src/composer-handle";
import { PromptBoxInternal } from "./src/PromptBoxInternal";
import { useSettingKeywords } from "./src/composer-settings/useSettingKeywords";
import "./src/composer.css";
import "./app.css";
// workaround:t3-composer/hide-prompt-stack-activity begin
import "./src/hidden-prompt-stack-cards.css";
// workaround:t3-composer/hide-prompt-stack-activity end

/** Applies setting keywords and remembers the popup's selections. */
function ComposerSettings() {
  const composer = useComposerHandle();
  useImperativeHandle(useContext(PopupComposer), () => composer, [composer]);
  const changed = useContext(PopupSelection);
  const selection = composer.selection;
  useLayoutEffect(() => {
    if (selection) changed?.(selection);
  }, [selection, changed]);
  useSettingKeywords();
  return null;
}

/** Keeps a new thread off the Captains projects; renders nothing. */
function CaptainProjectGuard() {
  useCaptainProjectGuard();
  return null;
}

function T3Composer() {
  const { input } = useComposerRenderer();
  // Like ChatGPT's, this composer never collapses: drop BB's collapse action and compact form.
  const { onCollapse: _onCollapse, compact: _compact, ...expanded } = input;
  return (
    <ComposerHandleProvider>
      <ComposerSettings />
      <CaptainProjectGuard />
      <PromptBoxInternal {...expanded} />
    </ComposerHandleProvider>
  );
}

export default definePluginApp((app) => {
  app.commands.register({
    id: "new-thread",
    title: "New thread",
    defaultShortcut: { mod: true, key: "n" },
    run: openNewThread,
  });
  app.slots.experimental_appOverlay({ id: "new-thread", component: NewThreadOverlay });
  // BB's branch picker, styled like the machine selector beside it.
  app.contentScripts.register({
    id: "branch-picker-style",
    mount: ({ signal }) => mountBranchPickerStyle(document, signal),
  });
  // workaround:t3-composer/prompt-stack-banner-chrome begin
  app.contentScripts.register({
    id: "prompt-stack-banner-style",
    mount: ({ signal }) => mountPromptStackBannerStyle(document, signal),
  });
  // workaround:t3-composer/prompt-stack-banner-chrome end
  // BB's project picker, without the projects Captains live in.
  app.contentScripts.register({
    id: "captain-projects",
    mount: ({ signal }) => mountProjectPickerHide(document, signal),
  });
  app.slots.experimental_composer({
    id: "composer",
    title: "T3 Composer",
    description: "T3 Code’s composer layout with BB’s editor and controls.",
    component: T3Composer,
  });
});
