import {
  definePluginApp,
  experimental_lazy,
  experimental_THREAD_INFO_ROW_GROUPS,
} from "@get-bb/plugin-sdk/app";
import { CompletionSound } from "./completion-sound.tsx";
import { SendHaptic } from "./send-haptic.tsx";
import { TodoBanner } from "./rpiv-todo/banner.tsx";
import {
  ScriptEditorOverlay,
  ScriptsInfoRow,
  ShareThreadInfoRow,
  WorkspaceRows,
} from "./thread-details/thread-details.tsx";
import { DevServersInfoRow } from "./worktree-lifecycle/dev-servers-row.tsx";
import "./rpiv-todo/style.css";
import "./timeline-motion/timeline-motion.css";
import { ThreadActivityProbe } from "./timeline-motion/thread-activity-probe.tsx";
import { JUMP_TO_LATEST_COMMAND, jumpToLatestEvent } from "./timeline-motion/jump-to-latest.ts";
import { HeaderStatusBar } from "./header-bar/status-bar.tsx";
import { canShareCommandThread, shareCommandThreadLink } from "./lib/share-thread.ts";
// workaround:kitchen-sink/mcp-connections-closed begin
import { mountMcpConnectionsFold } from "./mcp-connections/fold.ts";
// workaround:kitchen-sink/mcp-connections-closed end
import { AnnotatorOverlay } from "./image-annotator/Annotator.tsx";
import { mountImageAnnotator } from "./image-annotator/mount.ts";
import { PromptNavigator } from "./prompt-navigator/prompt-navigator.tsx";
import { registerSideChatApp } from "./side-chats/register.ts";

const AntigravityBillingSwitch = experimental_lazy(() =>
  import("./antigravity-billing/billing-switch.tsx").then((module) => ({
    default: module.AntigravityBillingSwitch,
  })),
);

export default definePluginApp((app) => {
  // Previous/next prompt arrows under bb's thread outline.
  app.slots.experimental_threadRail({
    id: "prompt-navigator",
    order: 0,
    component: PromptNavigator,
  });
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
    id: "project-scripts",
    group: experimental_THREAD_INFO_ROW_GROUPS.environment,
    order: 30,
    component: ScriptsInfoRow,
  });
  app.slots.experimental_threadInfoRow({
    id: "dev-servers",
    group: experimental_THREAD_INFO_ROW_GROUPS.environment,
    order: 35,
    component: DevServersInfoRow,
  });
  app.slots.experimental_threadInfoRow({
    id: "share-thread",
    group: experimental_THREAD_INFO_ROW_GROUPS.thread,
    order: 40,
    component: ShareThreadInfoRow,
  });
  // The script editor outlives the card rows, which bb unmounts when its popover closes.
  app.slots.experimental_appOverlay({ id: "script-editor", component: ScriptEditorOverlay });
  // workaround:kitchen-sink/mcp-connections-closed begin
  app.contentScripts.register({ id: "mcp-connections-fold", mount: mountMcpConnectionsFold });
  // workaround:kitchen-sink/mcp-connections-closed end
  // Annotate in bb's image lightbox and genui's diagram viewer; the overlay draws the annotator.
  app.contentScripts.register({
    id: "image-annotator",
    mount: ({ signal }) => mountImageAnnotator(document, signal),
  });
  app.slots.experimental_appOverlay({ id: "image-annotator", component: AnnotatorOverlay });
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
    isAvailable: ({ threadId, navigate }) => canShareCommandThread(threadId, navigate),
    run: ({ threadId, navigate }) => {
      if (threadId !== null) void shareCommandThreadLink(threadId, navigate);
    },
  });
  // Switch what new Antigravity sessions bill: the Google AI plan or the gcloud ADC project.
  app.experimental_sidebarFooter.register({
    kind: "disclosure",
    id: "antigravity-billing",
    label: "Antigravity account",
    icon: "Cloud",
    component: AntigravityBillingSwitch,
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
  registerSideChatApp(app);
});
