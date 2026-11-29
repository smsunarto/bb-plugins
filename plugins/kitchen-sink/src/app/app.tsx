import { definePluginApp, experimental_THREAD_INFO_ROW_GROUPS } from "@get-bb/plugin-sdk/app";
import { CompletionSound } from "./completion-sound.tsx";
import { SendHaptic } from "./send-haptic.tsx";
import { TodoBanner } from "./rpiv-todo/banner.tsx";
import {
  ScriptEditorOverlay,
  ShareThreadInfoRow,
  WorkspaceRows,
} from "./thread-details/thread-details.tsx";
import "./rpiv-todo/style.css";
import "./timeline-motion/timeline-motion.css";
import { ThreadActivityProbe } from "./timeline-motion/thread-activity-probe.tsx";
import { JUMP_TO_LATEST_COMMAND, jumpToLatestEvent } from "./timeline-motion/jump-to-latest.ts";
import { HeaderStatusBar } from "./header-bar/status-bar.tsx";
import { canShareThreadLink, shareThreadLink } from "./lib/share-thread.tsx";

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: "completion-sound", component: CompletionSound });
  app.slots.experimental_threadHeaderRow({
    id: "header-status-bar",
    order: 10,
    component: HeaderStatusBar,
  });
  app.slots.experimental_threadHeaderRow({
    id: "thread-activity-probe",
    component: ThreadActivityProbe,
  });
  // Thread details live in bb's thread context card, beside bb's own rows.
  app.slots.experimental_threadContextCardRow({
    id: "workspace",
    group: experimental_THREAD_INFO_ROW_GROUPS.environment,
    component: WorkspaceRows,
  });
  // Thread Info panel (`i` tab) is the mobile thread-details surface.
  app.slots.experimental_threadInfoRow({
    id: "share-thread",
    group: experimental_THREAD_INFO_ROW_GROUPS.thread,
    order: 40,
    component: ShareThreadInfoRow,
  });
  // The script editor outlives the card rows, which bb unmounts when its popover closes.
  app.slots.experimental_appOverlay({ id: "script-editor", component: ScriptEditorOverlay });
  app.commands.register({
    ...JUMP_TO_LATEST_COMMAND,
    isAvailable: ({ threadId }) => threadId !== null,
    run: ({ threadId }) => {
      if (threadId !== null) jumpToLatestEvent(document, threadId);
    },
  });
  app.commands.register({
    id: "share-thread-link",
    title: "Share thread link",
    isAvailable: ({ threadId, projectId }) =>
      threadId !== null && canShareThreadLink(threadId, projectId),
    run: ({ threadId, projectId }) => {
      if (threadId !== null) {
        void shareThreadLink({ threadId, projectId, title: document.title || undefined });
      }
    },
  });
  app.composer.customize({
    id: "rpiv-todo",
    // Side chats are ThreadChat composers and report the "thread" scope.
    scopes: ["thread", "queued-message"],
    banners: [{ id: "todos", chrome: "card", component: TodoBanner }],
  });
  app.composer.customize({
    id: "send-haptic",
    scopes: ["thread", "new-thread"],
    banners: [{ id: "send-haptic", chrome: "bare", component: SendHaptic }],
  });
});
