import "./app.css";
import { definePluginApp } from "@get-bb/plugin-sdk/app";

import {
  AgentationSettingsSection,
  AnnotationPanel,
  AnnotationPanelHeader,
} from "@/components/annotation-panel.tsx";
import { AgentationStagedAnnotationsAction } from "@/components/staged-annotations-action.tsx";
import { AnnotationToolbarOverlay } from "@/components/annotation-toolbar.tsx";
import { PLUGIN_ICON } from "@/lib/icons.ts";
import { FEEDBACK_MODE_COMMAND_TITLE, feedbackModeLauncherLabel } from "@/lib/feedback-mode.ts";
import { toggleFeedbackMode } from "@/lib/feedback-toggle.ts";

export default definePluginApp((app) => {
  app.commands.register({
    id: "toggle-feedback-mode",
    title: FEEDBACK_MODE_COMMAND_TITLE,
    run: toggleFeedbackMode,
  });

  app.experimental_sidebarFooter.register({
    kind: "action",
    id: "toggle-toolbar",
    label: feedbackModeLauncherLabel(navigator.platform),
    icon: PLUGIN_ICON,
    onActivate: toggleFeedbackMode,
  });

  app.slots.experimental_appOverlay({
    id: "annotation-toolbar",
    component: AnnotationToolbarOverlay,
  });

  app.composer.customize({
    id: "staged-annotations",
    scopes: ["thread", "new-thread"],
    actions: [{ id: "staged-annotations", component: AgentationStagedAnnotationsAction }],
  });

  app.slots.navPanel({
    id: "annotations",
    title: "Agentation",
    icon: PLUGIN_ICON,
    path: "annotations",
    component: AnnotationPanel,
    headerContent: AnnotationPanelHeader,
  });

  app.slots.settingsSection({
    id: "about",
    title: "How this works",
    component: AgentationSettingsSection,
  });
});
