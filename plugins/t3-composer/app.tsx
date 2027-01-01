import { PopupDraftContext, syncPrompt } from "./src/new-thread/popup-draft";
import { PagePresets } from "./src/new-thread/page-presets";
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
import { currentVoiceActionState } from "./src/useVoiceActionTransition";
import { useSettingKeywords } from "./src/composer-settings/useSettingKeywords";
import { openPromptStashPicker } from "./src/prompt-stash/events";
import { PromptStashOverlay } from "./src/prompt-stash/PromptStashOverlay";
import { mountPromptLinkListener } from "./src/prompt-links/listener";
import { PromptLinkOverlay } from "./src/prompt-links/PromptLinkOverlay";
import "./src/composer.css";
import "./app.css";
import "./src/new-thread/popup.css";
// workaround:t3-composer/hide-prompt-stack-activity begin
import "./src/hidden-prompt-stack-cards.css";
// workaround:t3-composer/hide-prompt-stack-activity end

/** Applies setting keywords, remembers the popup's selections and prompt, and puts a failed one back. */
function ComposerSettings() {
  const composer = useComposerHandle();
  useImperativeHandle(useContext(PopupComposer), () => composer, [composer]);
  const changed = useContext(PopupSelection);
  const selection = composer.selection;
  useLayoutEffect(() => {
    if (selection) changed?.(composer, selection);
  }, [composer, selection, changed]);
  const popup = useContext(PopupDraftContext);
  const { draft } = composer;
  useLayoutEffect(() => {
    if (popup) syncPrompt(popup, draft, composer);
  }, [popup, composer, draft]);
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
  const render = (preset?: React.ReactNode) => (
    <>
      <ComposerSettings />
      <CaptainProjectGuard />
      {preset}
      <PromptBoxInternal {...expanded} />
    </>
  );
  return (
    <ComposerHandleProvider>
      {input.surface === "new-thread" && input.id === "root-compose-prompt" ? (
        <PagePresets
          disabled={
            !!input.submission.isSubmitting || currentVoiceActionState(input.voice) !== null
          }
        >
          {render}
        </PagePresets>
      ) : (
        render()
      )}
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
  app.commands.register({
    id: "prompt-stash",
    title: "Open prompt templates",
    run: ({ composer }) => openPromptStashPicker(composer),
  });
  app.commands.register({
    id: "copy-prompt-link",
    title: "Copy prompt link",
    run: async (ctx) => {
      const { copyPromptLink } = await import("./src/prompt-links/copy");
      await copyPromptLink(ctx, { includeContext: false });
    },
  });
  app.commands.register({
    id: "copy-prompt-link-with-context",
    title: "Copy prompt link with repo and model",
    run: async (ctx) => {
      const { copyPromptLink } = await import("./src/prompt-links/copy");
      await copyPromptLink(ctx, { includeContext: true });
    },
  });
  app.slots.experimental_appOverlay({ id: "new-thread", component: NewThreadOverlay });
  app.slots.experimental_appOverlay({ id: "prompt-stash", component: PromptStashOverlay });
  app.slots.experimental_appOverlay({ id: "prompt-links", component: PromptLinkOverlay });
  app.contentScripts.register({
    id: "prompt-links",
    mount: ({ signal }) => mountPromptLinkListener(window, signal),
  });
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
