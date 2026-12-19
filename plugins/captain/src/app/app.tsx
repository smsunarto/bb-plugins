import { TriageOverlay, openDeck } from "./triage-deck.tsx";
import { definePluginApp, experimental_THREAD_ACTION_GROUPS } from "@get-bb/plugin-sdk/app";
import { ADOPT_ICON, ADOPT_LABEL, AdoptOverlay, adoptItem, useAdoptData } from "./adopt.tsx";
import { CAPTAIN_OVERVIEW_TAB, NeedsYouBanner } from "./banner.tsx";
import { CAPTAIN_HEADER_ROW_ORDER, CaptainHeaderRow } from "./header-row.tsx";
import { HIDE_ICON, HIDE_TITLE, hideItem, useHideData } from "./hide.tsx";
import { CaptainIconSettings } from "./icon-settings.tsx";
// workaround:captain/panel-new-tab-intent begin
import { watchNewTabClicks } from "./overview-default.ts";
// workaround:captain/panel-new-tab-intent end
import { OverviewTab, useOverviewVisible } from "./overview.tsx";
import { linearDesktop } from "./task-url-link.tsx";
import { CrewModelsSettings, TaskLinkSettings } from "./settings.tsx";

/**
 * Registers the Needs you banner, the Overview tab, the crew model ladders and
 * Captain icons in Captain's settings, and Adopt into Captain in every thread menu.
 * Each Captain's own menu also gets Hide or Unhide for the sidebar's Shelved group.
 */
export default definePluginApp((app) => {
  const review = (id: string | null) =>
    id ? document.querySelector<HTMLElement>(`[data-captain-review="${CSS.escape(id)}"]`) : null;
  app.slots.experimental_appOverlay({ id: "triage", component: TriageOverlay });
  app.commands.register({
    id: "open-triage-deck",
    title: "Captain: Open triage deck",
    isAvailable: ({ threadId }) => !!review(threadId),
    run: ({ threadId }) => {
      if (threadId) openDeck(threadId, null, review(threadId));
    },
  });
  app.commands.register({
    id: "review-needs-you",
    title: "Captain: Review Needs you",
    defaultShortcut: { mod: true, shift: true, key: "y" },
    isAvailable: ({ threadId }) => !!review(threadId),
    run: ({ threadId }) => review(threadId)?.focus({ preventScroll: true }),
  });
  // workaround:captain/panel-new-tab-intent begin
  app.contentScripts.register({
    id: "new-tab-intent",
    mount: ({ signal }) => watchNewTabClicks(document, signal),
  });
  // workaround:captain/panel-new-tab-intent end
  if (linearDesktop())
    app.slots.settingsSection({
      id: "task-links",
      title: "Task links",
      component: TaskLinkSettings,
    });
  app.slots.settingsSection({
    id: "crew-models",
    title: "Crew models",
    description: "The provider, model and reasoning each crew role starts on, in fallback order.",
    component: CrewModelsSettings,
  });
  app.slots.settingsSection({
    id: "captain-icons",
    title: "Captain icons",
    description: "The icon or picture each Captain shows in the sidebar.",
    component: CaptainIconSettings,
  });
  // Captain ↔ Crew orientation and quick switching directly under the thread header.
  app.slots.experimental_threadHeaderRow({
    id: "captain-crew",
    order: CAPTAIN_HEADER_ROW_ORDER,
    component: CaptainHeaderRow,
  });
  // A Captain's asks, tasks and Drive beside its thread; hidden on every other thread.
  app.slots.experimental_tab({
    ...CAPTAIN_OVERVIEW_TAB,
    title: "Overview",
    icon: "LayoutList",
    component: OverviewTab,
    layout: "flush",
    useVisible: useOverviewVisible,
  });
  // Composer banners scope only by composer kind, so this mounts on every
  // thread's composer; it renders only on Captain threads.
  app.composer.customize({
    id: "needs-you",
    scopes: ["thread"],
    banners: [{ id: "needs-you", chrome: "card", component: NeedsYouBanner }],
  });
  // Every thread menu, the sidebar's right-click menu included: adopt the
  // thread into a Captain's crew. One shared `captains` read decides each row.
  app.slots.experimental_threadAction({
    id: "adopt",
    title: ADOPT_LABEL,
    icon: ADOPT_ICON,
    group: experimental_THREAD_ACTION_GROUPS.organize,
    order: 90,
    useData: useAdoptData,
    item: adoptItem,
  });
  // A Captain's own menu, the sidebar's right-click menu included: Hide moves
  // it into the sidebar's Shelved group, Unhide brings it back.
  app.slots.experimental_threadAction({
    id: "hide",
    title: HIDE_TITLE,
    icon: HIDE_ICON,
    group: experimental_THREAD_ACTION_GROUPS.organize,
    order: 91,
    useData: useHideData,
    item: hideItem,
  });
  // The dialog that action opens; it outlives the menu and reads nothing until opened.
  app.slots.experimental_appOverlay({ id: "adopt", component: AdoptOverlay });
});
