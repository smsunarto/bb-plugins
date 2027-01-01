import {
  definePluginApp,
  experimental_lazy as lazy,
  experimental_THREAD_ACTION_GROUPS,
} from "@get-bb/plugin-sdk/app";
import { ADOPT_ICON, ADOPT_LABEL, adoptItem, useAdoptData } from "./adopt.ts";
import { NeedsYouBanner } from "./banner.tsx";
import { useOnCaptain } from "./header-hints.ts";
import { CAPTAIN_HEADER_ROW_ORDER, CaptainHeaderRow } from "./header-row.tsx";
import { HIDE_ICON, HIDE_TITLE, hideItem, useHideData } from "./hide.tsx";
// workaround:captain/panel-new-tab-intent begin
// oxlint-disable-next-line import/no-duplicates -- its own import, so the block leaves whole.
import { watchNewTabClicks } from "./overview-default.ts";
// workaround:captain/panel-new-tab-intent end
import { OVERVIEW_TAB } from "./overview-default.ts";
import { PLAN_TAB } from "./plan-tab-id.ts";
import { linearDesktop } from "./task-url-link.tsx";

// Opened from a tab, a page or a menu, so they load once bb has started. The banner and the header
// row draw with the thread, and are in the bundle bb starts with.
const OverviewTab = lazy(async () => ({ default: (await import("./overview.tsx")).OverviewTab }));
const PlanTab = lazy(async () => ({ default: (await import("./plan-tab.tsx")).PlanTab }));
const AdoptOverlay = lazy(async () => ({
  default: (await import("./adopt-dialog.tsx")).AdoptOverlay,
}));
const settings = () => import("./settings.tsx");
const CrewModelsSettings = lazy(async () => ({ default: (await settings()).CrewModelsSettings }));
const TaskLinkSettings = lazy(async () => ({ default: (await settings()).TaskLinkSettings }));

/**
 * Registers the Needs you banner, the Overview and Plan tabs, the crew model ladders in
 * Captain's settings, and Adopt into Captain in every thread menu.
 * Each Captain's own menu also gets Hide or Unhide for the sidebar's Shelved group.
 */
export default definePluginApp((app) => {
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
  // Captain ↔ Crew orientation and quick switching directly under the thread header.
  app.slots.experimental_threadHeaderRow({
    id: "captain-crew",
    order: CAPTAIN_HEADER_ROW_ORDER,
    component: CaptainHeaderRow,
  });
  // A Captain's asks, tasks and Drive beside its thread; hidden on every other thread.
  app.slots.experimental_tab({
    ...OVERVIEW_TAB,
    title: "Overview",
    icon: "LayoutList",
    component: OverviewTab,
    layout: "flush",
    useVisible: useOnCaptain,
  });
  // A plan beside the thread it waits in, opened by the banner's Read plan.
  app.slots.experimental_tab({
    ...PLAN_TAB,
    title: "Plan",
    icon: "FileText",
    component: PlanTab,
    layout: "flush",
    useVisible: useOnCaptain,
  });
  // Composer banners scope only by composer kind, so this mounts on every
  // thread's composer; it renders only on Captain threads and stopped crew.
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
