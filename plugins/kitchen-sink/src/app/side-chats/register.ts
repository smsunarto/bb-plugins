import {
  experimental_MESSAGE_ACTION_GROUPS as MESSAGE_ACTION_GROUPS,
  experimental_lazy as lazy,
  type PluginAppBuilder,
} from "@get-bb/plugin-sdk/app";
import { matchSideChatSlashPrefix } from "../../shared/side-chats-core.ts";
import { SideChatSlashBanner, launchSideChatFromComposer } from "./composer-slash.tsx";
import { mountSideChatComposerStyles } from "./composer-styles.ts";
import { mountAssistantSelectionAsk } from "./selection-content-script.ts";
import { SIDE_CHATS_TAB, openSideChatsTab } from "./target.ts";

const LazySideChatsTab = lazy(() =>
  import("./side-chats-tab.tsx").then((module) => ({ default: module.SideChatsTab })),
);

/**
 * Register the ephemeral Side chats thread-panel tab, `/side` & `/btw` composer
 * entrypoints, command palette actions, native selection action, and fallback
 * assistant-selection content script.
 */
export function registerSideChatApp(app: PluginAppBuilder): void {
  app.slots.experimental_tab({
    ...SIDE_CHATS_TAB,
    title: "Side chats",
    icon: "MessageSquare",
    tooltip: "Ephemeral side chats (/side, /btw)",
    layout: "flush",
    component: LazySideChatsTab,
  });

  app.composer.customize({
    id: "side-chats",
    scopes: ["thread"],
    banners: [{ id: "side-chat-slash", chrome: "card", component: SideChatSlashBanner }],
    plusMenu: [
      {
        id: "new-side-chat",
        label: "New side chat (/side, /btw)",
        icon: "MessageSquare",
        description: "Open an ephemeral side chat without polluting this thread",
        run: ({ composer, panel }) => {
          launchSideChatFromComposer(composer, panel);
        },
      },
    ],
    sendMenu: [
      {
        id: "ask-in-side-chat",
        label: "Ask in side chat",
        icon: "MessageSquare",
        description: "Send this question to an ephemeral side chat instead of the main thread",
        disabled: (composer) => composer.isEmpty,
        run: ({ composer, panel }) => {
          launchSideChatFromComposer(composer, panel, "create");
        },
      },
    ],
    richText: {
      effects: [
        {
          id: "side-chat-slash-prefix",
          match: matchSideChatSlashPrefix,
          className: "ks-side-chat-slash-token",
        },
      ],
    },
  });

  app.composer.experimental_registerCommand({
    id: "side-chat-slash-side",
    title: "/side — Ask in ephemeral side chat",
    scopes: ["thread"],
    run: ({ composer, panel }) => {
      launchSideChatFromComposer(composer, panel);
    },
  });

  app.composer.experimental_registerCommand({
    id: "side-chat-slash-btw",
    title: "/btw — Ask a quick side question",
    scopes: ["thread"],
    run: ({ composer, panel }) => {
      launchSideChatFromComposer(composer, panel);
    },
  });

  app.commands.register({
    id: "open-side-chats",
    title: "Side chats: Open panel",
    isAvailable: ({ threadId }) => threadId !== null,
    run: ({ panel }) => {
      openSideChatsTab(panel);
    },
  });

  app.slots.messageAction({
    id: "ask-in-side-chat",
    title: "Ask in side chat",
    icon: "MessageSquare",
    experimental_surfaces: ["thread-view"],
    experimental_group: MESSAGE_ACTION_GROUPS.compose,
    experimental_selectionItem: ({ selection, panel }) => {
      const quotedText = (selection.markdown || selection.text).trim();
      if (!quotedText) return null;
      return {
        label: "Ask in side chat",
        icon: "MessageSquare",
        run: () => {
          openSideChatsTab(panel, { kind: "compose", quotedText });
        },
      };
    },
  });

  app.contentScripts.register({
    id: "side-chat-selection",
    mount: ({ signal }) => mountAssistantSelectionAsk(document, signal),
  });
  app.contentScripts.register({
    id: "side-chat-composer",
    mount: ({ signal }) => mountSideChatComposerStyles(document, signal),
  });
}
