import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { AdvisorTab } from "./advisor-tab.tsx";
import { AdvisorBanner } from "./banner.tsx";
import { AdvisorSettings } from "./settings.tsx";
import { ADVISOR_ICON, ADVISOR_TAB } from "./tab.ts";

export default definePluginApp((app) => {
  // Mounted for every thread's composer, so a thread without an advisor costs one cached read.
  app.composer.customize({
    id: "advisor",
    scopes: ["thread"],
    banners: [{ id: "advisor", component: AdvisorBanner }],
  });
  app.slots.experimental_tab({
    ...ADVISOR_TAB,
    title: "Advisor",
    icon: ADVISOR_ICON,
    component: AdvisorTab,
    layout: "flush",
  });
  app.slots.settingsSection({
    id: "models",
    title: "Advisor models",
    description: "The model that reviews each agent’s work when the agent asks for advice.",
    component: AdvisorSettings,
  });
});
