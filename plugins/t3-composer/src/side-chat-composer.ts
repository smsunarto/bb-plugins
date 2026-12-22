import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";

/**
 * The draft key Kitchen Sink gives the new-thread composer in its Side chats tab
 * (`sideChatDraftKey` in plugins/kitchen-sink/src/app/side-chats/new-side-chat-composer.tsx).
 */
const SIDE_CHAT_DRAFT_KEY = "side-chat-composer-";

/**
 * Whether this new-thread composer starts a side chat. It stands in for the thread composer that
 * replaces it once the first question is sent: its project and environment are the parent
 * thread's, and only the tab's own submit may create the thread. So it takes the thread
 * composer's layout, and none of what the New thread page adds: background sends, several models
 * at once, the machine sheet, and `#project` and `#machine` keywords.
 */
export function isSideChatComposer(composer: Pick<PluginComposerApi, "key" | "scope">): boolean {
  return composer.scope.kind === "new-thread" && composer.key.includes(SIDE_CHAT_DRAFT_KEY);
}
